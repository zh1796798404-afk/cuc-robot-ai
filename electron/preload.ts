import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type HarvesterAPI } from '@shared/ipc';
import type {
  AgentChatMessage,
  AppSettings,
  BrowserBounds,
  BrowserState,
  BrowserTabsState,
  ChatImageAttachment,
  ChatSessionsState,
  ColumnDef,
  EnrichDetailRequest,
  ExportDataRequest,
  HarvestRunState,
  PickedElementInfo,
  RefineProgressEvent,
  ScheduleTask,
  SendChatMessageRequest,
  StartHarvestRequest,
  WebHarvesterPlugin,
  WorkspaceSyncPayload,
} from '@shared/types';

const api: HarvesterAPI = {
  // Settings & AI
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
  saveSettings: (patch: Partial<AppSettings>) =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SAVE, patch),
  testAiConnection: (settings: AppSettings) =>
    ipcRenderer.invoke(IPC_CHANNELS.AI_TEST_CONNECTION, settings),
  openExternalUrl: (url: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.OS_OPEN_EXTERNAL, url),
  refineRows: (params: {
    runId?: string;
    instruction: string;
    columns: ColumnDef[];
    rows: Record<string, string>[];
  }) => ipcRenderer.invoke(IPC_CHANNELS.AI_REFINE_ROWS, params),
  onRefineProgress: (cb: (progress: RefineProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: RefineProgressEvent) =>
      cb(progress);
    ipcRenderer.on(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AI_REFINE_PROGRESS_EVENT, listener);
    };
  },
  restoreHistoryOriginal: (runId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.HISTORY_RESTORE_ORIGINAL, runId),

  // Browser
  setBrowserBounds: (bounds: BrowserBounds) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SET_BOUNDS, bounds),
  setBrowserVisible: (visible: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SET_VISIBLE, visible),
  navigateBrowser: (url: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_NAVIGATE, url),
  browserBack: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_BACK),
  browserForward: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FORWARD),
  browserReload: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_RELOAD),
  setBrowserZoom: (factor: number) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SET_ZOOM, factor),
  clearBrowserSession: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CLEAR_SESSION),
  setElementPicker: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SET_PICKER, enabled),
  clearHighlights: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CLEAR_HIGHLIGHTS),
  startRegionCapture: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_START_REGION_CAPTURE),
  cancelRegionCapture: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CANCEL_REGION_CAPTURE),
  captureViewportScreenshot: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CAPTURE_VIEWPORT),
  listBrowserTabs: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_LIST),
  createBrowserTab: (url?: string) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_CREATE, url),
  switchBrowserTab: (tabId: string) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_SWITCH, tabId),
  closeBrowserTab: (tabId: string) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_CLOSE, tabId),
  resumeBrowserTabHuman: (tabId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_RESUME_HUMAN, tabId),
  stopBrowserTab: (tabId: string) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_TABS_STOP, tabId),
  onBrowserTabs: (cb: (state: BrowserTabsState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: BrowserTabsState) => cb(state);
    ipcRenderer.on(IPC_CHANNELS.BROWSER_TABS_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_TABS_EVENT, listener);
    };
  },
  onBrowserState: (cb: (state: BrowserState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: BrowserState) => cb(state);
    ipcRenderer.on(IPC_CHANNELS.BROWSER_STATE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_STATE_EVENT, listener);
    };
  },
  onElementPicked: (cb: (info: PickedElementInfo) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, info: PickedElementInfo) => cb(info);
    ipcRenderer.on(IPC_CHANNELS.BROWSER_ELEMENT_PICKED, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_ELEMENT_PICKED, listener);
    };
  },
  onRegionCaptured: (cb: (attachment: ChatImageAttachment) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      attachment: ChatImageAttachment
    ) => cb(attachment);
    ipcRenderer.on(IPC_CHANNELS.BROWSER_REGION_CAPTURED, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_REGION_CAPTURED, listener);
    };
  },

  // Conversational Agent
  sendChatMessage: (req: SendChatMessageRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAT_SEND, req),
  getChatMessages: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_GET_MESSAGES),
  clearChatMessages: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_CLEAR),
  listChatSessions: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_LIST_SESSIONS),
  createChatSession: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_CREATE_SESSION),
  switchChatSession: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAT_SWITCH_SESSION, sessionId),
  renameChatSession: (sessionId: string, title: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAT_RENAME_SESSION, sessionId, title),
  deleteChatSession: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAT_DELETE_SESSION, sessionId),
  onChatMessages: (cb: (messages: AgentChatMessage[]) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      messages: AgentChatMessage[]
    ) => cb(messages);
    ipcRenderer.on(IPC_CHANNELS.CHAT_MESSAGES_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.CHAT_MESSAGES_EVENT, listener);
    };
  },
  onChatSessions: (cb: (state: ChatSessionsState) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: ChatSessionsState
    ) => cb(state);
    ipcRenderer.on(IPC_CHANNELS.CHAT_SESSIONS_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.CHAT_SESSIONS_EVENT, listener);
    };
  },
  onWorkspaceSync: (cb: (payload: WorkspaceSyncPayload) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: WorkspaceSyncPayload
    ) => cb(payload);
    ipcRenderer.on(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.WORKSPACE_SYNC_EVENT, listener);
    };
  },

  // Harvest
  startHarvest: (req: StartHarvestRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.HARVEST_START, req),
  getHarvestState: () => ipcRenderer.invoke(IPC_CHANNELS.HARVEST_GET_STATE),
  pauseForHuman: (reason?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.HARVEST_PAUSE_HUMAN, reason),
  resumeFromHuman: () => ipcRenderer.invoke(IPC_CHANNELS.HARVEST_RESUME_HUMAN),
  stopHarvest: () => ipcRenderer.invoke(IPC_CHANNELS.HARVEST_STOP),
  healPluginAndRetry: (pluginId: string, url: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.HARVEST_HEAL_PLUGIN, pluginId, url),
  enrichDetailContent: (req: EnrichDetailRequest) =>
    ipcRenderer.invoke(IPC_CHANNELS.HARVEST_ENRICH_DETAIL, req),
  onHarvestUpdate: (cb: (state: HarvestRunState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: HarvestRunState) => cb(state);
    ipcRenderer.on(IPC_CHANNELS.HARVEST_UPDATE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.HARVEST_UPDATE_EVENT, listener);
    };
  },

  // Plugins
  listPlugins: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_LIST),
  savePlugin: (plugin: WebHarvesterPlugin) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SAVE, plugin),
  deletePlugin: (pluginId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_DELETE, pluginId),
  exportPluginFile: (plugin: WebHarvesterPlugin) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_EXPORT_FILE, plugin),
  importPluginFile: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_IMPORT_FILE),
  importPluginJson: (jsonText: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_IMPORT_JSON, jsonText),

  // History & Export
  listHistory: () => ipcRenderer.invoke(IPC_CHANNELS.HISTORY_LIST),
  deleteHistory: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.HISTORY_DELETE, runId),
  exportData: (req: ExportDataRequest) => ipcRenderer.invoke(IPC_CHANNELS.EXPORT_DATA, req),

  // Scheduled & parallel multi-tab tasks
  listSchedules: () => ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_LIST),
  saveSchedule: (task: ScheduleTask) => ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_SAVE, task),
  deleteSchedule: (taskId: string) => ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_DELETE, taskId),
  toggleSchedule: (taskId: string, enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_TOGGLE, taskId, enabled),
  runScheduleNow: (taskId: string) => ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_RUN_NOW, taskId),
  stopScheduleRun: (taskId: string) => ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_STOP, taskId),
  toggleScheduleWorkerWindow: (taskId: string, targetId: string, visible?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_TOGGLE_WORKER_WINDOW, taskId, targetId, visible),
  resumeScheduleWorker: (taskId: string, targetId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.SCHEDULES_RESUME_WORKER, taskId, targetId),
  onSchedulesUpdate: (cb: (tasks: ScheduleTask[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, tasks: ScheduleTask[]) => cb(tasks);
    ipcRenderer.on(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SCHEDULES_UPDATE_EVENT, listener);
    };
  },
};

contextBridge.exposeInMainWorld('harvesterAPI', api);
