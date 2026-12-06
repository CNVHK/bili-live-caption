/**
 * 后台：本地服务生命周期 + HTTP 代理 + 总开关（徽章 ON / OFF）。
 *
 * 为什么走 background 而不是 content script 直接 fetch：
 * MV3 的 content script 受页面同源策略约束，直接访问 http://127.0.0.1 会被 CORS 拦。
 * Service Worker 有 host_permissions，可以跨源请求本地服务，再把结果转发给内容脚本。
 *
 * 服务不再需要手动开 bat：
 *   需要时 ensureService() 先用 HTTP 探活，没跑就通过 Native Messaging（native-host/）
 *   把 server.py 拉起来；服务空闲到自己退出后，下次再被拉起来。
 */

const BASE = 'http://127.0.0.1:8765';
const NATIVE_HOST = 'com.bili.livecaption';
const DEFAULT_ENABLED = false;

async function call(path, { method = 'GET', body = null, timeout = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(BASE + path, {
      method,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------ native 通信 ---
function sendNative(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST, payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message, nativeFailed: true });
          return;
        }
        resolve(response || { ok: false, error: 'native host 没有返回内容' });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error), nativeFailed: true });
    }
  });
}

let ensureInFlight = null;
let ensureDoneAt = 0;

async function ensureService() {
  // 多个标签页/菜单同时 ensure 时只发一次，避免并发拉起好几个服务进程
  if (ensureInFlight) return ensureInFlight;
  if (Date.now() - ensureDoneAt < 15000) {
    try {
      const health = await call('/health', { timeout: 1200 });
      return {
        ok: true,
        running: true,
        source: 'http',
        model_loaded: Boolean((health.model_info || {}).loaded),
      };
    } catch (error) {
      // 服务已经退出，继续走下面重新拉起
    }
  }

  ensureInFlight = (async () => {
    try {
      try {
        const health = await call('/health', { timeout: 1200 });
        return {
          ok: true,
          running: true,
          source: 'http',
          model_loaded: Boolean((health.model_info || {}).loaded),
        };
      } catch (error) {
        // 服务没跑，交给 native host 拉起
      }

      const native = await sendNative({ cmd: 'ensure' });
      if (native && native.ok && native.running) return { ...native, source: 'native' };

      let hint = native && native.error ? native.error : '未知错误';
      if (/not found|找不到|Access is denied/i.test(hint)) {
        hint = '没找到 native host，需要先运行一次 native-host\\install.bat';
      }
      return { ok: false, running: false, error: hint };
    } finally {
      ensureDoneAt = Date.now();
      ensureInFlight = null;
    }
  })();

  return ensureInFlight;
}

async function stopService() {
  const native = await sendNative({ cmd: 'stop' });
  if (native && native.ok) return native;
  try {
    await call('/api/shutdown', { method: 'POST', timeout: 3000 });
    return { ok: true, running: false };
  } catch (error) {
    return { ok: false, error: '服务本来就没在跑' };
  }
}

// ---------------------------------------------------------------- 开关状态 ---
function readEnabled() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ llcEnabled: DEFAULT_ENABLED }, (value) => {
      resolve(value.llcEnabled === true);
    });
  });
}

function updateBadge(enabled) {
  if (!chrome.action) return;
  chrome.action.setBadgeText({ text: enabled ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: enabled ? '#19a15f' : '#808080' });
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#ffffff' });
  chrome.action.setTitle({
    title: enabled ? 'B站本地字幕：已开启（点击打开菜单）' : 'B站本地字幕：已关闭（点击打开菜单）',
  });
}

async function toggleMaster() {
  const enabled = await readEnabled();
  chrome.storage.local.set({ llcEnabled: !enabled });
  return !enabled;
}

readEnabled().then(updateBadge);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.llcEnabled) updateBadge(changes.llcEnabled.newValue === true);
});

// ---------------------------------------------- 给已打开的标签页补注入 ---
// 内容脚本只会在页面加载时注入：如果标签页是在装扩展/点刷新之前打开的，
// 那里就没有内容脚本，点开关会"没反应"。这里现场补注入。
async function ensureContentScript(tabId) {
  if (!tabId) return false;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    return true;
  } catch (error) {
    // 没有内容脚本（或扩展重载导致旧上下文失效），继续注入
  }
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['caption.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch (error) {
    console.warn('[本地字幕] 补注入失败', error);
    return false;
  }
}

const BILI_TAB_URLS = ['https://www.bilibili.com/video/*', 'https://www.bilibili.com/list/*'];

function injectIntoOpenTabs() {
  try {
    chrome.tabs.query({ url: BILI_TAB_URLS }, (tabs) => {
      (tabs || []).forEach((tab) => {
        if (tab.id) ensureContentScript(tab.id);
      });
    });
  } catch (error) {
    console.warn('[本地字幕] 查询标签页失败', error);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  readEnabled().then(updateBadge);
  injectIntoOpenTabs();
});
chrome.runtime.onStartup.addListener(() => {
  readEnabled().then(updateBadge);
  injectIntoOpenTabs();
});

// ------------------------------------------------------------------ 消息 ---
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message && message.type) {
        case 'ensureService':
          sendResponse({ ok: true, data: await ensureService() });
          break;
        case 'stopService':
          sendResponse({ ok: true, data: await stopService() });
          break;
        case 'prepare':
          sendResponse({
            ok: true,
            data: await call('/api/prepare', { method: 'POST', body: message.payload, timeout: 15000 }),
          });
          break;
        case 'status':
          sendResponse({ ok: true, data: await call(`/api/status?key=${encodeURIComponent(message.key)}`) });
          break;
        case 'subs':
          sendResponse({ ok: true, data: await call(`/api/subs?key=${encodeURIComponent(message.key)}`) });
          break;
        case 'cancel':
          sendResponse({ ok: true, data: await call('/api/cancel', { method: 'POST', body: { key: message.key } }) });
          break;
        case 'health': {
          const health = await call('/health');
          // 统一成 popup 直接能用的字段（/health 里模型状态在 model_info.loaded）
          sendResponse({
            ok: true,
            data: {
              running: true,
              model_loaded: Boolean((health.model_info || {}).loaded),
              model: health.model,
              language: health.language,
              idle_seconds: health.idle_seconds,
              running_jobs: health.running_jobs || 0,
              queue: health.queue || 0,
              cache_dir: health.cache_dir,
            },
          });
          break;
        }
        case 'toggle':
          sendResponse({ ok: true, data: { enabled: await toggleMaster() } });
          break;
        case 'cacheList':
          sendResponse({
            ok: true,
            data: await call(`/api/cache?page=${message.page || 1}&size=${message.size || 8}`),
          });
          break;
        case 'cacheDelete':
          sendResponse({ ok: true, data: await call('/api/forget', { method: 'POST', body: { key: message.key } }) });
          break;
        case 'cacheClear':
          sendResponse({ ok: true, data: await call('/api/forget', { method: 'POST', body: { all: true } }) });
          break;
        case 'settingsGet':
          sendResponse({ ok: true, data: await call('/api/settings') });
          break;
        case 'settingsSet':
          sendResponse({
            ok: true,
            data: await call('/api/settings', { method: 'POST', body: { retention_days: message.retention_days } }),
          });
          break;
        default:
          sendResponse({ ok: false, error: `未知消息类型: ${message && message.type}` });
      }
    } catch (error) {
      sendResponse({ ok: false, error: String((error && error.message) || error) });
    }
  })();
  return true; // 异步 sendResponse
});

// ------------------------------------------------------------ 快捷键开关 ---
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'toggle-captions') return;
    toggleMaster().then((enabled) => {
      if (!enabled) return;
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (tab && tab.id) ensureContentScript(tab.id);
      });
    });
  });
}
