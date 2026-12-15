import type {
  WebHarvesterPlugin,
  PluginCommentExtractRule,
  PluginExecutionProfile,
  PluginExecutionTier,
  PluginFieldRule,
  PluginPreAction,
  PluginRowFilter,
} from './types';

const MULTI_PART_SUFFIX_RE =
  /^(?:com|net|org|gov|edu|ac|co|mil|ne|or|go)\.(?:cn|uk|jp|hk|tw|sg|au|kr|nz|my|th|id|vn|in|br|za|il)$/i;

export function isValidHttpUrl(rawUrl?: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function extractRegistrableDomain(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
      return host;
    }
    const parts = host.split('.').filter(Boolean);
    if (parts.length <= 2) return host;
    const lastTwo = parts.slice(-2).join('.');
    if (MULTI_PART_SUFFIX_RE.test(lastTwo)) {
      return parts.slice(-3).join('.');
    }
    return lastTwo;
  } catch {
    return '';
  }
}

export function isSameSiteUrl(urlA?: string, urlB?: string): boolean {
  if (!isValidHttpUrl(urlA) || !isValidHttpUrl(urlB)) return false;
  try {
    const hostA = new URL(urlA!.trim()).hostname.toLowerCase().replace(/^www\./, '');
    const hostB = new URL(urlB!.trim()).hostname.toLowerCase().replace(/^www\./, '');
    if (hostA && hostA === hostB) return true;
  } catch {
    return false;
  }
  const domA = extractRegistrableDomain(urlA);
  const domB = extractRegistrableDomain(urlB);
  return Boolean(domA && domB && domA === domB);
}

/**
 * Derive a concrete URL from a glob-like urlPattern (e.g. "https://www.zaobao.com.sg/realtime*" -> "https://www.zaobao.com.sg/realtime").
 */
export function deriveUrlFromPattern(pattern?: string): string {
  const trimmed = (pattern || '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  const withoutWildcards = trimmed.replace(/\*+/g, '').replace(/[?&]+$/, '');
  if (!isValidHttpUrl(withoutWildcards)) return '';
  return withoutWildcards;
}

/**
 * Sanitizes, deduplicates, and optionally domain-locks a plugin's urlPatterns list.
 */
export function sanitizeUrlPatterns(
  patterns: unknown,
  defaultUrl?: string,
  strictSameSite = false
): string[] {
  const cleanDefault = isValidHttpUrl(defaultUrl) ? defaultUrl!.trim() : '';
  const rawList = Array.isArray(patterns) ? patterns : [];
  const seen = new Set<string>();
  const cleaned: string[] = [];

  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const pat = item.trim();
    if (!pat) continue;
    if (/^(?:about|javascript|data|file|chrome|edge|webkit):/i.test(pat)) continue;
    if (pat === '*') continue;
    if (!/^https?:\/\//i.test(pat)) continue;

    // Validate host portion of pattern
    const probeUrl = pat.replace(/\*+/g, '');
    if (!isValidHttpUrl(probeUrl)) continue;
    if (strictSameSite && cleanDefault && !isSameSiteUrl(probeUrl, cleanDefault)) {
      continue;
    }

    const key = pat.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(pat);
    }
  }

  if (cleanDefault) {
    const defaultMatched = cleaned.some((pat) => matchUrlPattern(cleanDefault, pat));
    if (!defaultMatched) {
      const derived = deriveUrlPattern(cleanDefault);
      if (derived !== '*' && !seen.has(derived.toLowerCase())) {
        seen.add(derived.toLowerCase());
        cleaned.push(derived);
      }
    }
  }

  if (cleaned.length === 0) {
    return [deriveUrlPattern(cleanDefault)];
  }
  return cleaned;
}

/**
 * Resolves the authoritative target URL for running or healing a plugin.
 * Accepts `candidateUrl` ONLY when it belongs to the plugin's own site domain (or matches a non-wildcard pattern
 * if `defaultUrl` is missing). Never lets an unrelated browser tab URL hijack a plugin!
 */
export function resolvePluginTargetUrl(
  plugin: Pick<WebHarvesterPlugin, 'defaultUrl' | 'urlPatterns' | 'execution'>,
  candidateUrl?: string
): string {
  const cleanDefault = isValidHttpUrl(plugin.defaultUrl) ? plugin.defaultUrl.trim() : '';
  const rawCandidate = (candidateUrl || '').trim();
  const normalizedCandidate =
    rawCandidate && !/^(?:about|javascript|data|file):/i.test(rawCandidate)
      ? /^https?:\/\//i.test(rawCandidate)
        ? rawCandidate
        : `https://${rawCandidate}`
      : '';
  const validCandidate = isValidHttpUrl(normalizedCandidate) ? normalizedCandidate : '';

  const concretePatterns = (Array.isArray(plugin.urlPatterns) ? plugin.urlPatterns : []).filter(
    (p): p is string => typeof p === 'string' && p.trim().length > 0 && p.trim() !== '*'
  );

  if (validCandidate) {
    if (cleanDefault) {
      if (isSameSiteUrl(validCandidate, cleanDefault)) {
        return validCandidate;
      }
    } else if (concretePatterns.some((pat) => matchUrlPattern(validCandidate, pat))) {
      return validCandidate;
    }
  }

  if (cleanDefault) {
    return cleanDefault;
  }

  const execUrl = isValidHttpUrl(plugin.execution?.resolvedListUrl)
    ? plugin.execution!.resolvedListUrl!.trim()
    : '';
  if (
    execUrl &&
    (concretePatterns.length === 0 ||
      concretePatterns.some((pat) => matchUrlPattern(execUrl, pat)))
  ) {
    return execUrl;
  }

  for (const pat of concretePatterns) {
    const derived = deriveUrlFromPattern(pat);
    if (derived) return derived;
  }

  return '';
}

/**
 * Matches a target URL against a plugin's glob-like urlPatterns (e.g. "https://example.com/list*").
 */
export function matchUrlPattern(url: string, pattern: string): boolean {
  if (!url || !pattern) return false;
  const trimmed = pattern.trim();
  if (trimmed === '*') return true;
  // Escape regex special chars except '*'
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(url.trim());
  } catch {
    return false;
  }
}

export function findMatchingPlugins(
  url: string,
  plugins: WebHarvesterPlugin[]
): WebHarvesterPlugin[] {
  if (!url) return [];
  return plugins.filter((plugin) =>
    plugin.urlPatterns.some((pattern) => matchUrlPattern(url, pattern))
  );
}

/**
 * Derive a clean URL pattern from a concrete URL (e.g. https://news.ycombinator.com/news?p=2 -> https://news.ycombinator.com/*)
 */
export function deriveUrlPattern(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return `${parsed.origin}/*`;
    }
    return `${parsed.origin}/${segments[0]}*`;
  } catch {
    return '*';
  }
}

export const PLUGIN_SHARE_PREFIX = 'cuc-plugin://v1/';

function utf8ToBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUtf8(b64url: string): string {
  const padded =
    b64url.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (b64url.length % 4)) % 4);
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, 'base64').toString('utf-8');
}

/**
 * Encodes a validated declarative plugin into a compact, zero-secret share code
 * (`cuc-plugin://v1/...`) that can be pasted directly into WeChat / Feishu / Slack.
 */
export function encodePluginShareCode(plugin: WebHarvesterPlugin): string {
  const validated = validatePluginPackage(plugin);
  const clean = validated.ok ? validated.plugin : plugin;
  const json = JSON.stringify(clean);
  return `${PLUGIN_SHARE_PREFIX}${utf8ToBase64Url(json)}`;
}

/**
 * Decodes either a `cuc-plugin://v1/...` share code (even embedded inside chat text)
 * or raw `.whplugin.json` JSON text.
 */
export function decodePluginShareInput(
  rawText: string
): { ok: true; parsed: unknown; format: 'share_code' | 'json' } | { ok: false; error: string } {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    return { ok: false, error: '请输入插件分享口令或 JSON 代码' };
  }

  const shareMatch = trimmed.match(/cuc-plugin:\/\/v1\/([A-Za-z0-9_-]+)/);
  if (shareMatch?.[1]) {
    try {
      const jsonStr = base64UrlToUtf8(shareMatch[1]);
      const parsed = JSON.parse(jsonStr);
      return { ok: true, parsed, format: 'share_code' };
    } catch {
      return { ok: false, error: '分享口令已损坏或不完整，请重新复制完整口令' };
    }
  }

  try {
    return { ok: true, parsed: JSON.parse(trimmed), format: 'json' };
  } catch {
    return {
      ok: false,
      error: '无法识别的格式：请粘贴以 cuc-plugin://v1/ 开头的分享口令或完整 JSON 插件代码',
    };
  }
}

/**
 * Strictly validates an imported `.whplugin.json` object (declarative-only, no executable JS).
 */
export function validatePluginPackage(
  raw: unknown
): { ok: true; plugin: WebHarvesterPlugin } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: '插件内容必须是合法的 JSON 对象' };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.kind !== 'webharvester-plugin') {
    return { ok: false, error: '不是有效的自助爬虫助手插件包（缺少 kind: "webharvester-plugin"）' };
  }
  if (obj.schemaVersion !== '1.0') {
    return { ok: false, error: `暂不支持的插件协议版本：${String(obj.schemaVersion)}` };
  }
  if (typeof obj.name !== 'string' || !obj.name.trim()) {
    return { ok: false, error: '插件缺少有效名称 (name)' };
  }
  if (!obj.extract || typeof obj.extract !== 'object') {
    return { ok: false, error: '插件缺少 extract 采集规则配置' };
  }

  const extract = obj.extract as Record<string, unknown>;
  if (extract.pageType !== 'list' && extract.pageType !== 'article') {
    return { ok: false, error: 'extract.pageType 必须是 "list" 或 "article"' };
  }

  if (extract.pageType === 'list') {
    if (typeof extract.itemSelector !== 'string' || !extract.itemSelector.trim()) {
      return { ok: false, error: '列表型插件必须提供 itemSelector' };
    }
    if (!Array.isArray(extract.fields) || extract.fields.length === 0) {
      return { ok: false, error: '列表型插件必须至少包含 1 个字段规则 (fields)' };
    }
    for (const f of extract.fields) {
      const field = f as Partial<PluginFieldRule>;
      if (!field || typeof field.key !== 'string' || typeof field.selector !== 'string') {
        return { ok: false, error: '存在格式错误的字段规则（缺少 key 或 selector）' };
      }
    }
  }

  const now = new Date().toISOString();
  const paginationRaw = (obj.pagination && typeof obj.pagination === 'object'
    ? obj.pagination
    : {}) as Record<string, unknown>;

  const normalizeCommentsRule = (rawVal: unknown): PluginCommentExtractRule | undefined => {
    if (!rawVal || typeof rawVal !== 'object') return undefined;
    const c = rawVal as Record<string, unknown>;
    if (!c.enabled) return undefined;
    const optStr = (v: unknown) =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    return {
      enabled: true,
      containerSelector: optStr(c.containerSelector),
      itemSelector: optStr(c.itemSelector),
      authorSelector: optStr(c.authorSelector),
      contentSelector: optStr(c.contentSelector),
      timeSelector: optStr(c.timeSelector),
      likesSelector: optStr(c.likesSelector),
      scrollContainerSelector: optStr(c.scrollContainerSelector),
      scrollTimes:
        typeof c.scrollTimes === 'number' && c.scrollTimes >= 0
          ? Math.min(8, Math.floor(c.scrollTimes))
          : 2,
      expandRepliesSelector: optStr(c.expandRepliesSelector),
      expandRepliesText: optStr(c.expandRepliesText),
      maxComments:
        typeof c.maxComments === 'number' && c.maxComments >= 1
          ? Math.min(100, Math.floor(c.maxComments))
          : 20,
    };
  };

  let detailNormalized: WebHarvesterPlugin['detail'] = undefined;
  if (obj.detail && typeof obj.detail === 'object') {
    const d = obj.detail as Record<string, unknown>;
    const dex = (d.extract && typeof d.extract === 'object'
      ? d.extract
      : {}) as Record<string, unknown>;
    const detailComments = normalizeCommentsRule(dex.comments);
    detailNormalized = {
      enabled: Boolean(d.enabled),
      linkFieldKey:
        typeof d.linkFieldKey === 'string' && d.linkFieldKey.trim()
          ? d.linkFieldKey.trim()
          : 'url',
      maxItems:
        typeof d.maxItems === 'number' && d.maxItems >= 1
          ? Math.min(50, Math.floor(d.maxItems))
          : 5,
      delayMsMin:
        typeof d.delayMsMin === 'number' && d.delayMsMin >= 300
          ? d.delayMsMin
          : 1200,
      delayMsMax:
        typeof d.delayMsMax === 'number' && d.delayMsMax >= 500
          ? d.delayMsMax
          : 2500,
      preActions: Array.isArray(d.preActions) ? (d.preActions as PluginPreAction[]) : undefined,
      wantSummary: Boolean(d.wantSummary),
      wantComments: Boolean(d.wantComments || detailComments?.enabled),
      extract: {
        titleSelector:
          typeof dex.titleSelector === 'string' ? dex.titleSelector : undefined,
        authorSelector:
          typeof dex.authorSelector === 'string' ? dex.authorSelector : undefined,
        dateSelector:
          typeof dex.dateSelector === 'string' ? dex.dateSelector : undefined,
        summarySelector:
          typeof dex.summarySelector === 'string' ? dex.summarySelector : undefined,
        contentSelector:
          typeof dex.contentSelector === 'string' ? dex.contentSelector : undefined,
        removeSelectors: Array.isArray(dex.removeSelectors)
          ? dex.removeSelectors.filter((s): s is string => typeof s === 'string')
          : undefined,
        extraFields: Array.isArray(dex.extraFields)
          ? (dex.extraFields as PluginFieldRule[])
          : undefined,
        comments: detailComments,
      },
    };
  }

  const normalizeTier = (v: unknown): PluginExecutionTier =>
    v === 'http_fast' || v === 'browser_real' ? v : 'auto';

  let executionNormalized: PluginExecutionProfile | undefined = undefined;
  if (obj.execution && typeof obj.execution === 'object') {
    const ex = obj.execution as Record<string, unknown>;
    executionNormalized = {
      tier: normalizeTier(ex.tier),
      detailTier: ex.detailTier !== undefined ? normalizeTier(ex.detailTier) : undefined,
      resolvedListUrl:
        typeof ex.resolvedListUrl === 'string' && ex.resolvedListUrl.trim()
          ? ex.resolvedListUrl.trim()
          : undefined,
      autoEscalateToBrowser: ex.autoEscalateToBrowser !== false,
      benchmarkedAt:
        typeof ex.benchmarkedAt === 'string' ? ex.benchmarkedAt : undefined,
      benchmarkNote:
        typeof ex.benchmarkNote === 'string' ? ex.benchmarkNote : undefined,
    };
  }

  const cleanDefaultUrl =
    typeof obj.defaultUrl === 'string' && isValidHttpUrl(obj.defaultUrl.trim())
      ? obj.defaultUrl.trim()
      : '';
  const normalizedUrlPatterns = sanitizeUrlPatterns(obj.urlPatterns, cleanDefaultUrl, false);

  const normalized: WebHarvesterPlugin = {
    schemaVersion: '1.0',
    kind: 'webharvester-plugin',
    id:
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: obj.name.trim(),
    version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : '1.0.0',
    author: typeof obj.author === 'string' && obj.author.trim() ? obj.author.trim() : '匿名作者',
    description: typeof obj.description === 'string' ? obj.description.trim() : '',
    tags: Array.isArray(obj.tags) ? obj.tags.filter((t): t is string => typeof t === 'string') : [],
    defaultUrl: cleanDefaultUrl,
    urlPatterns: normalizedUrlPatterns,
    requiresLogin: Boolean(obj.requiresLogin),
    preActions: Array.isArray(obj.preActions) ? (obj.preActions as WebHarvesterPlugin['preActions']) : [],
    extract: {
      pageType: extract.pageType,
      itemSelector: typeof extract.itemSelector === 'string' ? extract.itemSelector : undefined,
      fields: Array.isArray(extract.fields) ? (extract.fields as PluginFieldRule[]) : undefined,
      rowFilters: Array.isArray(extract.rowFilters)
        ? (extract.rowFilters as PluginRowFilter[])
        : undefined,
      maxItems:
        typeof extract.maxItems === 'number' && extract.maxItems >= 1
          ? Math.min(500, Math.floor(extract.maxItems))
          : undefined,
      titleSelector: typeof extract.titleSelector === 'string' ? extract.titleSelector : undefined,
      authorSelector: typeof extract.authorSelector === 'string' ? extract.authorSelector : undefined,
      dateSelector: typeof extract.dateSelector === 'string' ? extract.dateSelector : undefined,
      summarySelector:
        typeof extract.summarySelector === 'string' ? extract.summarySelector : undefined,
      contentSelector: typeof extract.contentSelector === 'string' ? extract.contentSelector : undefined,
      removeSelectors: Array.isArray(extract.removeSelectors)
        ? extract.removeSelectors.filter((s): s is string => typeof s === 'string')
        : undefined,
      comments: normalizeCommentsRule(extract.comments),
    },
    pagination: {
      type:
        paginationRaw.type === 'click' || paginationRaw.type === 'scroll'
          ? paginationRaw.type
          : 'none',
      nextSelector:
        typeof paginationRaw.nextSelector === 'string' ? paginationRaw.nextSelector : undefined,
      maxPages:
        typeof paginationRaw.maxPages === 'number' && paginationRaw.maxPages >= 1
          ? Math.min(30, Math.floor(paginationRaw.maxPages))
          : 3,
      delayMsMin:
        typeof paginationRaw.delayMsMin === 'number' && paginationRaw.delayMsMin >= 300
          ? paginationRaw.delayMsMin
          : 1200,
      delayMsMax:
        typeof paginationRaw.delayMsMax === 'number' && paginationRaw.delayMsMax >= 500
          ? paginationRaw.delayMsMax
          : 2600,
    },
    detail: detailNormalized,
    execution: executionNormalized,
    policy: {
      zeroTokenMode: true,
      allowAiSelfHeal:
        obj.policy && typeof obj.policy === 'object'
          ? Boolean((obj.policy as Record<string, unknown>).allowAiSelfHeal)
          : false,
    },
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : now,
    updatedAt: now,
    builtin: Boolean(obj.builtin),
  };

  return { ok: true, plugin: normalized };
}

/**
 * Built-in starter plugins so newcomers immediately experience 0-token plugin runs.
 */
export const BUILTIN_STARTER_PLUGINS: WebHarvesterPlugin[] = [
  {
    schemaVersion: '1.0',
    kind: 'webharvester-plugin',
    id: 'builtin-hackernews-frontpage',
    name: 'Hacker News 热门资讯采集器',
    version: '1.0.0',
    author: '官方示例',
    description: '零 Token 自动采集 Hacker News 首页技术热点标题、原文链接与来源域名，支持自动翻页。',
    tags: ['科技资讯', '列表翻页', '官方示例'],
    defaultUrl: 'https://news.ycombinator.com/',
    urlPatterns: ['https://news.ycombinator.com/*'],
    requiresLogin: false,
    preActions: [{ type: 'wait_selector', selector: 'tr.athing', optional: true }],
    extract: {
      pageType: 'list',
      itemSelector: 'tr.athing',
      fields: [
        { key: 'rank', label: '排名', selector: 'span.rank', attr: 'text', transform: 'trim' },
        { key: 'title', label: '标题', selector: 'span.titleline > a', attr: 'text', transform: 'trim' },
        { key: 'link', label: '链接', selector: 'span.titleline > a', attr: 'href', transform: 'absolute_url' },
        { key: 'site', label: '来源站点', selector: 'span.sitestr', attr: 'text', transform: 'trim' },
      ],
    },
    pagination: {
      type: 'click',
      nextSelector: 'a.morelink',
      maxPages: 2,
      delayMsMin: 1200,
      delayMsMax: 2200,
    },
    policy: {
      zeroTokenMode: true,
      allowAiSelfHeal: true,
    },
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    builtin: true,
  },
  {
    schemaVersion: '1.0',
    kind: 'webharvester-plugin',
    id: 'builtin-quotes-toscrape',
    name: '名言金句演示列表（翻页测试）',
    version: '1.0.0',
    author: '官方示例',
    description: '适合新手体验零 Token 多页自动翻页采集的公开练习站点，自动提取名言正文、作者与标签。',
    tags: ['新手体验', '多页翻页', '官方示例'],
    defaultUrl: 'https://quotes.toscrape.com/',
    urlPatterns: ['https://quotes.toscrape.com/*'],
    requiresLogin: false,
    preActions: [{ type: 'wait_selector', selector: '.quote', optional: true }],
    extract: {
      pageType: 'list',
      itemSelector: '.quote',
      fields: [
        { key: 'quote', label: '名言内容', selector: 'span.text', attr: 'text', transform: 'trim' },
        { key: 'author', label: '作者', selector: 'small.author', attr: 'text', transform: 'trim' },
        { key: 'tags', label: '标签', selector: '.tags', attr: 'text', transform: 'collapse_whitespace' },
      ],
    },
    pagination: {
      type: 'click',
      nextSelector: 'li.next > a',
      maxPages: 3,
      delayMsMin: 1000,
      delayMsMax: 1800,
    },
    policy: {
      zeroTokenMode: true,
      allowAiSelfHeal: true,
    },
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    builtin: true,
  },
];
