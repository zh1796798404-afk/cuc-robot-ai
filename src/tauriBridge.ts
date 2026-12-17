import { invoke } from '@tauri-apps/api/core';
import { IPC_CHANNELS, type HarvesterAPI } from '@shared/ipc';

interface EngineBootstrap {
  enginePort: number;
  authToken: string;
  platform: string;
  nativeEngine: string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __CUC_NATIVE_ENGINE__?: string;
    __CUC_ENGINE_BOOTSTRAP__?: EngineBootstrap;
  }
}

async function waitForEngineHealth(port: number, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      if (resp.ok) return;
    } catch {
      // Sidecar still booting
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

export async function initTauriBridgeIfNeeded(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (window.harvesterAPI) return;
  if (!window.__TAURI_INTERNALS__) return;

  const bootstrap = await invoke<EngineBootstrap>('get_engine_bootstrap');
  window.__CUC_NATIVE_ENGINE__ = bootstrap.nativeEngine;
  window.__CUC_ENGINE_BOOTSTRAP__ = bootstrap;

  await waitForEngineHealth(bootstrap.enginePort);

  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const addListener = (channel: string, cb: (payload: unknown) => void): (() => void) => {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  };

  const dispatchEvent = (channel: string, payload: unknown) => {
    const set = listeners.get(channel);
    if (!set || set.size === 0) return;
    for (const cb of set) {
      try {
        cb(payload);
      } catch {
        // Isolate listener errors
      }
    }
  };

  const callRpc = async <T = unknown>(method: string, ...args: unknown[]): Promise<T> => {
    const resp = await fetch(`http://127.0.0.1:${bootstrap.enginePort}/api/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cuc-Token': bootstrap.authToken,
      },
      body: JSON.stringify({ args }),
    });
    const rawText = await resp.text();
    let data: { ok?: boolean; result?: T; error?: string };
    try {
      data = JSON.parse(rawText) as { ok?: boolean; result?: T; error?: string };
    } catch {
      throw new Error(`Engine RPC HTTP ${resp.status}: ${method}`);
    }
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `Engine RPC failed (${resp.status}): ${method}`);
    }
    return data.result as T;
  };

  // Re-sync live snapshots after SSE reconnect so UI can never stay stuck spinning across sleep/wake
  const resyncSnapshots = async () => {
    try {
      const [messages, chatSessions, harvest, browser, browserTabs, schedules] = await Promise.all([
        callRpc('getChatMessages').catch(() => null),
        callRpc('listChatSessions').catch(() => null),
        callRpc('getHarvestState').catch(() => null),
        callRpc('getBrowserState').catch(() => null),
        callRpc('listBrowserTabs').catch(() => null),
        callRpc('listSchedules').catch(() => null),
      ]);
      if (messages) dispatchEvent(IPC_CHANNELS.CHAT_MESSAGES_EVENT, messages);
      if (chatSessions) dispatchEvent(IPC_CHANNELS.CHAT_SESSIONS_EVENT, chatSessions);
      if (harvest) dispatchEvent(IPC_CHANNELS.HARVEST_UPDATE_EVENT, harvest);
      if (browser) dispatchEvent(IPC_CHANNELS.BROWSER_STATE_EVENT, browser);
      if (browserTabs) dispatchEvent(IPC_CHANNELS.BROWSER_TABS_EVENT, browserTabs);
      if (schedules) dispatchEvent(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, schedules);
    } catch {
      // Ignore silent resync error
    }
  };

  // Streaming HTTP SSE client (plain HTTP fetch over loopback — zero WebSocket upgrade quirks across WKWebView & WebView2)
  let sseAborted = false;
  let hasConnectedOnce = false;

  const startSseLoop = async () => {
    let retryDelayMs = 400;
    const sseUrl = `http://127.0.0.1:${bootstrap.enginePort}/events?token=${encodeURIComponent(bootstrap.authToken)}`;

    while (!sseAborted) {
      try {
        const resp = await fetch(sseUrl, {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'text/event-stream' },
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE HTTP ${resp.status}`);
        }

        const isReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        retryDelayMs = 400;
        if (isReconnect) {
          void resyncSnapshots();
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!sseAborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');

          // Process complete SSE frames separated by blank line (\n\n or normalized \r\n\r\n)
          let sepIdx: number;
          while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
            const rawFrame = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            const lines = rawFrame.split(/\r?\n/);
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length === 0) continue;
            try {
              const msg = JSON.parse(dataLines.join('\n')) as {
                channel?: string;
                payload?: unknown;
              };
              if (msg.channel) {
                dispatchEvent(msg.channel, msg.payload);
              }
            } catch {
              // Ignore malformed SSE payload
            }
          }
        }
      } catch {
        // Reconnect cleanly with capped backoff
      }

      if (!sseAborted) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
        retryDelayMs = Math.min(2000, Math.round(retryDelayMs * 1.5));
      }
    }
  };

  void startSseLoop();

  window.addEventListener('beforeunload', () => {
    sseAborted = true;
  });

  const api: HarvesterAPI = {
    // Settings & AI
    getSettings: () => callRpc('getSettings'),
    saveSettings: (patch) => callRpc('saveSettings', patch),
    testAiConnection: (settings) => callRpc('testAiConnection', settings),
    openExternalUrl: (url) => callRpc('openExternalUrl', url),
    refineRows: (params) => callRpc('refineRows', params),
    onRefineProgress: (cb) =>
      addListener(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, cb as (p: unknown) => void),
    restoreHistoryOriginal: (runId) => callRpc('restoreHistoryOriginal', runId),

    // Browser
    setBrowserBounds: (bounds) => callRpc('setBrowserBounds', bounds),
    setBrowserVisible: (visible) => callRpc('setBrowserVisible', visible),
    navigateBrowser: (url) => callRpc('navigateBrowser', url),
    browserBack: () => callRpc('browserBack'),
    browserForward: () => callRpc('browserForward'),
    browserReload: () => callRpc('browserReload'),
    setBrowserZoom: (factor) => callRpc('setBrowserZoom', factor),
    clearBrowserSession: () => callRpc('clearBrowserSession'),
    setElementPicker: (enabled) => callRpc('setElementPicker', enabled),
    clearHighlights: () => callRpc('clearHighlights'),
    startRegionCapture: () => callRpc('startRegionCapture'),
    cancelRegionCapture: () => callRpc('cancelRegionCapture'),
    captureViewportScreenshot: () => callRpc('captureViewportScreenshot'),
    listBrowserTabs: () => callRpc('listBrowserTabs'),
    createBrowserTab: (url) => callRpc('createBrowserTab', url),
    switchBrowserTab: (tabId) => callRpc('switchBrowserTab', tabId),
    closeBrowserTab: (tabId) => callRpc('closeBrowserTab', tabId),
    resumeBrowserTabHuman: (tabId) => callRpc('resumeBrowserTabHuman', tabId),
    stopBrowserTab: (tabId) => callRpc('stopBrowserTab', tabId),
    onBrowserTabs: (cb) => addListener(IPC_CHANNELS.BROWSER_TABS_EVENT, cb as (p: unknown) => void),
    onBrowserState: (cb) => addListener(IPC_CHANNELS.BROWSER_STATE_EVENT, cb as (p: unknown) => void),
    onElementPicked: (cb) =>
      addListener(IPC_CHANNELS.BROWSER_ELEMENT_PICKED, cb as (p: unknown) => void),
    onRegionCaptured: (cb) =>
      addListener(IPC_CHANNELS.BROWSER_REGION_CAPTURED, cb as (p: unknown) => void),

    // Conversational Agent
    sendChatMessage: (req) => callRpc('sendChatMessage', req),
    getChatMessages: () => callRpc('getChatMessages'),
    clearChatMessages: () => callRpc('clearChatMessages'),
    listChatSessions: () => callRpc('listChatSessions'),
    createChatSession: () => callRpc('createChatSession'),
    switchChatSession: (sessionId) => callRpc('switchChatSession', sessionId),
    renameChatSession: (sessionId, title) => callRpc('renameChatSession', sessionId, title),
    deleteChatSession: (sessionId) => callRpc('deleteChatSession', sessionId),
    onChatMessages: (cb) =>
      addListener(IPC_CHANNELS.CHAT_MESSAGES_EVENT, cb as (p: unknown) => void),
    onChatSessions: (cb) =>
      addListener(IPC_CHANNELS.CHAT_SESSIONS_EVENT, cb as (p: unknown) => void),
    onWorkspaceSync: (cb) =>
      addListener(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, cb as (p: unknown) => void),

    // Harvest
    startHarvest: (req) => callRpc('startHarvest', req),
    getHarvestState: () => callRpc('getHarvestState'),
    pauseForHuman: (reason) => callRpc('pauseForHuman', reason),
    resumeFromHuman: () => callRpc('resumeFromHuman'),
    stopHarvest: () => callRpc('stopHarvest'),
    healPluginAndRetry: (pluginId, url) => callRpc('healPluginAndRetry', pluginId, url),
    enrichDetailContent: (req) => callRpc('enrichDetailContent', req),
    onHarvestUpdate: (cb) =>
      addListener(IPC_CHANNELS.HARVEST_UPDATE_EVENT, cb as (p: unknown) => void),

    // Plugins
    listPlugins: () => callRpc('listPlugins'),
    savePlugin: (plugin) => callRpc('savePlugin', plugin),
    deletePlugin: (pluginId) => callRpc('deletePlugin', pluginId),
    exportPluginFile: (plugin) => callRpc('exportPluginFile', plugin),
    importPluginFile: () => callRpc('importPluginFile'),
    importPluginJson: (jsonText) => callRpc('importPluginJson', jsonText),

    // History & Export
    listHistory: () => callRpc('listHistory'),
    deleteHistory: (runId) => callRpc('deleteHistory', runId),
    exportData: (req) => callRpc('exportData', req),

    // Scheduled & Parallel Multi-Tab Tasks
    listSchedules: () => callRpc('listSchedules'),
    saveSchedule: (task) => callRpc('saveSchedule', task),
    deleteSchedule: (taskId) => callRpc('deleteSchedule', taskId),
    toggleSchedule: (taskId, enabled) => callRpc('toggleSchedule', taskId, enabled),
    runScheduleNow: (taskId) => callRpc('runScheduleNow', taskId),
    stopScheduleRun: (taskId) => callRpc('stopScheduleRun', taskId),
    toggleScheduleWorkerWindow: (taskId, targetId, visible) =>
      callRpc('toggleScheduleWorkerWindow', taskId, targetId, visible),
    resumeScheduleWorker: (taskId, targetId) => callRpc('resumeScheduleWorker', taskId, targetId),
    onSchedulesUpdate: (cb) =>
      addListener(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, cb as (p: unknown) => void),
  };

  window.harvesterAPI = api;
}
