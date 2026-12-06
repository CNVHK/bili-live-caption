/**
 * 扩展菜单（点击工具栏图标打开）。
 *
 * 第一行：总开关（开 = 自动生成/获取字幕，关 = 什么都不做）
 * 第二行：字幕设置（字号、位置、背景）
 * 第三行：本地缓存（分页列表、删除、保留天数）
 * 底部：本地服务状态与手动启停
 */

const DEFAULT_STYLE = { fontScale: 1, bottom: 9, background: 'semi' };
const PAGE_SIZE = 6;

const $ = (id) => document.getElementById(id);
const state = { enabled: false, style: { ...DEFAULT_STYLE }, page: 1, pages: 1, total: 0 };

function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: '后台无响应' });
      });
    } catch (error) {
      resolve({ ok: false, error: String(error) });
    }
  });
}

function storageGet(defaults) {
  return new Promise((resolve) => chrome.storage.local.get(defaults, resolve));
}

// ------------------------------------------------------------------ 展示 ---
function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(seconds) {
  const total = Math.round(seconds || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function formatDate(epochSeconds) {
  if (!epochSeconds) return '';
  const date = new Date(epochSeconds * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function setHint(text) {
  $('hint').textContent = text || '';
}

function renderToggle() {
  const button = $('toggleBtn');
  button.textContent = state.enabled ? '开启中' : '已关闭';
  button.classList.toggle('on', state.enabled);
  button.classList.toggle('off', !state.enabled);
}

function renderStyle() {
  const style = state.style;
  $('fontScale').value = String(style.fontScale ?? 1);
  $('fontScaleVal').textContent = `${Math.round((style.fontScale ?? 1) * 100)}%`;
  $('bottom').value = String(style.bottom ?? 9);
  $('bottomVal').textContent = `${style.bottom ?? 9}%`;
  for (const button of document.querySelectorAll('#bgSeg button')) {
    button.classList.toggle('active', button.dataset.bg === (style.background || 'semi'));
  }
}

function renderService(data, error) {
  const label = $('serviceState');
  if (!data || data.running === false) {
    label.textContent = error ? `服务：${error}` : '服务：已停止';
    label.style.color = '#c62828';
    return;
  }
  const loaded = data.model_loaded ?? Boolean((data.model_info || {}).loaded);
  const jobs = data.running_jobs || 0;
  const parts = [`模型${loaded ? '已加载' : '未加载'}`];
  if (jobs > 0) parts.push(`转写中 ×${jobs}`);
  if (typeof data.idle_seconds === 'number' && jobs === 0) parts.push(`空闲 ${Math.round(data.idle_seconds)}s`);
  label.textContent = `服务：运行中（${parts.join(' · ')}）`;
  label.style.color = '#19a15f';
}

function renderCache(data) {
  const list = $('cacheList');
  list.innerHTML = '';
  if (!data || !data.total) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = data ? '还没有缓存，开启字幕看一个视频试试' : '读取缓存失败';
    list.appendChild(empty);
    $('cacheMeta').textContent = data ? '0 个' : '—';
    $('pageInfo').textContent = '1/1';
    return;
  }
  state.page = data.page;
  state.pages = data.pages;
  state.total = data.total;
  $('cacheMeta').textContent = `${data.total} 个 · ${formatBytes(data.total_bytes)}`;
  $('pageInfo').textContent = `${data.page}/${data.pages}`;
  $('retention').value = String(data.retention_days ?? 7);

  for (const item of data.items) {
    const li = document.createElement('li');

    const main = document.createElement('div');
    main.className = 'itemMain';

    const title = document.createElement('span');
    title.className = 'itemTitle';
    title.textContent = item.title || `${item.bvid} P${item.p}`;

    const meta = document.createElement('span');
    meta.className = 'itemMeta';
    meta.textContent = `${item.p > 1 ? `P${item.p} · ` : ''}${formatDuration(item.duration)} · `
      + `${item.count} 段 · ${formatDate(item.created)} · ${formatBytes(item.size)}`;

    main.append(title, meta);

    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '删除';
    del.title = '删除这条缓存（下次观看会重新转写）';
    del.addEventListener('click', async () => {
      del.disabled = true;
      const response = await send({ type: 'cacheDelete', key: item.key });
      setHint(response.ok ? '已删除' : `删除失败：${response.error}`);
      await loadCache(state.page);
    });

    li.append(main, del);
    list.appendChild(li);
  }
}

// ------------------------------------------------------------------ 数据 ---
async function loadEnabled() {
  const value = await storageGet({ llcEnabled: false, llcStyle: DEFAULT_STYLE });
  state.enabled = value.llcEnabled === true;
  state.style = { ...DEFAULT_STYLE, ...(value.llcStyle || {}) };
  renderToggle();
  renderStyle();
}

async function loadCache(page = 1) {
  const response = await send({ type: 'cacheList', page, size: PAGE_SIZE });
  if (!response.ok) {
    renderCache(null);
    setHint(`缓存读取失败：${response.error}`);
    return;
  }
  renderCache(response.data);
}

async function refreshService() {
  const response = await send({ type: 'health' });
  const data = response.ok ? response.data : null;
  renderService(data, response.ok ? '' : '未启动');
  return Boolean(data);
}

async function ensureService() {
  setHint('正在启动本地服务…');
  const response = await send({ type: 'ensureService' });
  const data = response.ok ? response.data : null;
  const running = Boolean(data && data.ok && data.running !== false);
  renderService(running ? data : null, running ? '' : (response.error || (data && data.error)));
  setHint(running ? '' : (response.error || (data && data.error) || '启动失败'));
  if (running) await refreshService();   // ensure 返回的模型状态可能是启动瞬间快照，再刷一次
  return running;
}

// 菜单打开期间持续刷新服务状态（转写中/模型加载/空闲秒数都会变）
let serviceTimer = null;
function startServicePolling() {
  if (serviceTimer) return;
  serviceTimer = setInterval(async () => {
    if (document.hidden) return;
    await refreshService();
  }, 1500);
}

document.addEventListener('visibilitychange', async () => {
  if (document.hidden) return;
  await refreshService();
  await loadCache(state.page);
});

// ------------------------------------------------------------------ 事件 ---
$('toggleBtn').addEventListener('click', async () => {
  const response = await send({ type: 'toggle' });
  if (!response.ok) {
    setHint(`切换失败：${response.error}`);
    return;
  }
  state.enabled = response.data.enabled === true;
  renderToggle();
  setHint(state.enabled ? '已开启：视频页右上角点「本地字幕」才开始转写' : '已关闭：不再发任何请求');
  if (state.enabled) await ensureService();
  await loadCache(state.page);
});

$('fontScale').addEventListener('input', async (event) => {
  state.style.fontScale = Number(event.target.value);
  $('fontScaleVal').textContent = `${Math.round(state.style.fontScale * 100)}%`;
  await chrome.storage.local.set({ llcStyle: state.style });
});

$('bottom').addEventListener('input', async (event) => {
  state.style.bottom = Number(event.target.value);
  $('bottomVal').textContent = `${state.style.bottom}%`;
  await chrome.storage.local.set({ llcStyle: state.style });
});

$('bgSeg').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-bg]');
  if (!button) return;
  state.style.background = button.dataset.bg;
  renderStyle();
  await chrome.storage.local.set({ llcStyle: state.style });
});

$('saveRetention').addEventListener('click', async () => {
  const days = Number($('retention').value);
  if (!Number.isFinite(days) || days < 0) {
    setHint('保留天数要 ≥ 0');
    return;
  }
  const response = await send({ type: 'settingsSet', retention_days: Math.round(days) });
  if (!response.ok) {
    setHint(`保存失败：${response.error}`);
    return;
  }
  const cleaned = response.data.cleanup || {};
  setHint(cleaned.removed ? `已保存，顺手清理了 ${cleaned.removed} 个过期缓存` : '已保存');
  await loadCache(1);
});

$('clearBtn').addEventListener('click', async () => {
  if (!confirm('清空全部本地缓存？所有视频下次观看都要重新转写。')) return;
  const response = await send({ type: 'cacheClear' });
  setHint(response.ok ? `已清空 ${response.data.removed} 个` : `清空失败：${response.error}`);
  await loadCache(1);
});

$('prevPage').addEventListener('click', () => loadCache(Math.max(1, state.page - 1)));
$('nextPage').addEventListener('click', () => loadCache(Math.min(state.pages, state.page + 1)));

$('startBtn').addEventListener('click', async () => {
  await ensureService();
  await loadCache(1);
});

$('stopBtn').addEventListener('click', async () => {
  setHint('正在停止服务…');
  const response = await send({ type: 'stopService' });
  setHint(response.ok ? '服务已停止' : `停止失败：${response.error}`);
  await refreshService();
});

// ------------------------------------------------------------------ 启动 ---
(async () => {
  await loadEnabled();
  const running = await refreshService();
  startServicePolling();
  if (!running) await ensureService();
  await loadCache(1);
})();
