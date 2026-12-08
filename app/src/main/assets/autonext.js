// ==UserScript==
// @name         中国大学慕课 · 后台自动刷课 + 自动下一节 + 倍速（安卓/电脑通用）
// @namespace    local.icourse163.autonext
// @version      2.2.0
// @description  支持后台/息屏持续运行防暂停，播完自动跳转下一节（平台连播优先，按钮+目录双兜底），内置 1x-2x 倍速与自动静音防拦截，适配安卓手机浏览器与电脑浏览器。
// @author       Song
// @match        https://www.icourse163.org/*
// @match        https://m.icourse163.org/*
// @match        https://*.icourse163.org/*
// @run-at       document-start
// @grant        none
// @downloadURL  https://icourse163-autonext.pages.dev/icourse163-autonext.user.js
// @updateURL    https://icourse163-autonext.pages.dev/icourse163-autonext.user.js
// ==/UserScript==

(() => {
  'use strict';

  const VERSION = '2.2.0';
  if (window.__icAutoNext?.installed) {
    if (window.__icAutoNext.toast) window.__icAutoNext.toast('自动刷课脚本已在运行');
    return;
  }

  /* =========================================================================
   * 1. 配置与持久化状态
   * ========================================================================= */
  const STORE_KEY = 'icAutoNextConfig_v2';
  const defaultConfig = {
    running: true,
    rate: 1.5,
    bgKeepAlive: true,   // 后台防切屏暂停 + 保活
    autoMute: true,      // 自动静音，防止安卓切下一节被拦截播放
    wakeLock: false,     // 屏幕常亮防息屏
  };

  const loadConfig = () => {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) return { ...defaultConfig, ...JSON.parse(raw) };
      const oldRate = Number(localStorage.getItem('icAutoNextRate'));
      if (oldRate > 0) return { ...defaultConfig, rate: oldRate };
    } catch (e) {}
    return { ...defaultConfig };
  };

  const saveConfig = () => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        running: state.running,
        rate: state.rate,
        bgKeepAlive: state.bgKeepAlive,
        autoMute: state.autoMute,
        wakeLock: state.wakeLock,
      }));
      localStorage.setItem('icAutoNextRate', String(state.rate));
    } catch (e) {}
  };

  const cfg = loadConfig();
  const state = {
    running: cfg.running,
    rate: cfg.rate,
    bgKeepAlive: cfg.bgKeepAlive,
    autoMute: cfg.autoMute,
    wakeLock: cfg.wakeLock,
    lastAttempt: 0,
    nextCount: 0,
    panelOpen: false,
    keepAliveAudioReady: false,
    wakeLockSentinel: null,
    lastStatus: '就绪',
  };

  /* =========================================================================
   * 2. 后台防暂停核心（必须在 document-start 阶段立即执行）
   * ========================================================================= */
  const origDocAdd = Document.prototype.addEventListener;
  const origWinAdd = Window.prototype.addEventListener;
  const BLOCKED_EVENTS = new Set([
    'visibilitychange',
    'webkitvisibilitychange',
    'mozvisibilitychange',
    'msvisibilitychange',
    'pagehide',
    'freeze',
    'blur',
  ]);

  const installVisibilityPatch = () => {
    try {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false,
      });
      Object.defineProperty(document, 'webkitHidden', {
        configurable: true,
        get: () => false,
      });
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      Object.defineProperty(document, 'webkitVisibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.hasFocus = () => true;
    } catch (e) {}

    // 拦截页面对切屏/失焦事件的监听
    Document.prototype.addEventListener = function (type, listener, options) {
      if (state.bgKeepAlive && BLOCKED_EVENTS.has(String(type).toLowerCase())) {
        return;
      }
      return origDocAdd.call(this, type, listener, options);
    };

    Window.prototype.addEventListener = function (type, listener, options) {
      if (state.bgKeepAlive && BLOCKED_EVENTS.has(String(type).toLowerCase())) {
        return;
      }
      return origWinAdd.call(this, type, listener, options);
    };

    // 忽略直接赋值 onblur / onvisibilitychange
    try {
      Object.defineProperty(window, 'onblur', {
        configurable: true,
        get: () => null,
        set: () => {},
      });
      Object.defineProperty(document, 'onvisibilitychange', {
        configurable: true,
        get: () => null,
        set: () => {},
      });
    } catch (e) {}
  };

  installVisibilityPatch();

  /* =========================================================================
   * 3. Web Audio 极低音量保活 + MediaSession + WakeLock
   * ========================================================================= */
  let audioCtx = null;

  const ensureAudioKeepAlive = () => {
    if (!state.bgKeepAlive || state.keepAliveAudioReady) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 180;
      gain.gain.value = 0.00001; // 几乎无声，仅用于维持后台媒体会话活跃
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      state.keepAliveAudioReady = true;
    } catch (e) {}
  };

  const updateMediaSession = () => {
    try {
      if (!('mediaSession' in navigator)) return;
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: document.title || '中国大学慕课 · 自动刷课中',
          artist: `自动下一节 (${state.rate}x)`,
          album: 'ICourse163 AutoNext',
        });
      }
      navigator.mediaSession.playbackState = state.running ? 'playing' : 'paused';
    } catch (e) {}
  };

  const syncWakeLock = async () => {
    try {
      if (!('wakeLock' in navigator)) return;
      if (state.wakeLock && state.running) {
        if (!state.wakeLockSentinel) {
          state.wakeLockSentinel = await navigator.wakeLock.request('screen');
          state.wakeLockSentinel.addEventListener('release', () => {
            state.wakeLockSentinel = null;
          });
        }
      } else if (state.wakeLockSentinel) {
        await state.wakeLockSentinel.release();
        state.wakeLockSentinel = null;
      }
    } catch (e) {}
  };

  // 用户首次交互时激活后台音频保活与常亮
  const onFirstGesture = () => {
    ensureAudioKeepAlive();
    updateMediaSession();
    if (state.wakeLock) syncWakeLock();
  };
  origWinAdd.call(window, 'pointerdown', onFirstGesture, { passive: true });
  origWinAdd.call(window, 'touchstart', onFirstGesture, { passive: true });
  origWinAdd.call(window, 'click', onFirstGesture, { passive: true });

  /* =========================================================================
   * 4. DOM 查找工具：下一节按钮 + 课程目录兜底 + 弹窗处理
   * ========================================================================= */
  const NEXT_TEXTS = [
    '下一节', '下一讲', '下一课', '下一集', '下一章',
    '下一个视频', '下一视频', '下一个课时', '下一课时',
    '下一单元', '继续下一节', '播放下一节',
  ];
  const NEXT_RE = new RegExp(`^(${NEXT_TEXTS.join('|')})$`);
  const POPUP_CONTINUE_RE = /^(继续学习|继续播放|跳过|我知道了|关闭|继续网页观看|暂不下载|取消)$/;
  const APP_GUIDE_RE = /(打开App|下载App|下载中国大学MOOC|在App内|前往App|打开客户端)/i;
  const RATES = [1, 1.25, 1.5, 1.75, 2];
  const bound = new WeakSet();

  const collectDocs = (root = document, acc = []) => {
    if (!root) return acc;
    acc.push(root);
    try {
      root.querySelectorAll('iframe').forEach((fr) => {
        try {
          if (fr.contentDocument) collectDocs(fr.contentDocument, acc);
        } catch (e) {}
      });
    } catch (e) {}
    return acc;
  };

  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    } catch (e) {
      return false;
    }
  };

  const clickTarget = (el) => {
    let n = el;
    for (let i = 0; i < 4 && n; i++, n = n.parentElement) {
      if (n.tagName === 'A' || n.tagName === 'BUTTON') return n;
      if (n.getAttribute && n.getAttribute('role') === 'button') return n;
      try {
        if (getComputedStyle(n).cursor === 'pointer') return n;
      } catch (e) {}
    }
    return el;
  };

  const isNextLabel = (s) => !!s && NEXT_RE.test(s.trim().replace(/\s+/g, ''));

  const findNextButton = () => {
    let best = null;
    const consider = (el, priority = 1) => {
      if (!visible(el)) return;
      if (el.closest && el.closest('#__ic_autonext_root')) return;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (!best || priority > best.priority || (priority === best.priority && area < best.area)) {
        best = { el, area, priority };
      }
    };

    for (const d of collectDocs()) {
      // 1. 优先匹配常见慕课/播放器下一节选择器
      d.querySelectorAll('.j-next, [class*="j-next"], a, button, [role="button"], [class*="next" i], [class*="xiay" i], [title], [aria-label]').forEach((el) => {
        if (el.querySelector && el.querySelector('a,button')) return;
        const text = (el.textContent || '').replace(/\s+/g, '');
        const hint = (el.getAttribute('title') || '') + (el.getAttribute('aria-label') || '');
        const cls = el.getAttribute('class') || '';
        if (isNextLabel(text) || isNextLabel(hint)) {
          consider(el, 3);
        } else if (/j-next|next-lesson|next_btn|xiay/i.test(cls) && !/prev|last|上一/i.test(cls + text + hint)) {
          consider(el, 2);
        } else if (/next|xiay/i.test(cls) && /下一|next/i.test(text + hint)) {
          consider(el, 2);
        }
      });

      // 2. 纯文本节点兜底
      d.querySelectorAll('a,button,span,div,i,li').forEach((el) => {
        if (el.querySelector && el.querySelector('a,button')) return;
        if (isNextLabel(el.textContent)) consider(el, 2);
      });
    }
    return best ? clickTarget(best.el) : null;
  };

  // 3. 课程目录列表兜底（适用于没有显式“下一节”按钮的页面/手机端）
  const findNextInCatalog = () => {
    const activeSelectors = [
      '.j-lesson.current',
      '.j-lesson.active',
      '.lessonItem.current',
      '.lessonItem.active',
      '.u-lesson.current',
      '.j-list .current',
      '[class*="lesson"][class*="current"]',
      '[class*="lesson"][class*="active"]',
      '[class*="unit"][class*="current"]',
      '[class*="unit"][class*="active"]',
      'li.current',
      'li.active',
    ];

    for (const d of collectDocs()) {
      for (const sel of activeSelectors) {
        const cur = d.querySelector(sel);
        if (!cur || (cur.closest && cur.closest('#__ic_autonext_root'))) continue;
        // 尝试找紧邻的下一个同级课时
        let sib = cur.nextElementSibling;
        while (sib) {
          if (visible(sib) && (sib.textContent || '').trim().length > 0) {
            return clickTarget(sib);
          }
          sib = sib.nextElementSibling;
        }
      }
    }
    return null;
  };

  // 检测并关闭“继续学习/继续播放”提示弹窗，以及手机端“打开/下载 App”遮挡层
  const dismissBlockingPopup = () => {
    for (const d of collectDocs()) {
      const candidates = d.querySelectorAll('button, a, [role="button"], .u-btn, [class*="btn"], [class*="close"]');
      for (const el of candidates) {
        if (!visible(el)) continue;
        if (el.closest && el.closest('#__ic_autonext_root')) continue;
        const t = (el.textContent || '').replace(/\s+/g, '');
        if (POPUP_CONTINUE_RE.test(t)) {
          const inModal = el.closest('[class*="modal"], [class*="dialog"], [class*="popup"], [class*="pop"], [class*="mask"], [class*="layer"], [class*="guide"], [class*="download"]');
          if (inModal) {
            clickTarget(el).click();
            toast(`已自动关闭弹窗「${t}」`);
            return true;
          }
        }
      }
      // 隐藏手机版慕课底部/全屏“下载 App”引导条，避免挡住播放器和按钮
      d.querySelectorAll('[class*="download"], [class*="openApp"], [class*="open-app"], [class*="appGuide"], [class*="wake-app"]').forEach((box) => {
        if (!visible(box)) return;
        if (box.closest && box.closest('#__ic_autonext_root')) return;
        const txt = (box.textContent || '').trim();
        if (txt.length < 120 && APP_GUIDE_RE.test(txt) && !box.querySelector('video')) {
          box.style.setProperty('display', 'none', 'important');
        }
      });
    }
    return false;
  };

  /* =========================================================================
   * 5. 视频播放控制、自动续播与自动下一节
   * ========================================================================= */
  const getAllVideos = () => {
    const out = [];
    for (const d of collectDocs()) {
      try {
        d.querySelectorAll('video').forEach((v) => out.push(v));
      } catch (e) {}
    }
    return out;
  };

  const safePlay = async (v) => {
    if (!v || !v.isConnected) return false;
    try {
      if (state.autoMute && !v.muted) {
        v.muted = true;
      }
      const p = v.play();
      if (p && typeof p.then === 'function') {
        await p;
      }
      return true;
    } catch (err) {
      // 如果因为自动播放策略被拦截，自动静音后再尝试播放
      try {
        v.muted = true;
        const p2 = v.play();
        if (p2 && typeof p2.then === 'function') {
          await p2;
        }
        return true;
      } catch (e2) {
        return false;
      }
    }
  };

  const applyRate = () => {
    for (const v of getAllVideos()) {
      try {
        if (v.playbackRate !== state.rate) v.playbackRate = state.rate;
      } catch (e) {}
    }
  };

  const goNextNow = (manual = false) => {
    const now = Date.now();
    if (!manual && now - state.lastAttempt < 7000) return false;
    state.lastAttempt = now;

    const btn = findNextButton() || findNextInCatalog();
    if (btn) {
      state.nextCount += 1;
      state.lastStatus = `已自动跳转第 ${state.nextCount} 节`;
      syncUI();
      toast(manual ? '已手动点击「下一节」' : '已自动点击「下一节」');
      btn.click();
      // 跳转后延迟尝试自动播放新视频
      setTimeout(() => {
        const vids = getAllVideos();
        vids.forEach((v) => {
          applyRate();
          if (v.paused && !v.ended) safePlay(v);
        });
      }, 2200);
      return true;
    }
    toast('未找到可点的「下一节」或下个目录项');
    return false;
  };

  let pendingEndCheck = false;
  const afterEnded = (refVideo) => {
    if (!state.running || pendingEndCheck) return;
    pendingEndCheck = true;
    const href0 = location.href;
    const src0 = refVideo ? (refVideo.currentSrc || refVideo.src || '') : '';
    const started = Date.now();

    const tick = () => {
      if (!state.running) {
        pendingEndCheck = false;
        return;
      }
      if (location.href !== href0) {
        pendingEndCheck = false;
        return;
      }
      const vids = getAllVideos();
      // 平台自己切换了新视频且已开始播放
      if (vids.some((v) => v !== refVideo && !v.paused && v.currentTime > 0.5)) {
        pendingEndCheck = false;
        return;
      }
      if (refVideo && refVideo.isConnected) {
        const curSrc = refVideo.currentSrc || refVideo.src || '';
        if (src0 && curSrc && curSrc !== src0) {
          pendingEndCheck = false;
          if (refVideo.paused) safePlay(refVideo);
          return;
        }
        if (refVideo.duration > 3 && refVideo.currentTime < refVideo.duration - 2) {
          pendingEndCheck = false;
          return;
        }
      }

      // 等平台自跳最多 4.5 秒，超时直接兜底点击
      if (Date.now() - started < 4500) {
        setTimeout(tick, 600);
        return;
      }

      pendingEndCheck = false;
      goNextNow(false);
    };

    setTimeout(tick, 800);
  };

  const bindVideos = () => {
    const vids = getAllVideos();
    for (const v of vids) {
      if (!bound.has(v)) {
        bound.add(v);
        // 允许手机内联播放，防止 iOS/部分安卓浏览器强行全屏打断后台
        try {
          v.setAttribute('playsinline', '');
          v.setAttribute('webkit-playsinline', '');
        } catch (e) {}

        try { v.playbackRate = state.rate; } catch (e) {}

        v.addEventListener('ended', () => afterEnded(v));
        v.addEventListener('loadedmetadata', () => {
          try { v.playbackRate = state.rate; } catch (e) {}
          if (state.running && v.paused) safePlay(v);
        });
        v.addEventListener('pause', () => {
          if (!state.running) return;
          if (v.duration > 3 && v.currentTime > 2 && v.duration - v.currentTime < 1.0) {
            afterEnded(v);
          } else if (state.bgKeepAlive && v.duration > 3 && !v.ended) {
            // 后台/切屏导致的意外暂停：延迟 1.2 秒后自动续播
            setTimeout(() => {
              if (state.running && state.bgKeepAlive && v.isConnected && v.paused && !v.ended) {
                if (v.duration - v.currentTime >= 1.0) {
                  safePlay(v);
                }
              }
            }, 1200);
          }
        });
      } else {
        try {
          if (v.playbackRate !== state.rate) v.playbackRate = state.rate;
        } catch (e) {}
      }

      // 巡检逻辑：如果在运行中，检查是否播完或意外停播
      if (state.running) {
        if (v.ended || (v.duration > 3 && v.currentTime > 2 && v.duration - v.currentTime < 0.8)) {
          afterEnded(v);
        } else if (state.bgKeepAlive && v.paused && v.readyState >= 2 && v.duration > 3) {
          safePlay(v);
        }
      }
    }

    if (state.running) {
      dismissBlockingPopup();
    }
    updateMediaSession();
    syncUI();
  };

  /* =========================================================================
   * 6. 后台不易被节流的 Web Worker 定时心跳
   * ========================================================================= */
  const startHeartbeat = () => {
    let workerStarted = false;
    try {
      const code = `setInterval(() => postMessage('tick'), 1500);`;
      const blob = new Blob([code], { type: 'application/javascript' });
      const worker = new Worker(URL.createObjectURL(blob));
      worker.onmessage = () => bindVideos();
      workerStarted = true;
    } catch (e) {}

    // 兜底主线程定时（防止页面 CSP 禁用了 Blob Worker）
    setInterval(bindVideos, workerStarted ? 4000 : 1500);
  };

  /* =========================================================================
   * 7. 移动端友好可拖动悬浮胶囊 + 折叠控制面板（仅在顶层窗口挂载）
   * ========================================================================= */
  let pillEl = null;
  let panelEl = null;
  let toastBox = null;
  let uiRefs = {};

  const toast = (msg) => {
    if (window.top !== window) return;
    if (!toastBox) return;
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = [
      'background:rgba(15,23,42,.92)', 'color:#f8fafc',
      'font:12px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif',
      'padding:7px 12px', 'border-radius:10px', 'max-width:78vw',
      'box-shadow:0 4px 16px rgba(0,0,0,.3)', 'margin-top:6px',
      'backdrop-filter:blur(8px)', '-webkit-backdrop-filter:blur(8px)',
    ].join(';');
    toastBox.appendChild(t);
    setTimeout(() => t.remove(), 3600);
  };

  const syncUI = () => {
    if (!pillEl) return;
    const statusDot = state.running ? '🟢' : '⏸';
    const bgTag = state.bgKeepAlive ? '·后台' : '';
    pillEl.textContent = `${statusDot} ${state.rate}x${bgTag}`;
    pillEl.style.background = state.running
      ? 'linear-gradient(135deg, rgba(16,185,129,.92), rgba(5,150,105,.92))'
      : 'rgba(51,65,85,.88)';

    if (uiRefs.runBtn) {
      uiRefs.runBtn.textContent = state.running ? '⏸ 暂停自动刷课' : '▶ 启动自动刷课';
      uiRefs.runBtn.style.background = state.running ? '#ef4444' : '#10b981';
    }
    if (uiRefs.bgBtn) {
      uiRefs.bgBtn.textContent = `后台保活：${state.bgKeepAlive ? '开' : '关'}`;
      uiRefs.bgBtn.style.background = state.bgKeepAlive ? 'rgba(16,185,129,.25)' : 'rgba(255,255,255,.08)';
      uiRefs.bgBtn.style.borderColor = state.bgKeepAlive ? '#10b981' : 'rgba(255,255,255,.15)';
    }
    if (uiRefs.muteBtn) {
      uiRefs.muteBtn.textContent = `静音防拦：${state.autoMute ? '开' : '关'}`;
      uiRefs.muteBtn.style.background = state.autoMute ? 'rgba(16,185,129,.25)' : 'rgba(255,255,255,.08)';
      uiRefs.muteBtn.style.borderColor = state.autoMute ? '#10b981' : 'rgba(255,255,255,.15)';
    }
    if (uiRefs.wakeBtn) {
      uiRefs.wakeBtn.textContent = `屏幕常亮：${state.wakeLock ? '开' : '关'}`;
      uiRefs.wakeBtn.style.background = state.wakeLock ? 'rgba(59,130,246,.3)' : 'rgba(255,255,255,.08)';
      uiRefs.wakeBtn.style.borderColor = state.wakeLock ? '#3b82f6' : 'rgba(255,255,255,.15)';
    }
    if (uiRefs.rateBtns) {
      uiRefs.rateBtns.forEach(({ btn, r }) => {
        btn.style.background = r === state.rate ? '#10b981' : 'rgba(255,255,255,.1)';
        btn.style.color = '#fff';
      });
    }
    if (uiRefs.meta) {
      const vids = getAllVideos();
      const v = vids[0];
      const prog = v && v.duration > 0
        ? `${Math.floor(v.currentTime)}s / ${Math.floor(v.duration)}s`
        : '等待视频加载';
      uiRefs.meta.textContent = `v${VERSION} · ${prog} · 已连播 ${state.nextCount} 节`;
    }
  };

  const mountUI = () => {
    if (window.top !== window) return;
    if (document.getElementById('__ic_autonext_root')) return;

    const root = document.createElement('div');
    root.id = '__ic_autonext_root';
    root.style.cssText = 'position:fixed;right:14px;bottom:74px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;touch-action:none;';

    // Toast 容器
    toastBox = document.createElement('div');
    toastBox.style.cssText = 'position:fixed;right:14px;bottom:124px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;pointer-events:none;';
    document.body.appendChild(toastBox);

    // 悬浮胶囊
    pillEl = document.createElement('div');
    pillEl.style.cssText = [
      'color:#fff', 'font-size:13px', 'font-weight:600', 'line-height:1',
      'padding:10px 14px', 'border-radius:999px', 'cursor:pointer',
      'box-shadow:0 4px 14px rgba(0,0,0,.32)', 'user-select:none',
      '-webkit-user-select:none', 'white-space:nowrap',
      'border:1px solid rgba(255,255,255,.22)',
    ].join(';');

    // 支持拖动悬浮胶囊
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startRight = 14;
    let startBottom = 74;

    const onPointerDown = (e) => {
      dragging = true;
      moved = false;
      const pt = e.touches ? e.touches[0] : e;
      startX = pt.clientX;
      startY = pt.clientY;
      startRight = parseFloat(root.style.right) || 14;
      startBottom = parseFloat(root.style.bottom) || 74;
    };
    const onPointerMove = (e) => {
      if (!dragging) return;
      const pt = e.touches ? e.touches[0] : e;
      const dx = pt.clientX - startX;
      const dy = pt.clientY - startY;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
      if (!moved) return;
      const nextRight = Math.max(8, Math.min(window.innerWidth - 90, startRight - dx));
      const nextBottom = Math.max(12, Math.min(window.innerHeight - 60, startBottom - dy));
      root.style.right = `${nextRight}px`;
      root.style.bottom = `${nextBottom}px`;
    };
    const onPointerUp = () => {
      dragging = false;
    };

    pillEl.addEventListener('mousedown', onPointerDown);
    pillEl.addEventListener('touchstart', onPointerDown, { passive: true });
    window.addEventListener('mousemove', onPointerMove, { passive: true });
    window.addEventListener('touchmove', onPointerMove, { passive: true });
    window.addEventListener('mouseup', onPointerUp);
    window.addEventListener('touchend', onPointerUp);

    pillEl.addEventListener('click', () => {
      if (moved) return;
      state.panelOpen = !state.panelOpen;
      panelEl.style.display = state.panelOpen ? 'block' : 'none';
      ensureAudioKeepAlive();
      syncUI();
    });

    // 折叠控制面板
    panelEl = document.createElement('div');
    panelEl.style.cssText = [
      'display:none', 'position:fixed', 'right:14px', 'bottom:124px',
      'width:270px', 'max-width:calc(100vw - 28px)',
      'background:rgba(15,23,42,.94)', 'color:#f8fafc',
      'border:1px solid rgba(255,255,255,.14)', 'border-radius:16px',
      'padding:14px', 'box-shadow:0 12px 32px rgba(0,0,0,.45)',
      'backdrop-filter:blur(12px)', '-webkit-backdrop-filter:blur(12px)',
    ].join(';');

    const titleRow = document.createElement('div');
    titleRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;';
    const title = document.createElement('div');
    title.textContent = '慕课后台刷课助手';
    title.style.cssText = 'font-size:14px;font-weight:700;';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'border:0;background:transparent;color:#94a3b8;font-size:16px;cursor:pointer;padding:2px 6px;';
    closeBtn.onclick = () => {
      state.panelOpen = false;
      panelEl.style.display = 'none';
    };
    titleRow.append(title, closeBtn);

    // 运行开关
    const runBtn = document.createElement('button');
    runBtn.style.cssText = 'width:100%;border:0;color:#fff;font-size:13px;font-weight:600;padding:9px 12px;border-radius:10px;cursor:pointer;margin-bottom:10px;';
    runBtn.onclick = () => {
      state.running = !state.running;
      saveConfig();
      syncWakeLock();
      syncUI();
      toast(state.running ? '已开启自动刷课' : '已暂停自动刷课');
    };

    // 倍速行
    const rateLabel = document.createElement('div');
    rateLabel.textContent = '播放倍速';
    rateLabel.style.cssText = 'font-size:11px;color:#94a3b8;margin-bottom:6px;';
    const rateRow = document.createElement('div');
    rateRow.style.cssText = 'display:flex;gap:5px;margin-bottom:10px;';
    const rateBtns = RATES.map((r) => {
      const btn = document.createElement('button');
      btn.textContent = `${r}x`;
      btn.style.cssText = 'flex:1;border:0;font-size:12px;font-weight:600;padding:7px 0;border-radius:8px;cursor:pointer;';
      btn.onclick = () => {
        state.rate = r;
        saveConfig();
        applyRate();
        syncUI();
        toast(`倍速已设为 ${r}x`);
      };
      rateRow.appendChild(btn);
      return { btn, r };
    });

    // 功能开关网格
    const toggleGrid = document.createElement('div');
    toggleGrid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:10px;';
    const makeToggle = (onClick) => {
      const b = document.createElement('button');
      b.style.cssText = 'border:1px solid rgba(255,255,255,.15);color:#f8fafc;font-size:12px;padding:7px 6px;border-radius:8px;cursor:pointer;';
      b.onclick = onClick;
      return b;
    };

    const bgBtn = makeToggle(() => {
      state.bgKeepAlive = !state.bgKeepAlive;
      saveConfig();
      if (state.bgKeepAlive) ensureAudioKeepAlive();
      syncUI();
      toast(state.bgKeepAlive ? '已开启后台防暂停保活' : '已关闭后台保活');
    });

    const muteBtn = makeToggle(() => {
      state.autoMute = !state.autoMute;
      saveConfig();
      getAllVideos().forEach((v) => { v.muted = state.autoMute; });
      syncUI();
      toast(state.autoMute ? '已开启静音防拦截' : '已关闭自动静音');
    });

    const wakeBtn = makeToggle(() => {
      state.wakeLock = !state.wakeLock;
      saveConfig();
      syncWakeLock();
      syncUI();
      toast(state.wakeLock ? '已请求屏幕常亮' : '已关闭屏幕常亮');
    });

    const nextBtn = makeToggle(() => {
      goNextNow(true);
    });
    nextBtn.textContent = '⏭ 立即下一节';
    nextBtn.style.background = 'rgba(255,255,255,.12)';

    toggleGrid.append(bgBtn, muteBtn, wakeBtn, nextBtn);

    const meta = document.createElement('div');
    meta.style.cssText = 'font-size:11px;color:#94a3b8;text-align:center;';

    panelEl.append(titleRow, runBtn, rateLabel, rateRow, toggleGrid, meta);
    root.appendChild(pillEl);
    document.body.append(root, panelEl);

    uiRefs = { runBtn, bgBtn, muteBtn, wakeBtn, rateBtns, meta };
    syncUI();
  };

  /* =========================================================================
   * 8. 启动入口
   * ========================================================================= */
  const init = () => {
    mountUI();
    bindVideos();
    startHeartbeat();
    updateMediaSession();
    toast(`后台刷课助手 v${VERSION} 已就绪（${state.rate}x）`);
  };

  if (document.readyState === 'loading') {
    origDocAdd.call(document, 'DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  window.__icAutoNext = {
    installed: true,
    version: VERSION,
    start() { state.running = true; saveConfig(); syncUI(); },
    stop() { state.running = false; saveConfig(); syncUI(); },
    rate(r) { state.rate = Number(r) || 1; saveConfig(); applyRate(); syncUI(); },
    next() { return goNextNow(true); },
    toast,
  };
})();
