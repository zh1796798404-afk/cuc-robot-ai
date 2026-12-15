import type {
  AgentChatMessage,
  AppSettings,
  BrowserBounds,
  BrowserEngineMode,
  BrowserState,
  ChatImageAttachment,
  ChatSessionsState,
  ChromeBridgeStatus,
  ColumnDef,
  EngineSwitchPrompt,
  EnrichDetailRequest,
  ExportDataRequest,
  HarvestHistoryItem,
  HarvestRunState,
  PickedElementInfo,
  ScheduleTask,
  SendChatMessageRequest,
  StartHarvestRequest,
  WebHarvesterPlugin,
} from './types';

export const IPC_CHANNELS = {
  // Settings & AI
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',
  AI_TEST_CONNECTION: 'ai:testConnection',
  AI_REFINE_ROWS: 'ai:refineRows',

  // Browser control
  BROWSER_SET_BOUNDS: 'browser:setBounds',
  BROWSER_SET_VISIBLE: 'browser:setVisible',
  BROWSER_NAVIGATE: 'browser:navigate',
  BROWSER_BACK: 'browser:back',
  BROWSER_FORWARD: 'browser:forward',
  BROWSER_RELOAD: 'browser:reload',
  BROWSER_SET_ZOOM: 'browser:setZoom',
  BROWSER_CLEAR_SESSION: 'browser:clearSession',
  BROWSER_SET_PICKER: 'browser:setPicker',
  BROWSER_CLEAR_HIGHLIGHTS: 'browser:clearHighlights',
  BROWSER_START_REGION_CAPTURE: 'browser:startRegionCapture',
  BROWSER_CANCEL_REGION_CAPTURE: 'browser:cancelRegionCapture',
  BROWSER_CAPTURE_VIEWPORT: 'browser:captureViewport',
  BROWSER_GET_ENGINE_STATUS: 'browser:getEngineStatus',
  BROWSER_SET_ENGINE_MODE: 'browser:setEngineMode',
  BROWSER_OPEN_EXTENSION_DIR: 'browser:openExtensionDir',
  BROWSER_ACTIVATE_CHROME: 'browser:activateChrome',
  BROWSER_RESOLVE_SWITCH_PROMPT: 'browser:resolveSwitchPrompt',
  BROWSER_STATE_EVENT: 'browser:stateEvent',
  BROWSER_ENGINE_STATUS_EVENT: 'browser:engineStatusEvent',
  BROWSER_SWITCH_PROMPT_EVENT: 'browser:switchPromptEvent',
  BROWSER_ELEMENT_PICKED: 'browser:elementPicked',
  BROWSER_REGION_CAPTURED: 'browser:regionCaptured',

  // Conversational multimodal Agent
  CHAT_SEND: 'chat:send',
  CHAT_GET_MESSAGES: 'chat:getMessages',
  CHAT_CLEAR: 'chat:clear',
  CHAT_LIST_SESSIONS: 'chat:listSessions',
  CHAT_CREATE_SESSION: 'chat:createSession',
  CHAT_SWITCH_SESSION: 'chat:switchSession',
  CHAT_RENAME_SESSION: 'chat:renameSession',
  CHAT_DELETE_SESSION: 'chat:deleteSession',
  CHAT_MESSAGES_EVENT: 'chat:messagesEvent',
  CHAT_SESSIONS_EVENT: 'chat:sessionsEvent',

  // Harvest orchestration
  HARVEST_START: 'harvest:start',
  HARVEST_GET_STATE: 'harvest:getState',
  HARVEST_PAUSE_HUMAN: 'harvest:pauseHuman',
  HARVEST_RESUME_HUMAN: 'harvest:resumeHuman',
  HARVEST_STOP: 'harvest:stop',
  HARVEST_HEAL_PLUGIN: 'harvest:healPlugin',
  HARVEST_ENRICH_DETAIL: 'harvest:enrichDetail',
  HARVEST_UPDATE_EVENT: 'harvest:updateEvent',

  // Plugin ecosystem
  PLUGINS_LIST: 'plugins:list',
  PLUGINS_SAVE: 'plugins:save',
  PLUGINS_DELETE: 'plugins:delete',
  PLUGINS_EXPORT_FILE: 'plugins:exportFile',
  PLUGINS_IMPORT_FILE: 'plugins:importFile',
  PLUGINS_IMPORT_JSON: 'plugins:importJson',

  // History & data export
  HISTORY_LIST: 'history:list',
  HISTORY_DELETE: 'history:delete',
  EXPORT_DATA: 'export:data',

  // Scheduled & parallel multi-tab tasks
  SCHEDULES_LIST: 'schedules:list',
  SCHEDULES_SAVE: 'schedules:save',
  SCHEDULES_DELETE: 'schedules:delete',
  SCHEDULES_TOGGLE: 'schedules:toggle',
  SCHEDULES_RUN_NOW: 'schedules:runNow',
  SCHEDULES_STOP: 'schedules:stop',
  SCHEDULES_TOGGLE_WORKER_WINDOW: 'schedules:toggleWorkerWindow',
  SCHEDULES_RESUME_WORKER: 'schedules:resumeWorker',
  SCHEDULES_UPDATE_EVENT: 'schedules:updateEvent',
} as const;

export interface HarvesterAPI {
  // Settings & AI
  getSettings: () => Promise<AppSettings>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  testAiConnection: (
    settings: AppSettings
  ) => Promise<{ ok: boolean; message: string; latencyMs: number }>;
  refineRows: (params: {
    instruction: string;
    columns: ColumnDef[];
    rows: Record<string, string>[];
  }) => Promise<{
    ok: boolean;
    columns?: ColumnDef[];
    rows?: Record<string, string>[];
    note?: string;
    error?: string;
  }>;

  // Browser
  setBrowserBounds: (bounds: BrowserBounds) => Promise<void>;
  setBrowserVisible: (visible: boolean) => Promise<void>;
  navigateBrowser: (url: string) => Promise<void>;
  browserBack: () => Promise<void>;
  browserForward: () => Promise<void>;
  browserReload: () => Promise<void>;
  setBrowserZoom: (factor: number) => Promise<number>;
  clearBrowserSession: () => Promise<{ ok: boolean }>;
  setElementPicker: (enabled: boolean) => Promise<void>;
  clearHighlights: () => Promise<void>;
  startRegionCapture: () => Promise<void>;
  cancelRegionCapture: () => Promise<void>;
  captureViewportScreenshot: () => Promise<ChatImageAttachment | null>;
  getBrowserEngineStatus: () => Promise<ChromeBridgeStatus>;
  setBrowserEngineMode: (mode: BrowserEngineMode) => Promise<ChromeBridgeStatus>;
  openChromeExtensionDir: () => Promise<{ ok: boolean; path: string }>;
  activateChromeApp: () => Promise<{ ok: boolean }>;
  resolveEngineSwitchPrompt: (
    requestId: string,
    approved: boolean,
    rememberDomain?: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onBrowserState: (cb: (state: BrowserState) => void) => () => void;
  onBrowserEngineStatus: (cb: (status: ChromeBridgeStatus) => void) => () => void;
  onBrowserSwitchPrompt: (cb: (prompt: EngineSwitchPrompt | null) => void) => () => void;
  onElementPicked: (cb: (info: PickedElementInfo) => void) => () => void;
  onRegionCaptured: (cb: (attachment: ChatImageAttachment) => void) => () => void;

  // Conversational Agent
  sendChatMessage: (req: SendChatMessageRequest) => Promise<AgentChatMessage[]>;
  getChatMessages: () => Promise<AgentChatMessage[]>;
  clearChatMessages: () => Promise<AgentChatMessage[]>;
  listChatSessions: () => Promise<ChatSessionsState>;
  createChatSession: () => Promise<ChatSessionsState>;
  switchChatSession: (sessionId: string) => Promise<ChatSessionsState>;
  renameChatSession: (sessionId: string, title: string) => Promise<ChatSessionsState>;
  deleteChatSession: (sessionId: string) => Promise<ChatSessionsState>;
  onChatMessages: (cb: (messages: AgentChatMessage[]) => void) => () => void;
  onChatSessions: (cb: (state: ChatSessionsState) => void) => () => void;

  // Harvest
  startHarvest: (req: StartHarvestRequest) => Promise<HarvestRunState>;
  getHarvestState: () => Promise<HarvestRunState | null>;
  pauseForHuman: (reason?: string) => Promise<void>;
  resumeFromHuman: () => Promise<void>;
  stopHarvest: () => Promise<void>;
  healPluginAndRetry: (pluginId: string, url: string) => Promise<HarvestRunState>;
  enrichDetailContent: (req: EnrichDetailRequest) => Promise<HarvestRunState>;
  onHarvestUpdate: (cb: (state: HarvestRunState) => void) => () => void;

  // Plugins
  listPlugins: () => Promise<WebHarvesterPlugin[]>;
  savePlugin: (plugin: WebHarvesterPlugin) => Promise<WebHarvesterPlugin[]>;
  deletePlugin: (pluginId: string) => Promise<WebHarvesterPlugin[]>;
  exportPluginFile: (
    plugin: WebHarvesterPlugin
  ) => Promise<{ ok: boolean; filePath?: string; cancelled?: boolean; error?: string }>;
  importPluginFile: () => Promise<{
    ok: boolean;
    plugin?: WebHarvesterPlugin;
    plugins?: WebHarvesterPlugin[];
    cancelled?: boolean;
    error?: string;
  }>;
  importPluginJson: (jsonText: string) => Promise<{
    ok: boolean;
    plugin?: WebHarvesterPlugin;
    plugins?: WebHarvesterPlugin[];
    error?: string;
  }>;

  // History & Export
  listHistory: () => Promise<HarvestHistoryItem[]>;
  deleteHistory: (runId: string) => Promise<HarvestHistoryItem[]>;
  exportData: (
    req: ExportDataRequest
  ) => Promise<{ ok: boolean; filePath?: string; cancelled?: boolean; error?: string }>;

  // Scheduled & parallel multi-tab tasks
  listSchedules: () => Promise<ScheduleTask[]>;
  saveSchedule: (task: ScheduleTask) => Promise<ScheduleTask[]>;
  deleteSchedule: (taskId: string) => Promise<ScheduleTask[]>;
  toggleSchedule: (taskId: string, enabled: boolean) => Promise<ScheduleTask[]>;
  runScheduleNow: (taskId: string) => Promise<ScheduleTask[]>;
  stopScheduleRun: (taskId: string) => Promise<ScheduleTask[]>;
  toggleScheduleWorkerWindow: (
    taskId: string,
    targetId: string,
    visible?: boolean
  ) => Promise<ScheduleTask[]>;
  resumeScheduleWorker: (taskId: string, targetId: string) => Promise<ScheduleTask[]>;
  onSchedulesUpdate: (cb: (tasks: ScheduleTask[]) => void) => () => void;
}
