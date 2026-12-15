const WS_URL = 'ws://127.0.0.1:17892';
const STORAGE_KEY_ENABLED = 'bridgeEnabled';
const KEEPALIVE_ALARM_NAME = 'keepalive';
// Hardcoded script build version so Chrome SW ScriptCache staleness is always detected
// (chrome.runtime.getManifest().version can read an updated manifest.json from disk even while SW runs an older cached script)
const EXTENSION_VERSION = '1.0.6';

let ws = null;
let bridgeEnabled = true;
let wsState = 'disconnected'; // 'connected' | 'connecting' | 'disconnected' | 'paused'
let reconnectTimer = null;
let reconnectDelayMs = 2000;
let lastActiveWebTab = null; // BridgeTabInfo | null
let lastError = '';
let connectedAt = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label = '操作') {
  let timer = null;
  return Promise.race([
    promise.finally(() => {
      if (timer !== null) clearTimeout(timer);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} 超时 (${Math.round(ms / 1000)}s)`));
      }, ms);
    }),
  ]);
}

function randomBetween(min, max) {
  const lo = Math.max(200, Math.min(min, max));
  const hi = Math.max(lo, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
}

function isRegularWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function isRestrictedUrl(url) {
  if (!url || typeof url !== 'string') return true;
  if (!/^https?:\/\//i.test(url)) return true;
  if (/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url)) {
    return true;
  }
  return false;
}

function normalizeTargetUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // Reject non-http(s) schemes like chrome://, file://, javascript:
    return '';
  }
  return `https://${trimmed}`;
}

function toBridgeTabInfo(tab) {
  if (!tab || typeof tab.id !== 'number') return null;
  return {
    tabId: tab.id,
    url: tab.url || '',
    title: tab.title || '',
    isLoading: tab.status === 'loading',
  };
}

function updateBadge() {
  let text = 'OFF';
  let color = '#888D92';
  let title = 'cuc robot AI 浏览器桥接（等待客户端连接）';

  if (!bridgeEnabled) {
    text = '||';
    color = '#FF7D00';
    title = 'cuc robot AI 浏览器桥接（已暂停）';
  } else if (ws && ws.readyState === WebSocket.OPEN) {
    text = 'ON';
    color = '#3BB346';
    title = 'cuc robot AI 浏览器桥接（已连接到 cuc robot AI版）';
  }

  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
    chrome.action.setTitle({ title });
  } catch {
    // Ignore transient badge update errors
  }
}

function sendWs(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

async function ensureKeepaliveAlarm() {
  try {
    await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.4 });
  } catch {
    // Ignore alarm creation failure
  }
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  clearReconnectTimer();
  if (!bridgeEnabled) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(5000, reconnectDelayMs + 1000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function disconnectWebSocket(markPaused = false) {
  clearReconnectTimer();
  const prev = ws;
  ws = null;
  if (prev) {
    try {
      prev.onopen = null;
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      prev.close();
    } catch {
      // Ignore close error
    }
  }
  wsState = markPaused ? 'paused' : 'disconnected';
  connectedAt = null;
  updateBadge();
}

function connectWebSocket() {
  if (!bridgeEnabled) {
    disconnectWebSocket(true);
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  clearReconnectTimer();
  wsState = 'connecting';
  updateBadge();

  let socket;
  try {
    socket = new WebSocket(WS_URL);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    wsState = 'disconnected';
    updateBadge();
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.onopen = async () => {
    if (ws !== socket) {
      try {
        socket.close();
      } catch {
        // Ignore stale socket close
      }
      return;
    }
    wsState = 'connected';
    reconnectDelayMs = 2000;
    lastError = '';
    connectedAt = Date.now();
    updateBadge();

    const activeTab = await findCurrentWebTabSafe();
    sendWs({
      type: 'hello',
      extensionVersion: EXTENSION_VERSION,
      capabilities: ['create_tab', 'close_tab', 'focus_tab', 'multi_tab_rpc'],
      activeTab: activeTab || undefined,
    });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(String(event.data || ''));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      sendWs({ type: 'pong', ts: msg.ts ?? Date.now() });
      return;
    }

    if (msg.type === 'request' && typeof msg.id === 'string' && typeof msg.method === 'string') {
      void handleRpcRequest(msg);
    }
  };

  socket.onerror = () => {
    lastError = '等待本机 cuc robot AI版桌面客户端监听端口 17892';
  };

  socket.onclose = () => {
    if (ws === socket) {
      ws = null;
    }
    connectedAt = null;
    if (!bridgeEnabled) {
      wsState = 'paused';
      updateBadge();
      return;
    }
    wsState = 'disconnected';
    updateBadge();
    scheduleReconnect();
  };
}

// ---------------------------------------------------------------------------
// Active regular web tab discovery & sync
// ---------------------------------------------------------------------------
async function findCurrentWebTabSafe() {
  try {
    const tab = await resolveTargetTab({ allowMissing: true });
    if (tab && isRegularWebUrl(tab.url)) {
      const info = toBridgeTabInfo(tab);
      lastActiveWebTab = info;
      return info;
    }
  } catch {
    // Ignore
  }
  return lastActiveWebTab;
}

async function resolveTargetTab({ forNavigate = false, allowMissing = false, tabId = undefined } = {}) {
  // 0. Explicit tabId targeting (used by parallel multi-tab workers)
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    try {
      const explicit = await chrome.tabs.get(tabId);
      if (explicit && typeof explicit.id === 'number') {
        return explicit;
      }
    } catch {
      if (allowMissing) return null;
      throw new Error(`指定的 Chrome 标签页 (${tabId}) 已关闭或不存在`);
    }
  }

  // 1. Active tab of the last focused normal window
  let activeFallbackTab = null;
  try {
    const focusedTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const focused = focusedTabs[0];
    if (focused && typeof focused.id === 'number') {
      if (isRegularWebUrl(focused.url)) {
        lastActiveWebTab = toBridgeTabInfo(focused);
        return focused;
      }
      if (
        forNavigate &&
        (!focused.url ||
          focused.url === 'chrome://newtab/' ||
          focused.url === 'about:blank' ||
          focused.url.startsWith('chrome://new-tab-page'))
      ) {
        activeFallbackTab = focused;
      }
    }
  } catch {
    // Continue fallback search
  }

  // 2. Last known regular web tab (if still open and valid)
  if (lastActiveWebTab && typeof lastActiveWebTab.tabId === 'number') {
    try {
      const prev = await chrome.tabs.get(lastActiveWebTab.tabId);
      if (prev && isRegularWebUrl(prev.url)) {
        lastActiveWebTab = toBridgeTabInfo(prev);
        return prev;
      }
    } catch {
      lastActiveWebTab = null;
    }
  }

  // 3. Any active regular web tab across normal Chrome windows
  try {
    const activeTabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
    const regularActive = activeTabs.find((t) => typeof t.id === 'number' && isRegularWebUrl(t.url));
    if (regularActive) {
      lastActiveWebTab = toBridgeTabInfo(regularActive);
      return regularActive;
    }
  } catch {
    // Continue
  }

  // 4. Most recently accessed regular web tab in any normal window
  try {
    const allNormalTabs = await chrome.tabs.query({ windowType: 'normal' });
    const regularTabs = allNormalTabs
      .filter((t) => typeof t.id === 'number' && isRegularWebUrl(t.url))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    if (regularTabs.length > 0) {
      lastActiveWebTab = toBridgeTabInfo(regularTabs[0]);
      return regularTabs[0];
    }
  } catch {
    // Continue
  }

  if (forNavigate && activeFallbackTab) {
    return activeFallbackTab;
  }

  if (allowMissing || forNavigate) {
    return null;
  }

  throw new Error('未找到可采集的常规网页标签页，请先在 Chrome 中打开目标网页（不支持 chrome:// 系统页面）');
}

function pushTabUpdate(tab) {
  if (!tab || typeof tab.id !== 'number' || !isRegularWebUrl(tab.url)) {
    return;
  }
  const info = toBridgeTabInfo(tab);
  if (!info) return;
  lastActiveWebTab = info;
  if (bridgeEnabled && ws && ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'tab_update', activeTab: info });
  }
}

// ---------------------------------------------------------------------------
// Content script injection & messaging (strictly declarative, zero eval)
// Uses injectImmediately: true so heavy/streaming pages (e.g. liveblogs/video)
// never hang waiting for document_idle.
// ---------------------------------------------------------------------------
async function ensureContentScript(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || isRestrictedUrl(tab.url)) {
    throw new Error('当前标签页为 Chrome 系统页面或扩展商店页面，无法注入采集脚本，请切换到普通网页');
  }

  try {
    const pingResp = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: '__bridge_ping' }),
      2200,
      'content script ping'
    );
    if (pingResp && pingResp.ok && pingResp.loaded) {
      return;
    }
  } catch {
    // Not injected yet or tab just navigated — inject immediately below
  }

  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
        injectImmediately: true,
      }),
      6000,
      '注入页面桥接脚本'
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无法在当前标签页加载桥接脚本：${msg}`);
  }
}

async function sendToContent(tabId, type, params = {}, timeoutMs = 14000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureContentScript(tabId);
      const resp = await withTimeout(
        chrome.tabs.sendMessage(tabId, { type, params }),
        timeoutMs,
        `页面脚本 ${type}`
      );
      if (!resp) {
        throw new Error('页面桥接脚本未返回响应，请刷新标签页后重试');
      }
      if (!resp.ok) {
        throw new Error(resp.error || '页面脚本执行失败');
      }
      return resp.result;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransientChannel =
        /receiving end does not exist|message port closed|message channel closed|could not establish connection/i.test(
          msg
        );
      if (attempt === 0 && isTransientChannel) {
        await sleep(350);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('页面脚本执行失败');
}

/**
 * Service-Worker-driven smooth scroll (immune to Chromium background/occluded tab setTimeout throttling!).
 */
async function runServiceWorkerScroll(tabId, params = {}) {
  const direction = params.direction === 'up' ? 'up' : 'down';
  const times = Math.max(1, Math.min(8, Math.floor(Number(params.times) || 2)));
  const returnToTop = Boolean(params.returnToTop);
  const toBottom = Boolean(params.toBottom);
  const selector =
    typeof params.selector === 'string' && params.selector.trim()
      ? params.selector.trim()
      : undefined;

  let lastPos = { scrollY: 0, scrollHeight: 0, atBottom: false, scrolledTarget: 'window' };
  const totalSteps = toBottom ? 3 : times;
  for (let i = 0; i < totalSteps; i++) {
    lastPos = await sendToContent(
      tabId,
      'scroll_step',
      {
        direction,
        selector,
        toBottom,
        stepIndex: i + 1,
        totalSteps,
      },
      6000
    );
    await sleep(toBottom ? 320 : 260);
  }

  if (returnToTop) {
    lastPos = await sendToContent(
      tabId,
      'scroll_step',
      {
        direction: 'up',
        selector,
        returnToTop: true,
      },
      6000
    );
    await sleep(220);
  }

  return lastPos;
}

// ---------------------------------------------------------------------------
// Navigation & interactive settle helpers (early interactive exit for liveblogs)
// ---------------------------------------------------------------------------
async function waitForTabSettle(tabId, timeoutMs = 15000, requireUpdateFirst = false) {
  const capMs = Math.max(3000, Math.min(18000, Number(timeoutMs) || 15000));
  await new Promise((resolve) => {
    let settled = false;
    let sawLoading = !requireUpdateFirst;
    let settleTimer = null;
    let maxTimer = null;
    let probeInterval = null;
    const startTs = Date.now();

    const finish = () => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (probeInterval) clearInterval(probeInterval);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const scheduleSettle = (ms) => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, ms);
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (settled || updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading' || changeInfo.url) {
        sawLoading = true;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      }
      if (changeInfo.status === 'complete' && sawLoading) {
        scheduleSettle(350);
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    maxTimer = setTimeout(finish, capMs);

    // Early readiness probe: heavy streaming pages (live video/ads) stay "loading"
    // long after DOM interactive text is already painted. Settle once interactive + text >= 250!
    probeInterval = setInterval(async () => {
      if (settled || Date.now() - startTs < 2400) return;
      try {
        const t = await chrome.tabs.get(tabId);
        if (!t || isRestrictedUrl(t.url)) return;
        if (t.status === 'complete' && sawLoading) {
          scheduleSettle(250);
          return;
        }
        const probed = await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId },
            injectImmediately: true,
            func: () => ({
              ready: document.readyState,
              len: (document.body?.textContent || '').replace(/\s+/g, ' ').trim().length,
            }),
          }),
          1800,
          'dom readiness probe'
        );
        const info = probed?.[0]?.result;
        if (
          info &&
          (info.ready === 'interactive' || info.ready === 'complete') &&
          info.len >= 250
        ) {
          scheduleSettle(450);
        }
      } catch {
        // Ignore probe errors during active navigation transitions
      }
    }, 950);

    if (!requireUpdateFirst) {
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (!settled && t && t.status === 'complete') {
            scheduleSettle(400);
          }
        })
        .catch(() => {});
    }
  });
}

function createNavTracker(tabId) {
  let started = false;
  let completed = false;
  let resolveStart = null;
  let resolveComplete = null;

  const startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });
  const completePromise = new Promise((resolve) => {
    resolveComplete = resolve;
  });

  const onUpdated = (updatedTabId, changeInfo) => {
    if (updatedTabId !== tabId) return;
    if (changeInfo.status === 'loading' || changeInfo.url) {
      started = true;
      if (resolveStart) {
        resolveStart(true);
        resolveStart = null;
      }
    }
    if (changeInfo.status === 'complete' && started) {
      completed = true;
      if (resolveComplete) {
        resolveComplete(true);
        resolveComplete = null;
      }
    }
  };

  chrome.tabs.onUpdated.addListener(onUpdated);

  return {
    startPromise,
    completePromise,
    hasStarted: () => started,
    hasCompleted: () => completed,
    cleanup: () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
    },
  };
}

async function waitAfterInteractiveAction(tabId, urlBefore, navTracker) {
  try {
    const startedNav = await Promise.race([
      navTracker.startPromise,
      sleep(750).then(() => false),
    ]);

    if (startedNav) {
      if (!navTracker.hasCompleted()) {
        await Promise.race([navTracker.completePromise, sleep(8000)]);
      }
      await sleep(350);
    } else {
      await sleep(650);
    }
  } finally {
    navTracker.cleanup();
  }

  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
    if (tab && isRegularWebUrl(tab.url)) {
      pushTabUpdate(tab);
    }
  } catch {
    // Tab may have closed
  }

  const urlAfter = tab?.url || urlBefore;
  const navigated = urlAfter !== urlBefore;

  let changedSnippet = '';
  try {
    const state = await sendToContent(tabId, 'get_page_state');
    changedSnippet = String(state?.snippet || '').slice(0, 420);
  } catch {
    changedSnippet = '';
  }

  return { urlAfter, navigated, changedSnippet };
}

// ---------------------------------------------------------------------------
// Image encoding & OffscreenCanvas cropping (Service Worker, zero DOM)
// ---------------------------------------------------------------------------
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(parts.join(''));
}

async function resizeDataUrlIfNeeded(rawDataUrl, maxWidth = 1280, quality = 0.78) {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return rawDataUrl;
  }
  try {
    const resp = await fetch(rawDataUrl);
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      if (bitmap.width <= maxWidth) {
        return rawDataUrl;
      }
      const scale = maxWidth / bitmap.width;
      const outW = Math.max(1, Math.round(bitmap.width * scale));
      const outH = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(outW, outH);
      const ctx = canvas.getContext('2d');
      if (!ctx) return rawDataUrl;
      ctx.drawImage(bitmap, 0, 0, outW, outH);
      const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      const buf = await outBlob.arrayBuffer();
      return `data:image/jpeg;base64,${arrayBufferToBase64(buf)}`;
    } finally {
      bitmap.close();
    }
  } catch {
    return rawDataUrl;
  }
}

async function cropRegionDataUrl(
  rawDataUrl,
  rect,
  dpr = 1,
  viewportWidth = 0,
  viewportHeight = 0,
  maxWidth = 1100,
  quality = 0.82
) {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return rawDataUrl;
  }
  const resp = await fetch(rawDataUrl);
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const scaleX = viewportWidth > 0 ? bitmap.width / viewportWidth : safeDpr;
    const scaleY = viewportHeight > 0 ? bitmap.height / viewportHeight : safeDpr;

    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round((rect.x || 0) * scaleX)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round((rect.y || 0) * scaleY)));
    const rawSw = Math.max(16, Math.round((rect.width || 16) * scaleX));
    const rawSh = Math.max(16, Math.round((rect.height || 16) * scaleY));
    const sw = Math.max(1, Math.min(bitmap.width - sx, rawSw));
    const sh = Math.max(1, Math.min(bitmap.height - sy, rawSh));

    let outW = sw;
    let outH = sh;
    if (outW > maxWidth) {
      const ratio = maxWidth / outW;
      outW = Math.max(1, Math.round(outW * ratio));
      outH = Math.max(1, Math.round(outH * ratio));
    }

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    if (!ctx) return rawDataUrl;
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buf = await outBlob.arrayBuffer();
    return `data:image/jpeg;base64,${arrayBufferToBase64(buf)}`;
  } finally {
    bitmap.close();
  }
}

// ---------------------------------------------------------------------------
// Pre-actions & pagination orchestration
// ---------------------------------------------------------------------------
async function runPreActionsOnTab(tabId, preActions) {
  if (!Array.isArray(preActions) || preActions.length === 0) return;

  for (const action of preActions) {
    if (!action || typeof action !== 'object') continue;

    if (action.type === 'wait_ms') {
      const ms = Math.min(15000, Math.max(100, Number(action.ms) || 1000));
      await sleep(ms);
    } else if (action.type === 'scroll') {
      await runServiceWorkerScroll(tabId, {
        direction: 'down',
        times: action.count ?? 2,
        returnToTop: false,
      });
    } else if (action.type === 'wait_selector' && action.selector) {
      const timeout = Math.min(20000, Math.max(1000, Number(action.ms) || 8000));
      const deadline = Date.now() + timeout;
      let found = false;
      while (Date.now() < deadline) {
        try {
          const res = await sendToContent(tabId, 'check_selector', { selector: action.selector });
          found = Boolean(res?.found);
        } catch {
          found = false;
        }
        if (found) break;
        await sleep(250);
      }
      if (!found && !action.optional) {
        throw new Error(`等待前置元素超时：${action.selector}`);
      }
    } else if (action.type === 'click' && action.selector) {
      const res = await sendToContent(tabId, 'pre_action_click', {
        selector: action.selector,
      }).catch(() => ({ ok: false }));
      if (!res?.ok && !action.optional) {
        throw new Error(`前置点击目标未找到：${action.selector}`);
      }
      await sleep(Number(action.ms) || 600);
    } else if (action.type === 'click_text' && (action.text || action.selector)) {
      const tab = await chrome.tabs.get(tabId);
      const urlBefore = tab?.url || '';
      const navTracker = createNavTracker(tabId);
      let clickInfo;
      try {
        clickInfo = await sendToContent(tabId, 'click_by_text', {
          text: action.text || '',
          selector: action.selector || '',
        });
      } catch (err) {
        navTracker.cleanup();
        clickInfo = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!clickInfo?.ok) {
        navTracker.cleanup();
        if (!action.optional) {
          throw new Error(`前置按钮点击未找到：${action.text || action.selector}`);
        }
      } else {
        await waitAfterInteractiveAction(tabId, urlBefore, navTracker);
      }
      if (action.ms) {
        await sleep(Math.min(10000, Math.max(100, Number(action.ms))));
      }
    } else if (action.type === 'type' && action.selector) {
      const submitFlag = Boolean(action.submit);
      const res = await sendToContent(tabId, 'pre_action_type', {
        selector: action.selector,
        text: action.text || '',
        submit: submitFlag,
      }).catch(() => ({ ok: false }));
      if (!res?.ok && !action.optional) {
        throw new Error(`前置输入目标未找到：${action.selector}`);
      }
      await sleep(Number(action.ms) || (submitFlag ? 1200 : 400));
    }
  }
}

async function executePaginationStepOnTab(tabId, pagination, prevCount = 0) {
  if (!pagination || pagination.type === 'none') {
    return { moved: false, reason: '当前规则为单页采集' };
  }

  const delayMs = randomBetween(pagination.delayMsMin || 1200, pagination.delayMsMax || 2500);
  await sleep(delayMs);

  if (pagination.type === 'scroll') {
    const beforeState = await sendToContent(tabId, 'get_page_state').catch(() => ({
      scrollHeight: 0,
    }));
    const beforeHeight = Number(beforeState?.scrollHeight || 0);

    await runServiceWorkerScroll(tabId, {
      direction: 'down',
      times: 2,
      returnToTop: false,
    }).catch(() => {});
    await sendToContent(tabId, 'scroll_to_bottom').catch(() => {});

    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      await sleep(450);
      const afterState = await sendToContent(tabId, 'get_page_state').catch(() => ({
        scrollHeight: 0,
      }));
      const afterHeight = Number(afterState?.scrollHeight || 0);
      if (afterHeight > beforeHeight + 60) {
        await sleep(400);
        return { moved: true };
      }
    }
    return {
      moved: false,
      reason: prevCount > 0 ? '页面已滚动到底部，未加载更多新内容' : '滚动后未检测到新增内容',
    };
  }

  // Click pagination
  const nextSel = String(pagination.nextSelector || '').trim();
  if (!nextSel) {
    return { moved: false, reason: '未配置下一页按钮选择器' };
  }

  const tabBefore = await chrome.tabs.get(tabId);
  const beforeState = await sendToContent(tabId, 'get_page_state').catch(() => ({
    url: tabBefore?.url || '',
    snippet: '',
    len: 0,
  }));

  const navTracker = createNavTracker(tabId);
  let clickCheck;
  try {
    clickCheck = await sendToContent(tabId, 'click_pagination_next', { selector: nextSel });
  } catch {
    navTracker.cleanup();
    return { moved: false, reason: '点击下一页失败' };
  }

  if (!clickCheck?.found) {
    navTracker.cleanup();
    return { moved: false, reason: clickCheck?.reason || '已到达最后一页' };
  }

  const deadline = Date.now() + 10000;
  try {
    while (Date.now() < deadline) {
      await sleep(350);
      const currentTab = await chrome.tabs.get(tabId).catch(() => null);
      const isLoading = currentTab?.status === 'loading';

      if (navTracker.hasCompleted() && !isLoading) {
        await sleep(650);
        if (currentTab) pushTabUpdate(currentTab);
        return { moved: true };
      }

      if (!isLoading) {
        const nowState = await sendToContent(tabId, 'get_page_state').catch(() => null);
        if (
          nowState &&
          (nowState.url !== beforeState.url ||
            nowState.snippet !== beforeState.snippet ||
            Math.abs((nowState.len || 0) - (beforeState.len || 0)) > 40)
        ) {
          await sleep(650);
          if (currentTab) pushTabUpdate(currentTab);
          return { moved: true };
        }
      }
    }
  } finally {
    navTracker.cleanup();
  }

  return { moved: false, reason: '点击下一页后页面内容未发生变化' };
}

// ---------------------------------------------------------------------------
// 19 BridgeRpcMethod Dispatcher
// ---------------------------------------------------------------------------
async function dispatchRpc(method, params = {}) {
  switch (method) {
    case 'get_active_tab': {
      const tab = await resolveTargetTab({ allowMissing: true, tabId: params.tabId });
      if (!tab || !isRegularWebUrl(tab.url)) {
        return null;
      }
      const info = toBridgeTabInfo(tab);
      if (params.tabId === undefined) lastActiveWebTab = info;
      return info;
    }

    case 'create_tab': {
      const targetUrl = normalizeTargetUrl(params.url);
      if (!targetUrl) {
        throw new Error('请输入有效的 http/https 目标网址');
      }
      const timeoutMs = Number(params.timeoutMs) || 15000;
      const created = await chrome.tabs.create({
        url: targetUrl,
        active: Boolean(params.active),
      });
      await waitForTabSettle(created.id, timeoutMs, false);
      const finalTab = await chrome.tabs.get(created.id);
      return toBridgeTabInfo(finalTab);
    }

    case 'close_tab': {
      const targetTabId = Number(params.tabId);
      if (Number.isFinite(targetTabId)) {
        await chrome.tabs.remove(targetTabId).catch(() => {});
      }
      return { ok: true };
    }

    case 'focus_tab': {
      const targetTabId = Number(params.tabId);
      if (Number.isFinite(targetTabId)) {
        const tab = await chrome.tabs.get(targetTabId).catch(() => null);
        if (tab) {
          await chrome.tabs.update(targetTabId, { active: true }).catch(() => {});
          if (typeof tab.windowId === 'number') {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
        }
      }
      return { ok: true };
    }

    case 'navigate': {
      const targetUrl = normalizeTargetUrl(params.url);
      if (!targetUrl) {
        throw new Error('请输入有效的 http/https 目标网址');
      }
      const timeoutMs = Number(params.timeoutMs) || 15000;
      const existingTab = await resolveTargetTab({
        forNavigate: true,
        tabId: params.tabId,
      });
      let targetTabId;

      if (existingTab && typeof existingTab.id === 'number') {
        targetTabId = existingTab.id;
        const waitPromise = waitForTabSettle(targetTabId, timeoutMs, true);
        await chrome.tabs.update(targetTabId, { url: targetUrl });
        await waitPromise;
      } else {
        const created = await chrome.tabs.create({ url: targetUrl, active: true });
        targetTabId = created.id;
        await waitForTabSettle(targetTabId, timeoutMs, false);
      }

      const finalTab = await chrome.tabs.get(targetTabId);
      if (params.tabId === undefined) pushTabUpdate(finalTab);
      return toBridgeTabInfo(finalTab);
    }

    case 'go_back': {
      const tab = await resolveTargetTab();
      const waitPromise = waitForTabSettle(tab.id, 10000, true);
      await chrome.tabs.goBack(tab.id);
      await Promise.race([waitPromise, sleep(2500)]);
      const updated = await chrome.tabs.get(tab.id);
      pushTabUpdate(updated);
      return toBridgeTabInfo(updated);
    }

    case 'go_forward': {
      const tab = await resolveTargetTab();
      const waitPromise = waitForTabSettle(tab.id, 10000, true);
      await chrome.tabs.goForward(tab.id);
      await Promise.race([waitPromise, sleep(2500)]);
      const updated = await chrome.tabs.get(tab.id);
      pushTabUpdate(updated);
      return toBridgeTabInfo(updated);
    }

    case 'reload': {
      const tab = await resolveTargetTab();
      const waitPromise = waitForTabSettle(tab.id, 15000, true);
      await chrome.tabs.reload(tab.id, { bypassCache: Boolean(params.bypassCache) });
      await waitPromise;
      const updated = await chrome.tabs.get(tab.id);
      pushTabUpdate(updated);
      return toBridgeTabInfo(updated);
    }

    case 'set_zoom': {
      const tab = await resolveTargetTab();
      const raw = Number(params.factor ?? params.zoomFactor ?? 1.0);
      const safe = Number.isFinite(raw) ? raw : 1.0;
      const clamped = Math.round(Math.min(2.0, Math.max(0.5, safe)) * 100) / 100;
      await chrome.tabs.setZoom(tab.id, clamped);
      return { factor: clamped, zoomFactor: clamped };
    }

    case 'capture_screenshot': {
      let tab = await resolveTargetTab();
      try {
        const win = await chrome.windows.get(tab.windowId);
        if (win && win.state === 'minimized') {
          await chrome.windows.update(tab.windowId, { state: 'normal' });
          await sleep(220);
        }
      } catch {
        // Ignore window state probe failure
      }
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await sleep(160);
        tab = await chrome.tabs.get(tab.id);
      }
      let rawDataUrl = '';
      let lastCapErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
            format: 'jpeg',
            quality: 80,
          });
          if (rawDataUrl) break;
        } catch (capErr) {
          lastCapErr = capErr;
          if (attempt === 0) {
            await sleep(550);
          }
        }
      }
      if (!rawDataUrl) {
        const reason = lastCapErr instanceof Error ? lastCapErr.message : String(lastCapErr || '截图返回为空');
        throw new Error(`截取 Chrome 画面失败：${reason}`);
      }
      const dataUrl = await resizeDataUrlIfNeeded(rawDataUrl, 1280, 0.78);
      const commaIdx = dataUrl.indexOf(',');
      const base64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      return {
        dataUrl,
        base64,
        url: tab.url || '',
        title: tab.title || '',
      };
    }

    case 'take_interactive_snapshot': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const snapshot = await sendToContent(tab.id, 'take_interactive_snapshot', {}, 15000);
      if (params.tabId === undefined) pushTabUpdate(tab);
      return snapshot;
    }

    case 'inspect_dom': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      return await sendToContent(tab.id, 'inspect_dom', params || {}, 15000);
    }

    case 'click_by_uid': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const urlBefore = tab.url || '';
      const navTracker = createNavTracker(tab.id);
      let clickInfo;
      try {
        clickInfo = await sendToContent(tab.id, 'click_by_uid', { uid: params.uid });
      } catch (err) {
        navTracker.cleanup();
        return {
          ok: false,
          clickedText: '',
          selector: '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!clickInfo?.ok) {
        navTracker.cleanup();
        return {
          ok: false,
          clickedText: '',
          selector: '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: clickInfo?.error || '点击失败',
        };
      }
      const settled = await waitAfterInteractiveAction(tab.id, urlBefore, navTracker);
      return {
        ok: true,
        clickedText: clickInfo.clickedText || '',
        selector: clickInfo.selector || '',
        urlBefore,
        ...settled,
      };
    }

    case 'click_by_text': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const urlBefore = tab.url || '';
      const navTracker = createNavTracker(tab.id);
      let clickInfo;
      try {
        clickInfo = await sendToContent(tab.id, 'click_by_text', {
          text: params.text || '',
          selector: params.selector || '',
        });
      } catch (err) {
        navTracker.cleanup();
        return {
          ok: false,
          clickedText: '',
          selector: params.selector || '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!clickInfo?.ok) {
        navTracker.cleanup();
        return {
          ok: false,
          clickedText: '',
          selector: params.selector || '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          changedSnippet: '',
          error: clickInfo?.error || '未找到目标按钮',
        };
      }
      const settled = await waitAfterInteractiveAction(tab.id, urlBefore, navTracker);
      return {
        ok: true,
        clickedText: clickInfo.clickedText || params.text || '',
        selector: clickInfo.selector || params.selector || '',
        urlBefore,
        ...settled,
      };
    }

    case 'fill_by_uid': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const urlBefore = tab.url || '';
      const navTracker = createNavTracker(tab.id);
      let fillInfo;
      try {
        fillInfo = await sendToContent(tab.id, 'fill_by_uid', {
          uid: params.uid,
          text: params.text !== undefined ? params.text : params.value,
          submit: params.submit !== undefined ? Boolean(params.submit) : true,
        });
      } catch (err) {
        navTracker.cleanup();
        return {
          ok: false,
          selector: '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!fillInfo?.ok) {
        navTracker.cleanup();
        return {
          ok: false,
          selector: '',
          urlBefore,
          urlAfter: urlBefore,
          navigated: false,
          error: fillInfo?.error || '输入失败',
        };
      }
      const settled = await waitAfterInteractiveAction(tab.id, urlBefore, navTracker);
      return {
        ok: true,
        selector: fillInfo.selector || '',
        urlBefore,
        urlAfter: settled.urlAfter,
        navigated: settled.navigated,
      };
    }

    case 'scroll_page': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      return await runServiceWorkerScroll(tab.id, params || {});
    }

    case 'execute_plugin_extract': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const rule = params.extract || params.rule || params;
      return await sendToContent(tab.id, 'execute_plugin_extract', { rule }, 15000);
    }

    case 'extract_detail_article': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const preActions = params.options?.preActions || params.preActions;
      if (Array.isArray(preActions) && preActions.length > 0) {
        await runPreActionsOnTab(tab.id, preActions).catch(() => {});
        await sleep(550);
      }
      const baseRule =
        params.rule ||
        params.extract ||
        (params.contentSelector || params.titleSelector || params.summarySelector ? params : {});
      const wantSummary = Boolean(
        params.options?.wantSummary ?? params.wantSummary ?? baseRule?.summarySelector
      );
      const wantComments = Boolean(
        params.options?.wantComments ?? params.wantComments ?? baseRule?.comments?.enabled
      );
      return await sendToContent(tab.id, 'extract_detail_article', {
        rule: {
          ...(baseRule || {}),
          wantSummary,
          wantComments,
          ...(wantComments
            ? { comments: { enabled: true, ...(baseRule?.comments || {}) } }
            : {}),
        },
      });
    }

    case 'run_pre_actions': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const preActions = params.preActions || params.actions || [];
      await runPreActionsOnTab(tab.id, preActions);
      return { ok: true };
    }

    case 'execute_pagination_step': {
      const tab = await resolveTargetTab({ tabId: params.tabId });
      const pagination = params.pagination || params;
      const prevCount = Number(params.prevCount) || 0;
      return await executePaginationStepOnTab(tab.id, pagination, prevCount);
    }

    case 'clear_highlights': {
      const tab = await resolveTargetTab({ allowMissing: true });
      if (!tab) return { ok: true };
      await sendToContent(tab.id, 'clear_highlights').catch(() => {});
      return { ok: true };
    }

    case 'start_region_capture': {
      const tab = await resolveTargetTab();
      return await sendToContent(tab.id, 'start_region_capture');
    }

    case 'cancel_region_capture': {
      const tab = await resolveTargetTab({ allowMissing: true });
      if (!tab) return { ok: true };
      await sendToContent(tab.id, 'cancel_region_capture').catch(() => {});
      return { ok: true };
    }

    default:
      throw new Error(`不支持的桥接 RPC 方法：${method}`);
  }
}

async function handleRpcRequest(msg) {
  const { id, method, params } = msg;
  if (!bridgeEnabled) {
    sendWs({
      type: 'response',
      id,
      ok: false,
      error: 'Chrome 浏览器桥接已暂停，请在扩展弹窗中恢复连接',
    });
    return;
  }

  try {
    const result = await dispatchRpc(method, params || {});
    sendWs({
      type: 'response',
      id,
      ok: true,
      result,
    });
  } catch (err) {
    sendWs({
      type: 'response',
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// Region selection -> Service Worker OffscreenCanvas crop -> WebSocket push
// ---------------------------------------------------------------------------
async function handleRegionSelectedFromContent(message, sender) {
  const tab = sender?.tab;
  const regionContext = message?.regionContext;
  if (!tab || !regionContext || !regionContext.rect) return;

  await sleep(45);

  try {
    const rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'png',
    });
    const croppedDataUrl = await cropRegionDataUrl(
      rawDataUrl,
      regionContext.rect,
      Number(message.dpr) || 1,
      Number(message.viewportWidth) || 0,
      Number(message.viewportHeight) || 0,
      1100,
      0.82
    );

    const cropW = Math.max(16, Math.round(regionContext.rect.width || 0));
    const cropH = Math.max(16, Math.round(regionContext.rect.height || 0));

    const attachment = {
      id: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `reg_${Date.now()}`,
      dataUrl: croppedDataUrl,
      label: `网页框选 (${cropW}×${cropH})`,
      source: 'region_crop',
      regionContext,
    };

    sendWs({
      type: 'region_captured',
      attachment,
    });
  } catch {
    // Ignore transient capture failure
  }
}

// ---------------------------------------------------------------------------
// Chrome event listeners
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'region_selected') {
    void readyPromise.then(() => handleRegionSelectedFromContent(message, sender));
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'popup_get_status') {
    void readyPromise
      .then(async () => {
        const activeTab = await findCurrentWebTabSafe();
        sendResponse({
          ok: true,
          status: {
            enabled: bridgeEnabled,
            connected: Boolean(bridgeEnabled && ws && ws.readyState === WebSocket.OPEN),
            state: !bridgeEnabled
              ? 'paused'
              : ws && ws.readyState === WebSocket.OPEN
                ? 'connected'
                : wsState,
            wsUrl: WS_URL,
            extensionVersion: EXTENSION_VERSION,
            activeTab,
            lastError,
            connectedAt,
          },
        });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }

  if (message.type === 'popup_set_enabled') {
    void readyPromise
      .then(async () => {
        bridgeEnabled = Boolean(message.enabled);
        await chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: bridgeEnabled });
        if (bridgeEnabled) {
          reconnectDelayMs = 2000;
          connectWebSocket();
        } else {
          disconnectWebSocket(true);
        }
        const activeTab = await findCurrentWebTabSafe();
        sendResponse({
          ok: true,
          status: {
            enabled: bridgeEnabled,
            connected: Boolean(bridgeEnabled && ws && ws.readyState === WebSocket.OPEN),
            state: !bridgeEnabled
              ? 'paused'
              : ws && ws.readyState === WebSocket.OPEN
                ? 'connected'
                : wsState,
            wsUrl: WS_URL,
            extensionVersion: EXTENSION_VERSION,
            activeTab,
            lastError,
            connectedAt,
          },
        });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }

  if (message.type === 'popup_reconnect') {
    void readyPromise
      .then(async () => {
        if (!bridgeEnabled) {
          bridgeEnabled = true;
          await chrome.storage.local.set({ [STORAGE_KEY_ENABLED]: true });
        }
        reconnectDelayMs = 2000;
        disconnectWebSocket(false);
        connectWebSocket();
        const activeTab = await findCurrentWebTabSafe();
        sendResponse({
          ok: true,
          status: {
            enabled: bridgeEnabled,
            connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
            state: ws && ws.readyState === WebSocket.OPEN ? 'connected' : wsState,
            wsUrl: WS_URL,
            extensionVersion: EXTENSION_VERSION,
            activeTab,
            lastError,
            connectedAt,
          },
        });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }

  return false;
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  void readyPromise.then(async () => {
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (tab && isRegularWebUrl(tab.url)) {
        pushTabUpdate(tab);
      }
    } catch {
      // Ignore closed/transient tab
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && !changeInfo.status) return;
  void readyPromise.then(() => {
    if (!tab || !isRegularWebUrl(tab.url)) return;
    if (tab.active || lastActiveWebTab?.tabId === tabId) {
      pushTabUpdate(tab);
    }
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void readyPromise.then(async () => {
    if (lastActiveWebTab?.tabId === tabId) {
      lastActiveWebTab = null;
      const next = await findCurrentWebTabSafe();
      if (next && bridgeEnabled && ws && ws.readyState === WebSocket.OPEN) {
        sendWs({ type: 'tab_update', activeTab: next });
      }
    }
  });
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void readyPromise.then(async () => {
    try {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      const active = tabs[0];
      if (active && isRegularWebUrl(active.url)) {
        pushTabUpdate(active);
      }
    } catch {
      // Ignore
    }
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== KEEPALIVE_ALARM_NAME) return;
  void readyPromise.then(() => {
    if (!bridgeEnabled) {
      updateBadge();
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWs({ type: 'pong', ts: Date.now() });
    } else {
      connectWebSocket();
    }
  });
});

chrome.runtime.onInstalled.addListener(() => {
  void readyPromise.then(() => {
    void ensureKeepaliveAlarm();
    if (bridgeEnabled) {
      connectWebSocket();
    }
  });
});

chrome.runtime.onStartup.addListener(() => {
  void readyPromise.then(() => {
    void ensureKeepaliveAlarm();
    if (bridgeEnabled) {
      connectWebSocket();
    }
  });
});

// ---------------------------------------------------------------------------
// Service Worker bootstrap
// ---------------------------------------------------------------------------
async function initExtension() {
  try {
    const stored = await chrome.storage.local.get({ [STORAGE_KEY_ENABLED]: true });
    bridgeEnabled = stored[STORAGE_KEY_ENABLED] !== false;
  } catch {
    bridgeEnabled = true;
  }

  await ensureKeepaliveAlarm();
  await findCurrentWebTabSafe();
  updateBadge();

  if (bridgeEnabled) {
    connectWebSocket();
  } else {
    wsState = 'paused';
    updateBadge();
  }
}

const readyPromise = initExtension();
