import type {
  ArticleResult,
  ColumnDef,
  PluginFieldRule,
  PluginPreAction,
  PluginRowFilter,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';

export type MainView = 'browser' | 'result' | 'plugins' | 'schedules';

export type ToastLevel = 'success' | 'info' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  level: ToastLevel;
  title: string;
  detail?: string;
}

export interface DetailReaderItem {
  title: string;
  url?: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  markdown: string;
  comments?: string;
  commentCount?: string;
}

export interface ResultSnapshot {
  source: 'live' | 'history';
  runId: string;
  title: string;
  url: string;
  prompt: string;
  mode: 'ai' | 'plugin';
  activeTier?: 'http_fast' | 'browser_real';
  pluginName?: string;
  pageType?: 'list' | 'article';
  currentPage: number;
  columns: ColumnDef[];
  rows: Record<string, string>[];
  article?: ArticleResult;
  draftPlugin?: WebHarvesterPlugin;
  tokenUsage: TokenUsage;
  startedAt: string;
  finishedAt?: string;
}

/**
 * Normalizes a user-typed URL by prepending https:// when scheme is omitted.
 */
export function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+/.test(trimmed) || trimmed.startsWith('localhost')) {
    return trimmed.startsWith('localhost') ? `http://${trimmed}` : `https://${trimmed}`;
  }
  return `https://${trimmed}`;
}

export function formatDateTime(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay =
    now.getFullYear() === d.getFullYear() &&
    now.getMonth() === d.getMonth() &&
    now.getDate() === d.getDate();
  if (sameDay) {
    return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeOnly(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatPreActionLabel(action: PluginPreAction): string {
  switch (action.type) {
    case 'click_text':
      return action.text
        ? `点击「${action.text}」`
        : action.selector
          ? `点击 ${action.selector}`
          : '点击按钮';
    case 'click':
      return action.text
        ? `点击「${action.text}」`
        : `点击 ${action.selector || '目标元素'}`;
    case 'type':
      return action.text
        ? `输入「${action.text}」${action.submit ? '并提交' : ''}`
        : '输入文本';
    case 'scroll':
      return `滚动加载${action.count && action.count > 1 ? ` ${action.count} 次` : ''}`;
    case 'wait_selector':
      return `等待 ${action.selector || '页面元素'}`;
    case 'wait_ms':
      return `等待 ${action.ms || 800}ms`;
    default:
      return '前置动作';
  }
}

export function isInteractivePreAction(action: PluginPreAction): boolean {
  return (
    action.type === 'click_text' ||
    action.type === 'click' ||
    action.type === 'type' ||
    action.type === 'scroll'
  );
}

export function formatRowFilterLabel(
  filter: PluginRowFilter,
  fields?: PluginFieldRule[]
): string {
  const fieldLabel =
    filter.field === '*'
      ? '整行'
      : fields?.find((f) => f.key === filter.field)?.label || filter.field;

  switch (filter.operator) {
    case 'is_today':
      return filter.field === '*' ? '仅今天' : `${fieldLabel} · 仅今天`;
    case 'includes':
      return `${fieldLabel}含「${filter.value || ''}」`;
    case 'not_includes':
      return `${fieldLabel}排除「${filter.value || ''}」`;
    case 'regex':
      return `${fieldLabel}匹配 /${filter.value || ''}/`;
    case 'not_empty':
      return `${fieldLabel}非空`;
    default:
      return `${fieldLabel}筛选`;
  }
}

export interface ExecutionTierBadge {
  label: string;
  color: 'cyan' | 'blue' | 'grey';
}

export function getPluginExecutionBadge(
  plugin: WebHarvesterPlugin
): ExecutionTierBadge | null {
  const exec = plugin.execution;
  if (!exec) return null;
  const listTier = exec.tier;
  const hasDetail = Boolean(plugin.detail?.enabled);
  const detailTier = exec.detailTier;

  if (listTier === 'http_fast') {
    if (hasDetail && detailTier === 'http_fast') {
      return { label: '全链路 L1 极速', color: 'cyan' };
    }
    if (hasDetail && detailTier === 'browser_real') {
      return { label: 'L1 列表 + L3 正文', color: 'blue' };
    }
    return { label: 'L1 极速直采', color: 'cyan' };
  }

  if (listTier === 'browser_real') {
    if (hasDetail && detailTier === 'http_fast') {
      return { label: 'L3 浏览 + L1 正文', color: 'blue' };
    }
    return { label: 'L3 真实浏览器', color: 'grey' };
  }

  if (hasDetail && detailTier === 'http_fast') {
    return { label: '自动分层 · L1 正文', color: 'blue' };
  }
  return { label: '自适应分层', color: 'grey' };
}

export function getActiveTierBadge(
  tier?: 'http_fast' | 'browser_real'
): ExecutionTierBadge | null {
  if (tier === 'http_fast') {
    return { label: 'L1 极速', color: 'cyan' };
  }
  if (tier === 'browser_real') {
    return { label: 'L3 浏览器', color: 'grey' };
  }
  return null;
}
