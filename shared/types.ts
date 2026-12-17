export interface PluginFieldRule {
  key: string;
  label: string;
  selector: string; // CSS selector relative to itemSelector, ":self", "+ <subSelector>", or trailing ":last"
  attr?: 'text' | 'href' | 'src' | 'title' | 'alt' | 'class' | (string & {});
  transform?: 'trim' | 'number' | 'absolute_url' | 'collapse_whitespace';
  regex?: string; // Optional regex filter to pick the matching candidate when selector matches multiple nodes
}

export interface PluginPreAction {
  type: 'wait_selector' | 'scroll' | 'click' | 'click_text' | 'type' | 'wait_ms';
  selector?: string;
  text?: string;
  submit?: boolean;
  count?: number;
  ms?: number;
  optional?: boolean;
}

export interface PluginRowFilter {
  field: string; // field key, or "*" to match across all fields
  operator: 'includes' | 'not_includes' | 'regex' | 'is_today' | 'not_empty';
  value?: string;
}

export interface PluginCommentExtractRule {
  enabled: boolean;
  containerSelector?: string;
  itemSelector?: string;
  authorSelector?: string;
  contentSelector?: string;
  timeSelector?: string;
  likesSelector?: string;
  scrollContainerSelector?: string;
  scrollTimes?: number;
  expandRepliesSelector?: string;
  expandRepliesText?: string;
  maxComments?: number;
}

export interface PluginExtractRule {
  pageType: 'list' | 'article';
  // List extraction
  itemSelector?: string;
  fields?: PluginFieldRule[];
  rowFilters?: PluginRowFilter[];
  maxItems?: number;
  // Article extraction
  titleSelector?: string;
  authorSelector?: string;
  dateSelector?: string;
  summarySelector?: string;
  contentSelector?: string;
  removeSelectors?: string[];
  comments?: PluginCommentExtractRule;
}

export interface PluginPaginationRule {
  type: 'none' | 'click' | 'scroll';
  nextSelector?: string;
  maxPages: number;
  delayMsMin: number;
  delayMsMax: number;
}

export interface PluginDetailRule {
  enabled: boolean;
  linkFieldKey: string;
  maxItems: number;
  delayMsMin: number;
  delayMsMax: number;
  preActions?: PluginPreAction[];
  wantSummary?: boolean;
  wantComments?: boolean;
  extract: {
    titleSelector?: string;
    authorSelector?: string;
    dateSelector?: string;
    summarySelector?: string;
    contentSelector?: string;
    removeSelectors?: string[];
    extraFields?: PluginFieldRule[];
    comments?: PluginCommentExtractRule;
  };
}

export type PluginExecutionTier = 'auto' | 'http_fast' | 'browser_real';

export interface PluginExecutionProfile {
  tier: PluginExecutionTier;
  detailTier?: PluginExecutionTier;
  resolvedListUrl?: string;
  autoEscalateToBrowser: boolean;
  benchmarkedAt?: string;
  benchmarkNote?: string;
}

export interface WebHarvesterPlugin {
  schemaVersion: '1.0';
  kind: 'webharvester-plugin';
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  tags: string[];
  defaultUrl: string;
  urlPatterns: string[];
  requiresLogin?: boolean;
  preActions?: PluginPreAction[];
  extract: PluginExtractRule;
  pagination: PluginPaginationRule;
  detail?: PluginDetailRule;
  execution?: PluginExecutionProfile;
  policy: {
    zeroTokenMode: boolean;
    allowAiSelfHeal: boolean;
  };
  createdAt: string;
  updatedAt: string;
  builtin?: boolean;
}

export type ApiProtocol = 'openai' | 'anthropic';

export interface AppSettings {
  apiProtocol: ApiProtocol;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  contextWindowTokens: number;
  onboardingCompleted: boolean;
  useVision: boolean;
  defaultMaxPages: number;
  delayMsMin: number;
  delayMsMax: number;
  respectRobotsAdvisory: boolean;
  authorName: string;
}

export type HarvestStatus =
  | 'idle'
  | 'running'
  | 'paused_human'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface HarvestStepLog {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
}

export interface ArticleResult {
  title: string;
  url: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  markdown: string;
}

export interface ColumnDef {
  key: string;
  label: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  aiCalls: number;
}

export interface HarvestRunState {
  runId: string;
  url: string;
  prompt: string;
  mode: 'ai' | 'plugin';
  activeTier?: 'http_fast' | 'browser_real';
  pluginId?: string;
  pluginName?: string;
  status: HarvestStatus;
  humanReason?: string;
  pageType?: 'list' | 'article';
  currentPage: number;
  maxPages: number;
  detailProgress?: {
    current: number;
    total: number;
  };
  steps: HarvestStepLog[];
  columns: ColumnDef[];
  rows: Record<string, string>[];
  refinedNote?: string;
  originalSnapshot?: {
    columns: ColumnDef[];
    rows: Record<string, string>[];
  };
  article?: ArticleResult;
  draftPlugin?: WebHarvesterPlugin;
  tokenUsage: TokenUsage;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface HarvestHistoryItem {
  runId: string;
  url: string;
  prompt: string;
  mode: 'ai' | 'plugin';
  pluginName?: string;
  pageType?: 'list' | 'article';
  rowCount: number;
  title: string;
  tokenUsage: TokenUsage;
  startedAt: string;
  finishedAt?: string;
  columns: ColumnDef[];
  rows: Record<string, string>[];
  refinedNote?: string;
  originalSnapshot?: {
    columns: ColumnDef[];
    rows: Record<string, string>[];
  };
  article?: ArticleResult;
  draftPlugin?: WebHarvesterPlugin;
}

export interface RefineProgressEvent {
  runId?: string;
  phase: 'meta' | 'body' | 'done' | 'error';
  current: number;
  total: number;
  message: string;
}

export interface StartHarvestRequest {
  url: string;
  prompt?: string;
  maxPages?: number;
  fetchDetail?: boolean;
  detailMaxItems?: number;
  pluginId?: string; // If specified, run in 0-token plugin mode!
  allowAiSelfHeal?: boolean;
  regionHint?: RegionDomContext;
  referenceImageBase64?: string;
}

export interface RegionDomContext {
  rect: { x: number; y: number; width: number; height: number };
  pageUrl: string;
  pageTitle: string;
  sampleText: string;
  matchedSelectors: string[];
  candidateLists: Array<{
    itemSelector: string;
    count: number;
    sampleHtml: string;
    sampleText: string;
  }>;
}

export interface ChatImageAttachment {
  id: string;
  dataUrl: string; // data:image/jpeg;base64,... or png
  label: string;
  source: 'region_crop' | 'viewport' | 'paste' | 'upload';
  regionContext?: RegionDomContext;
}

export interface AgentTraceStep {
  id: string;
  tool:
    | 'observe'
    | 'navigate'
    | 'click'
    | 'type'
    | 'extract_list'
    | 'filter'
    | 'extract_detail'
    | 'verify'
    | 'human';
  title: string;
  detail?: string;
  status: 'running' | 'done' | 'warning' | 'error';
}

export interface AgentChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: ChatImageAttachment[];
  timestamp: string;
  status?: 'thinking' | 'running' | 'done' | 'paused_human' | 'error';
  actionSummary?: string;
  traceSteps?: AgentTraceStep[];
  tokenDelta?: number;
  resultCard?: {
    runId: string;
    title: string;
    url: string;
    rowCount: number;
    detailCount: number;
    pageType: 'list' | 'article';
    zeroToken: boolean;
    hasDraftPlugin: boolean;
  };
}

export interface ChatUiContext {
  activeView: 'browser' | 'result' | 'plugins' | 'schedules';
  selectedResultId?: string;
  selectedResultTitle?: string;
  selectedResultUrl?: string;
  selectedResultRowCount?: number;
  selectedResultColumns?: string[];
}

export interface WorkspaceSyncPayload {
  refreshHistory?: boolean;
  refreshPlugins?: boolean;
  refreshSchedules?: boolean;
  switchView?: 'browser' | 'result' | 'plugins' | 'schedules';
  selectResultRunId?: string;
}

export interface SendChatMessageRequest {
  text: string;
  images?: ChatImageAttachment[];
  uiContext?: ChatUiContext;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastPreview: string;
  siteUrl?: string;
  linkedRunIds: string[];
  isRunning?: boolean;
}

export interface ChatSession extends ChatSessionSummary {
  messages: AgentChatMessage[];
}

export interface ChatSessionsState {
  activeSessionId: string;
  sessions: ChatSessionSummary[];
  messages: AgentChatMessage[];
}

export interface EnrichDetailRequest {
  linkFieldKey?: string;
  maxItems?: number;
  rows?: Record<string, string>[];
  columns?: ColumnDef[];
  title?: string;
  url?: string;
  draftPlugin?: WebHarvesterPlugin;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  pickerActive: boolean;
  zoomFactor: number;
}

export type BrowserTabAgentStatus =
  | 'idle'
  | 'running'
  | 'paused_human'
  | 'completed'
  | 'failed';

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  isMain: boolean;
  isActive: boolean;
  agentStatus: BrowserTabAgentStatus;
  agentLabel?: string;
  agentStage?: string;
  humanReason?: string;
  rowCount?: number;
  detailCount?: number;
  runId?: string;
}

export interface BrowserTabsState {
  activeTabId: string;
  tabs: BrowserTabInfo[];
}

export interface PickedElementInfo {
  selector: string;
  text: string;
  tagName: string;
  href?: string;
  src?: string;
}

export interface ExportDataRequest {
  format: 'xlsx' | 'csv' | 'markdown' | 'json';
  title: string;
  columns: ColumnDef[];
  rows: Record<string, string>[];
  article?: ArticleResult;
}

export type ScheduleFrequency =
  | 'manual'
  | 'interval_15m'
  | 'interval_30m'
  | 'interval_1h'
  | 'interval_4h'
  | 'daily'
  | 'weekly';

export interface ScheduleTarget {
  id: string;
  label: string;
  mode: 'plugin' | 'ai_url';
  pluginId?: string;
  url?: string;
  prompt?: string;
  maxItems?: number;
  fetchDetail?: boolean;
  tabId?: string;
}

export interface ScheduleWorkerProgress {
  targetId: string;
  label: string;
  url: string;
  tabLabel: string;
  tabId?: string;
  status: 'queued' | 'running' | 'paused_human' | 'completed' | 'failed';
  stage: string;
  humanReason?: string;
  hasWindow?: boolean;
  windowVisible?: boolean;
  logs?: string[];
  rowCount: number;
  detailCount: number;
  tokenUsed: number;
  elapsedMs: number;
  runId?: string;
  error?: string;
}

export interface ScheduleTask {
  id: string;
  name: string;
  enabled: boolean;
  frequency: ScheduleFrequency;
  dailyTime?: string; // "HH:MM"
  weekDays?: number[]; // 0 (Sun) .. 6 (Sat)
  concurrency: number; // 1..4 parallel tabs/agents
  notifyOnComplete: boolean;
  targets: ScheduleTarget[];
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastStatus?: 'idle' | 'running' | 'completed' | 'partial' | 'failed';
  lastSummary?: string;
  lastRunIds?: string[];
  runCount: number;
  activeWorkers?: ScheduleWorkerProgress[];
}

export interface ParallelBatchResult {
  taskId: string;
  title: string;
  totalTargets: number;
  succeededCount: number;
  failedCount: number;
  totalRows: number;
  totalTokens: number;
  elapsedMs: number;
  workers: ScheduleWorkerProgress[];
}
