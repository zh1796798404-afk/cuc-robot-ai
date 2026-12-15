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

  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const connectWs = () => {
    try {
      ws = new WebSocket(
        `ws://127.0.0.1:${bootstrap.enginePort}/events?token=${encodeURIComponent(bootstrap.authToken)}`
      );
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { channel?: string; payload?: unknown };
          if (!msg.channel) return;
          const set = listeners.get(msg.channel);
          if (!set) return;
          for (const cb of set) {
            try {
              cb(msg.payload);
            } catch {
              // Isolate listener errors
            }
          }
        } catch {
          // Ignore malformed event
        }
      };
      ws.onclose = () => {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connectWs, 600);
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          // Ignore
        }
      };
    } catch {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectWs, 800);
    }
  };
  connectWs();

  const callRpc = async <T = unknown>(method: string, ...args: unknown[]): Promise<T> => {
    const resp = await fetch(`http://127.0.0.1:${bootstrap.enginePort}/api/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cuc-Token': bootstrap.authToken,
      },
      body: JSON.stringify({ args }),
    });
    const data = (await resp.json()) as { ok: boolean; result?: T; error?: string };
    if (!data.ok) {
      throw new Error(data.error || `Engine RPC failed: ${method}`);
    }
    return data.result as T;
  };

  const api: HarvesterAPI = {
    // Settings & AI
    getSettings: () => callRpc('getSettings'),
    saveSettings: (patch) => callRpc('saveSettings', patch),
    testAiConnection: (settings) => callRpc('testAiConnection', settings),
    refineRows: (params) => callRpc('refineRows', params),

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
    getBrowserEngineStatus: () => callRpc('getBrowserEngineStatus'),
    setBrowserEngineMode: (mode) => callRpc('setBrowserEngineMode', mode),
    openChromeExtensionDir: () => callRpc('openChromeExtensionDir'),
    activateChromeApp: () => callRpc('activateChromeApp'),
    resolveEngineSwitchPrompt: (requestId, approved, rememberDomain) =>
      callRpc('resolveEngineSwitchPrompt', requestId, approved, rememberDomain),
    onBrowserState: (cb) => addListener(IPC_CHANNELS.BROWSER_STATE_EVENT, cb as (p: unknown) => void),
    onBrowserEngineStatus: (cb) =>
      addListener(IPC_CHANNELS.BROWSER_ENGINE_STATUS_EVENT, cb as (p: unknown) => void),
    onBrowserSwitchPrompt: (cb) =>
      addListener(IPC_CHANNELS.BROWSER_SWITCH_PROMPT_EVENT, cb as (p: unknown) => void),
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
