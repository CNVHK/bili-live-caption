/**
 * B站本地实时字幕 —— 内容脚本
 *
 * 总开关在扩展图标上（徽章 ON / OFF），状态存在 chrome.storage.local.llcEnabled，默认 OFF：
 *   关：不插任何节点、不发任何请求，本地服务也收不到任务，页面上"无事发生"；
 *   开：当前视频页立刻开始「下载音频 → 本地转写 → 播放时同步显示」，换视频/换分P 自动跟上。
 *
 * 字幕层不依赖 B 站播放器的 class（/list/ 这类页面的播放器结构不一样）：
 * 直接按 <video> 元素的屏幕位置摆放，全屏时挂进全屏元素。
 */
(function () {
  'use strict';
  if (window.__llcBiliCaptionLoaded) return;
  window.__llcBiliCaptionLoaded = true;

  const CONF = {
    pollInterval: 1200,      // 任务状态轮询
    subsInterval: 2500,      // 转写中增量拉取字幕
    urlWatch: 800,           // URL（换视频/换分P）监听
    grace: 0.35,             // 段落结束后的残留显示时间
    offlineRetry: 5000,
    offlineMaxRetries: 24,
    uiMaintainFrames: 10,    // 每 N 帧重新对位一次
  };

  const DEFAULT_STYLE = { fontScale: 1, bottom: 9, background: 'semi' };
  const BACKGROUNDS = {
    none: 'transparent',
    semi: 'rgba(0, 0, 0, 0.45)',
    dark: 'rgba(0, 0, 0, 0.8)',
  };

  const state = {
    active: false,           // 总开关
    started: false,          // 当前视频是否已被用户点击加入队列
    info: null,              // 当前视频 {bvid, p}
    bvid: null,
    p: 0,
    key: null,
    status: 'idle',          // idle / preparing / queued / running / done / error / cancelled / offline
    progress: 0,
    message: '',
    error: '',
    segments: [],
    duration: 0,
    language: null,
    style: { ...DEFAULT_STYLE },
    wrap: null,
    pill: null,
    caption: null,
    startBtn: null,
    lastText: '',
    lastFontSize: 0,
    counters: { offline: 0, frame: 0 },
    timers: { poll: null, subs: null, url: null, pillHide: null },
  };

  const log = (...args) => console.debug('[本地字幕]', ...args);

  // ---------------------------------------------------------------- 通信 ---
  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message, fatal: true });
            return;
          }
          resolve(response || { ok: false, error: '后台无响应', fatal: true });
        });
      } catch (error) {
        resolve({ ok: false, error: String(error), fatal: true });
      }
    });
  }

  const isNetworkError = (message) =>
    /fetch|network|abort|连接|Failed|receiving end/i.test(String(message || ''));

  // ---------------------------------------------------------------- 页面 ---
  function pageInfo() {
    // /video/BVxxx 取路径；/list/... （稍后再看、合集、播单）从查询串取 bvid
    const pathMatch = location.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)/);
    const params = new URLSearchParams(location.search);
    const bvid = (pathMatch && pathMatch[1]) || params.get('bvid') || '';
    if (!/^BV[0-9A-Za-z]{8,12}$/.test(bvid)) return null;
    const p = Math.max(1, parseInt(params.get('p') || '1', 10) || 1);
    return { bvid, p };
  }

  function pickVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;
    // 多个 video 时优先选正在播放/画面最大的那个
    const playing = videos.find((v) => !v.paused && v.currentTime > 0);
    if (playing) return playing;
    return videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
  }

  // ------------------------------------------------------------------ UI ---
  function ensureUI() {
    if (!state.active) return false;
    if (!state.wrap) {
      const wrap = document.createElement('div');
      wrap.className = 'llc-wrap';

      // 视频页右上角的入口按钮：点它才把这个视频加入转写队列
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'llc-start';
      startBtn.textContent = '▶ 本地字幕';
      startBtn.title = '点击为这个视频生成字幕（加入本地转写队列）';
      startBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        startThisVideo();
      });

      const pill = document.createElement('div');
      pill.className = 'llc-pill';

      const caption = document.createElement('div');
      caption.className = 'llc-caption';

      wrap.append(startBtn, pill, caption);
      state.wrap = wrap;
      state.pill = pill;
      state.caption = caption;
      state.startBtn = startBtn;
    }
    if (!document.contains(state.wrap)) document.body.appendChild(state.wrap);
    applyStyle();
    return true;
  }

  /** 把字幕层对到 <video> 的屏幕位置；全屏时挂进全屏元素里。 */
  function layout() {
    if (!state.wrap) return;
    const fullscreen = document.fullscreenElement || document.webkitFullscreenElement || null;

    if (fullscreen) {
      if (state.wrap.parentElement !== fullscreen) fullscreen.appendChild(state.wrap);
      state.wrap.classList.add('llc-fullscreen');
      state.wrap.style.display = 'block';
      updateFontSize(fullscreen.clientHeight);
      return;
    }

    if (state.wrap.parentElement !== document.body) document.body.appendChild(state.wrap);
    state.wrap.classList.remove('llc-fullscreen');

    const video = pickVideo();
    if (!video) {
      state.wrap.style.display = 'none';
      return;
    }
    const rect = video.getBoundingClientRect();
    const visible = rect.width > 80 && rect.height > 60 && rect.bottom > 0 && rect.top < window.innerHeight;
    state.wrap.style.display = visible ? 'block' : 'none';
    if (!visible) return;

    state.wrap.style.left = `${Math.round(rect.left)}px`;
    state.wrap.style.top = `${Math.round(rect.top)}px`;
    state.wrap.style.width = `${Math.round(rect.width)}px`;
    state.wrap.style.height = `${Math.round(rect.height)}px`;
    updateFontSize(rect.height);
  }

  function showPill(text, kind = 'info', hideAfter = 0) {
    if (!state.pill) return;
    state.pill.textContent = text;
    state.pill.classList.remove('llc-ok', 'llc-error');
    if (kind === 'ok') state.pill.classList.add('llc-ok');
    if (kind === 'error') state.pill.classList.add('llc-error');
    state.pill.classList.add('llc-show');

    if (state.timers.pillHide) {
      clearTimeout(state.timers.pillHide);
      state.timers.pillHide = null;
    }
    if (hideAfter > 0) {
      state.timers.pillHide = setTimeout(() => {
        if (state.pill) state.pill.classList.remove('llc-show');
      }, hideAfter);
    }
  }

  function hideCaption() {
    if (state.caption) state.caption.classList.remove('llc-show');
    state.lastText = '';
  }

  function renderCaption(text) {
    if (!state.caption) return;
    if (text === state.lastText) return;
    state.lastText = text;
    if (!text) {
      state.caption.classList.remove('llc-show');
      return;
    }
    state.caption.textContent = text;
    state.caption.classList.add('llc-show');
  }

  function updateFontSize(playerHeight) {
    if (!playerHeight) return;
    const size = Math.max(14, Math.min(34, Math.round(playerHeight * 0.05)));
    if (Math.abs(size - state.lastFontSize) < 1) return;
    state.lastFontSize = size;
    if (state.wrap) state.wrap.style.setProperty('--llc-font', `${size}px`);
  }

  /** 应用菜单里的字幕外观设置（字号倍率 / 底部位置 / 背景）。 */
  function applyStyle() {
    if (!state.wrap) return;
    const style = { ...DEFAULT_STYLE, ...(state.style || {}) };
    state.wrap.style.setProperty('--llc-scale', String(style.fontScale || 1));
    state.wrap.style.setProperty('--llc-bottom', `${style.bottom}%`);
    state.wrap.style.setProperty('--llc-bg', BACKGROUNDS[style.background] || BACKGROUNDS.semi);
  }

  // -------------------------------------------------------------- 任务流 ---
  let ensureCache = { at: 0, promise: null };

  /** 让后台把本地服务拉起来（已经跑着就只是探活）。10 秒内复用结果。 */
  function ensureService() {
    const now = Date.now();
    if (ensureCache.promise && now - ensureCache.at < 10000) return ensureCache.promise;
    ensureCache.at = now;
    ensureCache.promise = send({ type: 'ensureService' }).then((response) => {
      const data = (response && response.data) || {};
      const ok = Boolean(response && response.ok && data.ok !== false && data.running !== false);
      return { ok, error: (response && response.error) || data.error || '本地服务启动失败' };
    });
    return ensureCache.promise;
  }

  function clearTimers() {
    for (const name of ['poll', 'subs', 'pillHide']) {
      if (state.timers[name]) {
        clearTimeout(state.timers[name]);
        state.timers[name] = null;
      }
    }
  }

  function applyJob(job) {
    if (!job || !state.active) return;
    const previous = state.status;
    state.status = job.status || state.status;
    state.progress = job.progress || 0;
    state.message = job.message || '';
    state.error = job.error || '';
    state.duration = job.duration || 0;
    if (previous !== state.status) log('状态变化', previous, '->', state.status, state.message);

    if (job.status === 'queued') {
      showPill('本地字幕：排队中…', 'info');
    } else if (job.status === 'running') {
      // 服务端 message 里已经带百分比/段数，别重复拼
      showPill(`本地字幕：${job.message || '处理中'}`, 'info');
    } else if (job.status === 'done') {
      fetchSubs(true);
      showPill('本地字幕已就绪', 'ok', 5000);
      clearTimers();
    } else if (job.status === 'cancelled') {
      clearTimers();
      hideCaption();
      showPill('本地字幕：已取消', 'info', 2500);
      showStartButton();                  // 想再来一次，重新点按钮
    } else if (job.status === 'error') {
      showPill(`本地转写失败：${job.error || '未知原因'}`, 'error');
      clearTimers();
      showStartButton();
    }
  }

  async function fetchSubs(final = false) {
    if (!state.key || !state.active) return;
    const response = await send({ type: 'subs', key: state.key });
    if (!response.ok || !state.active) return;
    const data = response.data || {};
    if (Array.isArray(data.segments)) {
      state.segments = data.segments;
      state.duration = data.duration || state.duration;
      if (data.language) state.language = data.language;
    }
    if (final && state.segments.length) {
      showPill(`本地字幕已就绪 · ${state.segments.length} 段`, 'ok', 4000);
    }
  }

  function startSubsPolling() {
    if (state.timers.subs) return;
    const tick = async () => {
      if (!state.active || state.status !== 'running') return;
      await fetchSubs();
      if (!state.active) return;
      state.timers.subs = setTimeout(tick, CONF.subsInterval);
    };
    state.timers.subs = setTimeout(tick, 800);
  }

  function schedulePoll(delay = CONF.pollInterval) {
    if (state.timers.poll) clearTimeout(state.timers.poll);
    state.timers.poll = setTimeout(async () => {
      if (!state.active) return;
      const response = await send({ type: 'status', key: state.key });
      if (!response.ok) {
        handleOffline(response.error);
        return;
      }
      if (!state.active) return;
      const job = (response.data || {}).job;
      applyJob(job);
      if (job && job.status === 'running') {
        startSubsPolling();
        schedulePoll();
      } else if (job && job.status === 'queued') {
        schedulePoll();
      }
    }, delay);
  }

  function handleOffline(error) {
    state.counters.offline += 1;
    state.status = 'offline';
    if (state.counters.offline <= CONF.offlineMaxRetries) {
      showPill(`本地服务未连接（127.0.0.1:8765），正在重试 ${state.counters.offline}…`, 'error');
      state.timers.poll = setTimeout(() => prepare(true), CONF.offlineRetry);
    } else {
      showPill('本地服务未启动：请先运行 start-server.bat', 'error');
    }
    log('服务不可用', error);
  }

  async function prepare(isRetry = false) {
    if (!state.active) return;
    if (!state.started) return;          // 用户没点这个视频的入口，就不入队
    const info = pageInfo();
    if (!info) {
      if (ensureUI()) {
        showPill('这个页面拿不到 BV 号：只支持 /video/BV... 或 /list/...?bvid=BV...', 'error', 6000);
      }
      return;
    }

    ensureUI();

    if (!isRetry) {
      state.status = 'preparing';
      showPill('本地字幕：启动本地服务…', 'info');
    }

    // 服务由扩展按需拉起（不跑就一直等 native host 结果），没装 native host 时给出提示
    const service = await ensureService();
    if (!state.active) return;
    if (!service.ok) {
      state.status = 'error';
      showPill(`本地服务启动失败：${service.error}`, 'error');
      return;
    }
    if (!isRetry) showPill('本地字幕：准备中…', 'info');

    const response = await send({
      type: 'prepare',
      payload: { bvid: info.bvid, p: info.p, title: document.title.replace(/\s*_哔哩哔哩.*$/, '') },
    });
    if (!state.active) return;   // 等响应期间被关掉了

    if (!response.ok) {
      if (isNetworkError(response.error)) {
        handleOffline(response.error);
      } else {
        state.status = 'error';
        showPill(`本地字幕：${response.error}`, 'error');
      }
      return;
    }

    state.counters.offline = 0;
    const job = (response.data || {}).job || {};
    state.key = job.key || state.key;
    applyJob(job);

    if (job.status === 'running' || job.status === 'queued') {
      if (job.status === 'running') startSubsPolling();
      schedulePoll();
    } else if (job.status === 'done') {
      await fetchSubs(true);
    }
  }

  // ------------------------------------------------- 每个视频的入口按钮 ---
  function sessionTag(info) {
    return `llcStarted:${info.bvid}_p${info.p}`;
  }

  function isMarkedStarted(info) {
    try {
      return sessionStorage.getItem(sessionTag(info)) === '1';
    } catch (error) {
      return false;
    }
  }

  function markStarted(info) {
    try {
      sessionStorage.setItem(sessionTag(info), '1');
    } catch (error) {
      // 隐私模式写不了 sessionStorage 就算了
    }
  }

  /** 显示"点我生成字幕"按钮（不再自动入队） */
  function showStartButton() {
    if (!ensureUI()) return;
    state.started = false;
    if (state.startBtn) state.startBtn.hidden = false;
    if (state.pill) state.pill.classList.remove('llc-show');
  }

  /** 用户点了这个视频的按钮：记住本会话已开启，然后入队 */
  function startThisVideo() {
    if (!state.active) return;
    const info = state.info || pageInfo();
    if (!info) return;
    state.info = info;
    state.started = true;
    markStarted(info);
    if (state.startBtn) state.startBtn.hidden = true;
    prepare();
  }

  function resetFor(info) {
    clearTimers();
    state.info = info;
    state.started = false;
    state.bvid = info.bvid;
    state.p = info.p;
    state.key = null;
    state.status = 'idle';
    state.progress = 0;
    state.segments = [];
    state.duration = 0;
    state.counters.offline = 0;
    hideCaption();
    if (state.wrap && state.wrap.parentElement) state.wrap.parentElement.removeChild(state.wrap);
    state.wrap = null;
    state.pill = null;
    state.caption = null;
    state.startBtn = null;
    state.lastFontSize = 0;
    // 本次会话里点过这个视频 → 直接恢复；否则只显示入口按钮，不入队
    if (isMarkedStarted(info)) startThisVideo();
    else showStartButton();
  }

  function stopAll({ cancel = true } = {}) {
    const wasRunning = state.status === 'queued' || state.status === 'running';
    const key = state.key;
    clearTimers();
    // 主动关开关 → 取消任务；只是关页面/切走 → 让后续转写跑完并进缓存，下次直接命中
    if (cancel && wasRunning && key) send({ type: 'cancel', key });
    state.bvid = null;
    state.p = 0;
    state.key = null;
    state.status = 'idle';
    state.progress = 0;
    state.message = '';
    state.error = '';
    state.segments = [];
    state.duration = 0;
    state.counters.offline = 0;
    hideCaption();
    if (state.wrap && state.wrap.parentElement) state.wrap.parentElement.removeChild(state.wrap);
    state.wrap = null;
    state.pill = null;
    state.caption = null;
    state.startBtn = null;
    state.started = false;
    state.info = null;
    state.lastFontSize = 0;
    log('总开关关闭，已停止并清理');
  }

  function setActive(next) {
    next = Boolean(next);
    if (next === state.active) return;
    state.active = next;
    if (next) {
      const info = pageInfo();
      if (info) resetFor(info);
      else if (ensureUI()) showPill('这个页面拿不到 BV 号：只支持 /video/BV... 或 /list/...?bvid=BV...', 'error', 6000);
    } else {
      stopAll();
    }
  }

  // ----------------------------------------------------------------- 同步 ---
  function segmentAt(time) {
    const segments = state.segments;
    if (!segments.length) return null;
    let low = 0;
    let high = segments.length - 1;
    let index = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (segments[mid].from <= time) {
        index = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (index < 0) return null;
    const segment = segments[index];
    if (time <= segment.to + CONF.grace) return segment;
    return null;
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!state.active) return;

    state.counters.frame += 1;
    if (state.counters.frame % CONF.uiMaintainFrames === 0) layout();

    const video = pickVideo();
    if (!video || !state.segments.length) {
      hideCaption();
      return;
    }
    const segment = segmentAt(video.currentTime || 0);
    renderCaption(segment ? segment.text : '');
  }

  // ----------------------------------------------------------------- 启动 ---
  // 供 background 补注入时探活：已经跑着就不重复注入
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message && message.type === 'ping') {
      reply({ ok: true, active: state.active, bvid: state.bvid });
      return true;
    }
    return false;
  });

  function start() {
    document.addEventListener('fullscreenchange', layout);
    document.addEventListener('webkitfullscreenchange', layout);
    window.addEventListener('resize', layout);
    window.addEventListener('scroll', layout, { passive: true });
    requestAnimationFrame(loop);

    chrome.storage.local.get({ llcEnabled: false, llcStyle: DEFAULT_STYLE }, (value) => {
      state.active = value.llcEnabled === true;
      state.style = { ...DEFAULT_STYLE, ...(value.llcStyle || {}) };
      log('启动，总开关 =', state.active ? 'ON' : 'OFF', '页面 =', location.pathname);
      if (state.active) {
        const info = pageInfo();
        if (info) resetFor(info);
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.llcEnabled) {
        log('总开关切换 ->', changes.llcEnabled.newValue === true ? 'ON' : 'OFF');
        setActive(changes.llcEnabled.newValue === true);
      }
      if (changes.llcStyle) {
        state.style = { ...DEFAULT_STYLE, ...(changes.llcStyle.newValue || {}) };
        applyStyle();
      }
    });

    state.timers.url = setInterval(() => {
      if (!state.active) return;
      const info = pageInfo();
      if (!info) return;
      if (!state.bvid || info.bvid !== state.bvid || info.p !== state.p) {
        log('页面切换', info);
        resetFor(info);
      }
    }, CONF.urlWatch);

    // 关页面/切走不算"用户取消"：让转写继续跑完并进缓存，下次打开直接命中，避免重复转写
    window.addEventListener('pagehide', () => {
      clearInterval(state.timers.url);
      stopAll({ cancel: false });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
