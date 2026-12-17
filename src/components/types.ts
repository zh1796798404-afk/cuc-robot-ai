import type React from 'react';
import type {
  ArticleResult,
  ColumnDef,
  PluginFieldRule,
  PluginPreAction,
  PluginRowFilter,
  TokenUsage,
  WebHarvesterPlugin,
} from '@shared/types';
import { matchUrlPattern } from '@shared/pluginSchema';

export type MainView = 'browser' | 'result' | 'plugins' | 'schedules';

export type AiVeilStage = 'idle' | 'running' | 'human' | 'done';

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
  refinedNote?: string;
  hasOriginalBackup?: boolean;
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
      return { label: '极速直采', color: 'cyan' };
    }
    if (hasDetail && detailTier === 'browser_real') {
      return { label: '极速列表 · 浏览器正文', color: 'blue' };
    }
    return { label: '极速直采', color: 'cyan' };
  }

  if (listTier === 'browser_real') {
    if (hasDetail && detailTier === 'http_fast') {
      return { label: '浏览器 · 极速正文', color: 'blue' };
    }
    return { label: '真实浏览器', color: 'grey' };
  }

  if (hasDetail && detailTier === 'http_fast') {
    return { label: '智能极速正文', color: 'blue' };
  }
  return { label: '智能自适应', color: 'grey' };
}

export function getActiveTierBadge(
  tier?: 'http_fast' | 'browser_real'
): ExecutionTierBadge | null {
  if (tier === 'http_fast') {
    return { label: '极速模式', color: 'cyan' };
  }
  if (tier === 'browser_real') {
    return { label: '浏览器模式', color: 'grey' };
  }
  return null;
}

const MULTI_PART_TLDS = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.sg',
  'com.hk',
  'com.tw',
  'co.uk',
  'co.jp',
  'com.au',
]);

function extractHttpHostname(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function getRegistrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function deriveUrlFromPattern(pattern: string): string {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '*') return '';
  const stripped = trimmed.replace(/\*+$/g, '').replace(/\*/g, '');
  if (/^https?:\/\/[^/\s]+/i.test(stripped)) {
    return stripped;
  }
  return '';
}

/**
 * Resolves the safe target URL for AI self-healing a plugin.
 * Prefers `candidateUrl` ONLY when it belongs to the plugin's own domain/patterns;
 * otherwise falls back strictly to `plugin.defaultUrl` or its concrete URL patterns.
 * Never returns an unrelated browser tab URL.
 */
export function resolvePluginHealUrl(
  plugin: WebHarvesterPlugin,
  candidateUrl?: string
): string {
  const defaultUrl = (plugin.defaultUrl || '').trim();
  const concretePatternUrls = (plugin.urlPatterns || [])
    .map(deriveUrlFromPattern)
    .filter(Boolean);

  const allowedDomains = new Set<string>();
  const defaultHost = extractHttpHostname(defaultUrl);
  if (defaultHost) {
    allowedDomains.add(getRegistrableDomain(defaultHost));
  }
  for (const pUrl of concretePatternUrls) {
    const h = extractHttpHostname(pUrl);
    if (h) allowedDomains.add(getRegistrableDomain(h));
  }

  const candidate = (candidateUrl || '').trim();
  const candidateHost = extractHttpHostname(candidate);
  if (candidate && candidateHost) {
    const concretePatterns = (plugin.urlPatterns || []).filter((p) => {
      const t = p.trim();
      return t && t !== '*' && t !== 'http://*' && t !== 'https://*';
    });
    const matchesPattern = concretePatterns.some((p) => matchUrlPattern(candidate, p));
    const matchesDomain =
      allowedDomains.size > 0 && allowedDomains.has(getRegistrableDomain(candidateHost));
    if (matchesPattern || matchesDomain) {
      return candidate;
    }
  }

  if (defaultUrl && defaultHost) {
    return defaultUrl;
  }
  if (concretePatternUrls[0]) {
    return concretePatternUrls[0];
  }
  return '';
}

export function isImeComposingKeyEvent(
  e: React.KeyboardEvent<HTMLElement>
): boolean {
  return Boolean(e.nativeEvent.isComposing || e.keyCode === 229);
}

export function openExternalLinkSafe(
  e: React.MouseEvent<HTMLAnchorElement>,
  url: string
): void {
  const api = typeof window !== 'undefined' ? window.harvesterAPI : undefined;
  if (api?.openExternalUrl) {
    e.preventDefault();
    void api.openExternalUrl(url).catch(() => {});
  }
}

/**
 * Strips model reasoning tags (`<think>...</think>` / `<thinking>...</thinking>`)
 * that some LLM models occasionally emit inside response content.
 */
export function stripThinkingBlocks(raw?: string): string {
  if (!raw) return '';
  let text = raw.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>\s*/gi, '');
  if (/^\s*<(think|thinking)\b[^>]*>/i.test(text) && !/<\/(think|thinking)>/i.test(text)) {
    text = '';
  }
  return text.trimStart();
}
