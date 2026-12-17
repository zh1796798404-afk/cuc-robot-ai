import { session } from 'electron';
import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type {
  ColumnDef,
  PluginDetailRule,
  PluginExecutionProfile,
  PluginExecutionTier,
  PluginExtractRule,
  PluginPaginationRule,
} from '@shared/types';
import { applyRowFilters } from './rowFilter';
import { getRealChromeProfile } from './browserStealth';
import { normalizeTargetUrl, USER_PARTITION } from './browserEngine';
import { fetchWithSystemProxy } from './systemProxy';
import {
  normalizeDateTime,
  pickHigherPrecisionDate,
} from '@shared/dateNormalizer';

const FALLBACK_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const DEFAULT_NOISE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'iframe',
  'svg',
  'template',
  'header',
  'nav',
  'footer',
  'aside',
  '[role="banner"]',
  '[role="navigation"]',
  '[class*="navbar"]',
  '[class*="topbar"]',
  '[class*="site-header"]',
  '[class*="page-header"]',
  '[class*="index_header"]',
  '[class*="header_"]',
  '[class*="headerWrap"]',
  '[class*="header-wrap"]',
  '[class*="site-logo"]',
  '[class*="brand-logo"]',
  '[class*="download-app"]',
  '[class*="qrcode"]',
  'a[href="/"] > img[alt*="logo" i]',
  'img[src*="logo" i]',
  '.ad',
  '.advertisement',
  '[class*="related"]',
  '[class*="recommend"]',
  '[class*="share"]',
  '[class*="social"]',
  '[class*="newsletter"]',
  '[class*="comment"]',
  'a[href*="facebook.com/sharer"]',
  'a[href*="twitter.com/intent"]',
  'a[href*="t.me/share"]',
  'a[href*="whatsapp.com/send"]',
  'a[href*="linkedin.com/share"]',
  '[role="complementary"]',
  '[aria-hidden="true"]',
];

export interface FastHttpFetchResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  html: string;
  latencyMs: number;
  blockedReason?: string;
}

export interface FastListExtractResult {
  columns: ColumnDef[];
  rows: Record<string, string>[];
  rawCount: number;
  matchedCount: number;
  nextPageUrl?: string;
}

export interface FastDetailExtractResult {
  title: string;
  author?: string;
  publishedAt?: string;
  summary?: string;
  content: string;
  markdown: string;
  plainLength: number;
  extraFields?: Record<string, string>;
  paywallHint?: boolean;
  paywallNotice?: string;
}

export interface BenchmarkPluginTierParams {
  targetUrl: string;
  resolvedListUrl?: string;
  extract: PluginExtractRule;
  pagination?: PluginPaginationRule;
  detail?: PluginDetailRule;
  browserRowCount: number;
  sampleDetailUrl?: string;
  browserDetailPlainLen?: number;
  userAgent?: string;
  timeoutMs?: number;
}

function cleanUserAgent(rawUa: string): string {
  const cleaned = (rawUa || '')
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*web-harvester-studio\/[^\s]+/gi, '')
    .replace(/\s*cuc-robot-ai\/[^\s]+/gi, '')
    .replace(/\s*cuc\s+robot[^/]*\/[^\s]+/gi, '')
    .replace(/\s*自助爬虫助手\/[^\s]+/gi, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || FALLBACK_DESKTOP_UA;
}

async function getSessionCookieHeader(url: string): Promise<string> {
  try {
    if (!session || typeof session.fromPartition !== 'function') return '';
    const userSession = session.fromPartition(USER_PARTITION);
    const cookies = await userSession.cookies.get({ url });
    if (!Array.isArray(cookies) || cookies.length === 0) return '';
    return cookies
      .filter((c) => /^[\x20-\xFF]*$/.test(`${c.name}=${c.value}`))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  } catch {
    return '';
  }
}

function getSessionUserAgent(explicitUa?: string): string {
  if (explicitUa && explicitUa.trim()) return cleanUserAgent(explicitUa);
  try {
    if (session && typeof session.fromPartition === 'function') {
      const ua = cleanUserAgent(session.fromPartition(USER_PARTITION).getUserAgent());
      if (ua) return ua;
    }
  } catch {
    // Fallback outside Electron runtime
  }
  return FALLBACK_DESKTOP_UA;
}

function detectBlockedHtml(
  originalUrl: string,
  finalUrl: string,
  status: number,
  html: string
): string | undefined {
  if (status === 401 || status === 403 || status === 429 || status === 503) {
    return `目标站点返回 HTTP ${status}，需升档至真实浏览器`;
  }
  if (status >= 400) {
    return `HTTP 请求失败 (${status})`;
  }
  if (!html || html.trim().length < 500) {
    return 'HTML 内容过短（可能依赖前端动态渲染）';
  }

  // Detect forced redirect to login/captcha page
  const loginPathRe = /\/(login|signin|sign-in|passport|verify|captcha|challenge)(?:[/?#]|$)/i;
  if (!loginPathRe.test(originalUrl) && loginPathRe.test(finalUrl)) {
    return '页面已跳转至登录或验证页，需升档至真实浏览器';
  }

  const headSample = html.slice(0, 6000).toLowerCase();
  const titleMatch = headSample.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const titleText = titleMatch?.[1] || '';

  if (
    /just a moment|attention required|checking your browser|access denied|ddos-guard|verify you are human/.test(
      titleText
    ) ||
    headSample.includes('cf-challenge-running') ||
    headSample.includes('__cf_chl_opt') ||
    headSample.includes('cf-turnstile')
  ) {
    return '检测到人机验证或安全防护，需升档至真实浏览器';
  }

  // Only flag CAPTCHA/login modal strings if the page lacks real article/list text
  const strippedTextLen = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;

  if (strippedTextLen < 180) {
    return '页面可见正文极少（疑似纯前端 SPA 渲染）';
  }

  if (
    strippedTextLen < 900 &&
    /(滑块验证|人机验证|安全验证|行为验证|扫码登录|请先登录|g-recaptcha|h-captcha)/i.test(html)
  ) {
    return '检测到登录拦截或人机验证，需升档至真实浏览器';
  }

  return undefined;
}

/**
 * L1 Ultra-Fast HTTP fetch sharing the real embedded browser's Electron session
 * (inherits macOS/Windows system proxy/PAC, partition cookies, and Chromium TLS via session.fetch;
 * falls back seamlessly to global fetch outside Electron runtime).
 */
export async function fetchHtmlWithSession(
  rawUrl: string,
  timeoutMs = 12_000,
  userAgent?: string
): Promise<FastHttpFetchResult> {
  const started = Date.now();
  const targetUrl = normalizeTargetUrl(rawUrl);
  if (!targetUrl) {
    return {
      ok: false,
      status: 0,
      finalUrl: '',
      html: '',
      latencyMs: 0,
      blockedReason: '无效的目标网址',
    };
  }

  const chromeProfile = getRealChromeProfile();
  const ua = userAgent?.trim() ? cleanUserAgent(userAgent) : chromeProfile.userAgent;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, timeoutMs));

  let electronSession: Electron.Session | null = null;
  try {
    if (session && typeof session.fromPartition === 'function') {
      const candidate = session.fromPartition(USER_PARTITION);
      if (candidate && typeof candidate.fetch === 'function') {
        electronSession = candidate;
      }
    }
  } catch {
    electronSession = null;
  }

  const baseHeaders: Record<string, string> = {
    'User-Agent': ua,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': chromeProfile.acceptLanguage,
    'Sec-CH-UA': chromeProfile.secChUa,
    'Sec-CH-UA-Mobile': chromeProfile.secChUaMobile,
    'Sec-CH-UA-Platform': chromeProfile.secChUaPlatform,
    'Upgrade-Insecure-Requests': '1',
    'Cache-Control': 'no-cache',
  };

  try {
    // Follow HTTP 3xx redirects explicitly (up to 6 hops) because Electron session.fetch(..., { redirect: 'follow' })
    // often leaves resp.url empty across cross-origin 302 redirects (e.g. google.com/goto?url=..., baidu.com/link?url=...).
    let currentUrl = targetUrl;
    let resp: Response | null = null;
    for (let hop = 0; hop <= 6; hop++) {
      if (electronSession) {
        try {
          resp = await electronSession.fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            credentials: 'include',
            signal: controller.signal,
            headers: baseHeaders,
          });
        } catch (fetchErr) {
          const fetchMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          if (/redirect/i.test(fetchMsg) && hop < 6) {
            // Electron's Chromium session.fetch throws "Redirect was cancelled" on 3xx when redirect:'manual';
            // retry this hop with Node fetch + session cookies to cleanly read the Location header!
            const cookieHeader = await getSessionCookieHeader(currentUrl);
            resp = await fetchWithSystemProxy(currentUrl, {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: {
                ...baseHeaders,
                ...(cookieHeader ? { Cookie: cookieHeader } : {}),
              },
            });
          } else {
            throw fetchErr;
          }
        }
      } else {
        const cookieHeader = await getSessionCookieHeader(currentUrl);
        resp = await fetchWithSystemProxy(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            ...baseHeaders,
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          },
        });
      }

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (loc && hop < 6) {
          try {
            resp.body?.cancel().catch(() => {});
          } catch {
            // Ignore body cancel errors
          }
          try {
            currentUrl = new URL(loc, currentUrl).href;
            continue;
          } catch {
            break;
          }
        }
      }
      break;
    }

    if (!resp) {
      throw new Error('未收到有效 HTTP 响应');
    }

    const html = await resp.text();
    const latencyMs = Date.now() - started;
    const finalUrl = resp.url || currentUrl || targetUrl;
    const blockedReason = detectBlockedHtml(targetUrl, finalUrl, resp.status, html);

    return {
      ok: !blockedReason,
      status: resp.status,
      finalUrl,
      html,
      latencyMs,
      blockedReason,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      finalUrl: targetUrl,
      html: '',
      latencyMs,
      blockedReason: /abort/i.test(msg) ? 'L1 HTTP 请求超时' : `L1 HTTP 请求失败：${msg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function applyTransform(value: string, transform: string | undefined, baseUrl: string): string {
  const raw = String(value ?? '');
  if (!transform || transform === 'trim') return raw.trim();
  if (transform === 'collapse_whitespace') return raw.replace(/\s+/g, ' ').trim();
  if (transform === 'number') {
    const m = raw.match(/-?\d+(?:,\d{3})*(?:\.\d+)?/);
    return m ? m[0].replace(/,/g, '') : raw.trim();
  }
  if (transform === 'absolute_url') {
    const t = raw.trim();
    if (!t) return '';
    try {
      const resolved = new URL(t, baseUrl);
      if (/^\/(?:url|redirect|out|link|goto)\b/i.test(resolved.pathname)) {
        const inner =
          resolved.searchParams.get('q') ||
          resolved.searchParams.get('url') ||
          resolved.searchParams.get('target') ||
          resolved.searchParams.get('u');
        if (inner && /^https?:\/\//i.test(inner.trim())) {
          try {
            return new URL(inner.trim()).href;
          } catch {
            // Fall through to resolved.href
          }
        }
      }
      return resolved.href;
    } catch {
      return t;
    }
  }
  return raw.trim();
}

function readCheerioAttr(
  $el: cheerio.Cheerio<AnyNode>,
  attr: string | undefined
): string {
  if (!$el || $el.length === 0) return '';
  const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
  if (mode === 'text') {
    return $el.text() || '';
  }
  if (mode === 'href') {
    return $el.attr('href') || '';
  }
  if (mode === 'src') {
    return $el.attr('src') || $el.attr('data-src') || $el.attr('data-original') || '';
  }
  if (mode === 'title') {
    return $el.attr('title') || '';
  }
  if (mode === 'alt') {
    return $el.attr('alt') || '';
  }
  return $el.attr(mode) || '';
}

/**
 * Pure declarative Cheerio list extractor (mirrors browserEngine.executePluginExtract + rowFilters).
 */
export function extractListFromHtml(
  html: string,
  baseUrl: string,
  extractRule: PluginExtractRule,
  paginationRule?: PluginPaginationRule
): FastListExtractResult {
  const fields = Array.isArray(extractRule.fields) ? extractRule.fields : [];
  const columns: ColumnDef[] = fields.map((f) => ({ key: f.key, label: f.label || f.key }));

  if (!extractRule.itemSelector || !extractRule.itemSelector.trim()) {
    return { columns, rows: [], rawCount: 0, matchedCount: 0 };
  }

  const $ = cheerio.load(html);
  let items: cheerio.Cheerio<AnyNode>;
  try {
    items = $(extractRule.itemSelector);
  } catch {
    return { columns, rows: [], rawCount: 0, matchedCount: 0 };
  }

  const matchedCount = items.length;
  const seenKeys = new Set<string>();
  const rawRows: Record<string, string>[] = [];

  const splitTopLevelSelectors = (sel: string): string[] => {
    const parts: string[] = [];
    let cur = '';
    let paren = 0;
    let bracket = 0;
    let quote: string | null = null;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (quote) {
        cur += ch;
        if (ch === quote && sel[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === '(') {
        paren++;
        cur += ch;
      } else if (ch === ')') {
        paren = Math.max(0, paren - 1);
        cur += ch;
      } else if (ch === '[') {
        bracket++;
        cur += ch;
      } else if (ch === ']') {
        bracket = Math.max(0, bracket - 1);
        cur += ch;
      } else if (ch === ',' && paren === 0 && bracket === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts.length > 0 ? parts : [sel];
  };

  const queryBestCheerioTarget = (
    $scope: cheerio.Cheerio<AnyNode>,
    sel: string,
    attr: string | undefined,
    regexStr?: string
  ): cheerio.Cheerio<AnyNode> => {
    const mode = typeof attr === 'string' && attr.trim() ? attr.trim() : 'text';
    let fieldRe: RegExp | null = null;
    if (regexStr && typeof regexStr === 'string' && regexStr.trim()) {
      try {
        fieldRe = new RegExp(regexStr.trim(), 'i');
      } catch {
        fieldRe = null;
      }
    }
    const parts = splitTopLevelSelectors(sel);
    let firstMatched: cheerio.Cheerio<AnyNode> | null = null;
    let firstNonEmpty: cheerio.Cheerio<AnyNode> | null = null;
    for (const rawPart of parts) {
      const wantLast = /:last$/i.test(rawPart);
      const part = wantLast ? rawPart.replace(/:last$/i, '').trim() : rawPart;
      if (!part) continue;
      let $matches: cheerio.Cheerio<AnyNode>;
      try {
        $matches = $scope.find(part);
      } catch {
        continue;
      }
      if ($matches.length === 0) continue;
      const total = $matches.length;
      const indices: number[] = [];
      for (let i = 0; i < Math.min(total, 20); i++) {
        indices.push(wantLast ? total - 1 - i : i);
      }
      if (!firstMatched) firstMatched = $matches.eq(indices[0]);
      for (const idx of indices) {
        const $cand = $matches.eq(idx);
        const val = readCheerioAttr($cand, mode).trim();
        if (!val) continue;
        if (mode === 'href' && (/^javascript:/i.test(val) || val === '#')) continue;
        if (!firstNonEmpty) firstNonEmpty = $cand;
        if (fieldRe) {
          if (fieldRe.test(val)) return $cand;
        } else {
          return $cand;
        }
      }
    }
    return firstNonEmpty || firstMatched || $scope.find('__invalid_selector__');
  };

  items.each((_idx, el) => {
    const $item = $(el);
    const row: Record<string, string> = {};
    let hasValue = false;

    for (const field of fields) {
      const sel = (field.selector || '').trim();
      let $target: cheerio.Cheerio<AnyNode>;
      if (!sel || sel === ':self') {
        $target = $item;
      } else if (sel.startsWith('+')) {
        const $sib = $item.next();
        if ($sib.length > 0) {
          let sub = sel.slice(1).trim();
          const sibTag = String($sib.prop('tagName') || '').toLowerCase();
          if (sibTag && sub.toLowerCase().startsWith(`${sibTag} `)) {
            sub = sub.slice(sibTag.length).trim();
          } else if (sub.toLowerCase() === sibTag || sub === ':self') {
            sub = '';
          }
          if (!sub) {
            $target = $sib;
          } else {
            $target = queryBestCheerioTarget($sib, sub, field.attr, field.regex);
          }
        } else {
          $target = $item.find('__invalid_selector__');
        }
      } else {
        $target = queryBestCheerioTarget($item, sel, field.attr, field.regex);
      }
      const rawVal = readCheerioAttr($target, field.attr);
      const cleanVal = applyTransform(rawVal, field.transform, baseUrl);
      row[field.key] = cleanVal;
      if (cleanVal) hasValue = true;
    }

    if (hasValue) {
      const key = JSON.stringify(row);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        rawRows.push(row);
      }
    }
  });

  const rows = applyRowFilters(rawRows, extractRule.rowFilters);

  // Extract next page href for L1 fast multi-page pagination
  let nextPageUrl: string | undefined;
  if (paginationRule?.type === 'click' && paginationRule.nextSelector?.trim()) {
    try {
      const $next = $(paginationRule.nextSelector.trim()).first();
      if (
        $next.length > 0 &&
        !$next.attr('disabled') &&
        $next.attr('aria-disabled') !== 'true' &&
        !$next.hasClass('disabled')
      ) {
        const rawHref = ($next.attr('href') || '').trim();
        if (rawHref && !rawHref.startsWith('#') && !/^javascript:/i.test(rawHref)) {
          const resolved = new URL(rawHref, baseUrl).href;
          if (/^https?:\/\//i.test(resolved) && resolved !== baseUrl) {
            nextPageUrl = resolved;
          }
        }
      }
    } catch {
      // Ignore invalid nextSelector
    }
  }

  return {
    columns,
    rows,
    rawCount: rawRows.length,
    matchedCount,
    nextPageUrl,
  };
}

function cheerioNodeToMarkdown(
  $: cheerio.CheerioAPI,
  node: AnyNode,
  baseUrl: string,
  listDepth = 0
): string {
  if (!node) return '';
  if (node.type === 'text') {
    const data = (node as { data?: string }).data || '';
    return data.replace(/[ \t\r\n]+/g, ' ');
  }
  if (node.type !== 'tag') return '';

  const el = node as { tagName?: string; name?: string; children?: AnyNode[] };
  const tag = (el.tagName || el.name || '').toLowerCase();
  if (
    ['script', 'style', 'noscript', 'svg', 'iframe', 'template', 'button', 'form', 'input', 'select'].includes(
      tag
    )
  ) {
    return '';
  }

  const $el = $(node);
  const children = el.children || [];
  const childrenMd = () =>
    children.map((c) => cheerioNodeToMarkdown($, c, baseUrl, listDepth)).join('');

  if (/^h[1-6]$/.test(tag)) {
    const level = Math.max(2, Number(tag.slice(1)));
    const text = childrenMd().trim();
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  }
  if (tag === 'br') return '  \n';
  if (tag === 'hr') return '\n\n---\n\n';
  if (tag === 'p') {
    const text = childrenMd().trim();
    return text ? `\n\n${text}\n\n` : '';
  }
  if (tag === 'strong' || tag === 'b') {
    const text = childrenMd().trim();
    return text ? `**${text}**` : '';
  }
  if (tag === 'em' || tag === 'i') {
    const text = childrenMd().trim();
    return text ? `*${text}*` : '';
  }
  if (tag === 'code') {
    const parentTag = $el.parent().prop('tagName')?.toString().toLowerCase();
    if (parentTag === 'pre') return $el.text() || '';
    const text = ($el.text() || '').trim();
    return text ? `\`${text.replace(/`/g, '\\`')}\`` : '';
  }
  if (tag === 'pre') {
    const codeText = ($el.text() || '').replace(/^\n+|\n+$/g, '');
    return codeText ? `\n\n\`\`\`\n${codeText}\n\`\`\`\n\n` : '';
  }
  if (tag === 'blockquote') {
    const text = childrenMd().trim();
    if (!text) return '';
    return `\n\n${text
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n')}\n\n`;
  }
  if (tag === 'a') {
    const text = childrenMd().trim();
    const rawHref = ($el.attr('href') || '').trim();
    if (!rawHref || rawHref.startsWith('javascript:')) return text;
    let absHref = rawHref;
    try {
      absHref = new URL(rawHref, baseUrl).href;
    } catch {
      // keep raw
    }
    return text ? `[${text}](${absHref})` : '';
  }
  if (tag === 'img') {
    const rawSrc = ($el.attr('src') || $el.attr('data-src') || '').trim();
    if (!rawSrc || rawSrc.startsWith('data:')) return '';
    let absSrc = rawSrc;
    try {
      absSrc = new URL(rawSrc, baseUrl).href;
    } catch {
      // keep raw
    }
    const alt = ($el.attr('alt') || '配图').replace(/[[\]]/g, '').trim() || '配图';
    return `\n\n![${alt}](${absSrc})\n\n`;
  }
  if (tag === 'ul' || tag === 'ol') {
    const lines: string[] = [];
    $el.children('li').each((idx, li) => {
      const prefix = tag === 'ol' ? `${idx + 1}. ` : '- ';
      const indent = '  '.repeat(listDepth);
      const liChildren = (li as { children?: AnyNode[] }).children || [];
      const content = liChildren
        .map((c) => cheerioNodeToMarkdown($, c, baseUrl, listDepth + 1))
        .join('')
        .replace(/\n{2,}/g, '\n')
        .trim();
      if (content) lines.push(`${indent}${prefix}${content}`);
    });
    return lines.length ? `\n\n${lines.join('\n')}\n\n` : '';
  }
  if (tag === 'table') {
    const matrix: string[][] = [];
    $el.find('tr').each((_i, tr) => {
      const cells: string[] = [];
      $(tr)
        .find('th, td')
        .each((_j, cell) => {
          cells.push($(cell).text().replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
        });
      if (cells.length > 0) matrix.push(cells);
    });
    if (matrix.length === 0) return '';
    const colCount = Math.max(...matrix.map((r) => r.length));
    const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] || '');
    const header = `| ${pad(matrix[0]).join(' | ')} |`;
    const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
    const body = matrix.slice(1).map((r) => `| ${pad(r).join(' | ')} |`);
    return `\n\n${[header, sep, ...body].join('\n')}\n\n`;
  }
  if (['div', 'section', 'article', 'main', 'figure', 'figcaption'].includes(tag)) {
    const text = childrenMd().trim();
    return text ? `\n${text}\n` : '';
  }
  return childrenMd();
}

function cleanSummaryText(rawText: string): string {
  return String(rawText || '')
    .replace(/^(?:AI\s*摘要|AI\s*总结|智能摘要|文章摘要|内容摘要|核心要点|摘要)\s*[:：]?\s*/i, '')
    .replace(/\s*(?:展开全文|展开摘要|展开|收起|折叠|阅读全文|查看完整摘要|\.\.\.\s*展开)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure declarative Cheerio detail article extractor (mirrors browserEngine.extractDetailArticle).
 */
export function extractDetailFromHtml(
  html: string,
  baseUrl: string,
  rule?: PluginDetailRule['extract'],
  wantSummary = false
): FastDetailExtractResult {
  const $ = cheerio.load(html);

  const safeFirst = (sel?: string): cheerio.Cheerio<AnyNode> | null => {
    if (!sel || !sel.trim()) return null;
    try {
      const found = $(sel.trim()).first();
      return found.length > 0 ? found : null;
    } catch {
      return null;
    }
  };

  const extractCleanMarkdown = (
    $el: cheerio.Cheerio<AnyNode>,
    extraRemovals?: string[]
  ): { markdown: string; plainLength: number } => {
    const $clone = $el.clone();
    const removals = DEFAULT_NOISE_SELECTORS.concat(
      Array.isArray(extraRemovals) ? extraRemovals : []
    );
    for (const sel of removals) {
      if (!sel || typeof sel !== 'string') continue;
      try {
        $clone.find(sel).remove();
      } catch {
        // Ignore browser-only selectors
      }
    }
    const rawNode = $clone.get(0);
    if (!rawNode) return { markdown: '', plainLength: 0 };
    const markdown = cheerioNodeToMarkdown($, rawNode, baseUrl)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const plainLength = ($clone.text() || '').replace(/\s+/g, '').length;
    return { markdown, plainLength };
  };

  // 1. Primary extraction via rule.contentSelector
  let chosenResult = { markdown: '', plainLength: 0 };
  if (rule?.contentSelector?.trim()) {
    const $matched = safeFirst(rule.contentSelector);
    if ($matched) {
      chosenResult = extractCleanMarkdown($matched, rule.removeSelectors);
    }
  }

  // 2. Smart readability fallback if missing or too short (< 60 chars)
  if (chosenResult.plainLength < 60) {
    const semanticSelectors = [
      '[itemprop="articleBody"]',
      '[class*="article-body"]',
      '[class*="article_body"]',
      '[class*="article-content"]',
      '[class*="article_content"]',
      '[class*="story-body"]',
      '[class*="post-content"]',
      '[class*="post_body"]',
      '[class*="entry-content"]',
      '[class*="detail-content"]',
      '[class*="cententWrap"]',
      '[class*="contentWrap"]',
      '[class*="news_txt"]',
      '.rich_media_content',
      '.markdown-body',
      'main article',
      'article',
    ];
    const broadMainSelectors = [
      'main',
      '[role="main"]',
      '#content',
      '.content',
      '[class*="articlecontent"]',
      '[id*="article"]',
    ];

    let bestRes = chosenResult;
    let bestScore = chosenResult.plainLength;

    for (const sel of semanticSelectors) {
      let nodes: cheerio.Cheerio<AnyNode>;
      try {
        nodes = $(sel);
      } catch {
        continue;
      }
      nodes.each((_idx, el) => {
        const $node = $(el);
        const res = extractCleanMarkdown($node, rule?.removeSelectors);
        if (res.plainLength < 40) return;
        let pTextLen = 0;
        $node.find('p').each((_j, p) => {
          pTextLen += $(p).text().trim().length;
        });
        let linkLen = 0;
        $node.find('a').each((_j, a) => {
          linkLen += $(a).text().trim().length;
        });
        const linkRatio = linkLen / Math.max(1, res.plainLength);
        const score = (pTextLen * 1.4 + res.plainLength * 0.6) * Math.max(0.2, 1 - linkRatio);
        if (score > bestScore) {
          bestScore = score;
          bestRes = res;
        }
      });
      if (bestRes.plainLength >= 200) break;
    }

    // Paragraph-density parent scoring fallback
    if (bestRes.plainLength < 120) {
      const parentScores = new Map<AnyNode, number>();
      $('p').each((_i, p) => {
        const $p = $(p);
        if ($p.closest('nav, header, footer, aside').length > 0) return;
        const pLen = $p.text().trim().length;
        if (pLen < 20) return;
        let $anc = $p.parent();
        for (let depth = 0; depth < 3 && $anc.length > 0; depth++) {
          const ancNode = $anc.get(0);
          const tag = $anc.prop('tagName')?.toString().toLowerCase();
          if (!ancNode || tag === 'body' || tag === 'html') break;
          const weight = depth === 0 ? 1.0 : depth === 1 ? 0.75 : 0.45;
          parentScores.set(ancNode, (parentScores.get(ancNode) || 0) + pLen * weight);
          $anc = $anc.parent();
        }
      });

      let topNode: AnyNode | null = null;
      let topScore = 0;
      for (const [el, sc] of parentScores.entries()) {
        const $el = $(el);
        let linkLen = 0;
        $el.find('a').each((_j, a) => {
          linkLen += $(a).text().trim().length;
        });
        const totalLen = Math.max(1, $el.text().trim().length);
        if (linkLen / totalLen > 0.45) continue;
        if (sc > topScore) {
          topScore = sc;
          topNode = el;
        }
      }
      if (topNode) {
        const res = extractCleanMarkdown($(topNode), rule?.removeSelectors);
        if (res.plainLength > bestRes.plainLength) {
          bestRes = res;
        }
      }
    }

    if (bestRes.plainLength < 120) {
      for (const sel of broadMainSelectors) {
        try {
          $(sel).each((_idx, el) => {
            const res = extractCleanMarkdown($(el), rule?.removeSelectors);
            if (res.plainLength > bestRes.plainLength) {
              bestRes = res;
            }
          });
        } catch {
          // Ignore selector error
        }
      }
    }

    if (bestRes.plainLength >= chosenResult.plainLength) {
      chosenResult = bestRes;
    }
  }

  // 3. Metadata extraction
  const $titleEl = safeFirst(rule?.titleSelector) || $('article h1, main h1, h1').first();
  const ogTitle = $('meta[property="og:title"]').attr('content') || '';
  const title = ($titleEl.text() || ogTitle || $('title').text() || '')
    .replace(/\s+/g, ' ')
    .trim();

  const $authorEl =
    safeFirst(rule?.authorSelector) ||
    $('[rel="author"], [itemprop="author"], [class*="byline"], [class*="author-name"]').first();
  const metaAuthor = $('meta[name="author"]').attr('content') || '';
  let author = ($authorEl.text() || metaAuthor || '').replace(/\s+/g, ' ').trim();
  if (author.length > 80) author = '';

  const $dateEl =
    safeFirst(rule?.dateSelector) ||
    $('time[datetime], [itemprop="datePublished"], time, [class*="publish-time"], [class*="article-date"]').first();

  // Mine JSON-LD datePublished / dateCreated / uploadDate
  let jsonLdDate = '';
  $('script[type="application/ld+json"]').each((_i, el) => {
    if (jsonLdDate) return false;
    try {
      const txt = $(el).text();
      if (!txt) return;
      const m = txt.match(/"(?:datePublished|dateCreated|uploadDate|publishDate)"\s*:\s*"([^"]{6,40})"/i);
      if (m && m[1]) jsonLdDate = m[1].trim();
    } catch {
      // Ignore malformed JSON-LD
    }
    return;
  });

  // Mine extended <meta> timestamp tags (prioritize ISO/full timestamps)
  const metaDateSelectors = [
    'meta[property="article:published_time"]',
    'meta[property="og:release_date"]',
    'meta[name="pubdate"]',
    'meta[name="publishdate"]',
    'meta[name="PublishDate"]',
    'meta[name="publish_date"]',
    'meta[name="weibo:article:create_at"]',
    'meta[name="DC.date.issued"]',
    'meta[name="date"]',
    'meta[itemprop="datePublished"]',
  ];
  let metaDate = '';
  for (const ms of metaDateSelectors) {
    const val = $(ms).attr('content')?.trim();
    if (val) {
      metaDate = val;
      break;
    }
  }

  // Also scan article header text (first 1200 chars of body) for explicit full Chinese/ISO timestamps or labeled dates
  let headerClockDate = '';
  const bodyHead = ($('article, main, #content, body').first().text() || '').replace(/\s+/g, ' ').slice(0, 1200);
  const fullTsMatch = bodyHead.match(
    /(?:19|20)\d{2}\s*[-/.年]\s*(?:1[0-2]|0?[1-9])\s*[-/.月]\s*(?:3[01]|[12]\d|0?[1-9])\s*日?\s+\d{1,2}:\d{2}(?::\d{2})?/
  );
  if (fullTsMatch) {
    headerClockDate = fullTsMatch[0];
  } else {
    const labeledDateMatch = bodyHead.match(
      /(?:发布时间|发表时间|发稿时间|发布日期|Published(?:\s+On)?|Posted(?:\s+On)?)\s*[:：]\s*((?:19|20)\d{2}\s*[-/.年]\s*(?:1[0-2]|0?[1-9])\s*[-/.月]\s*(?:3[01]|[12]\d|0?[1-9])\s*日?)/i
    );
    if (labeledDateMatch) {
      headerClockDate = labeledDateMatch[1];
    }
  }

  // Pick highest-precision normalized timestamp across explicit rule, JSON-LD, <meta>, <time datetime>, element text, header clock & URL!
  const dateCandidates = [
    rule?.dateSelector ? $dateEl?.attr('datetime') : '',
    rule?.dateSelector ? $dateEl?.text() : '',
    jsonLdDate,
    metaDate,
    $dateEl?.attr('datetime'),
    $dateEl?.text(),
    headerClockDate,
  ].filter((v): v is string => Boolean(v && v.trim() && v.trim().length <= 80));

  let bestDate = pickHigherPrecisionDate({ url: baseUrl });
  for (const cand of dateCandidates) {
    const res = pickHigherPrecisionDate({ existing: bestDate.formatted, incoming: cand, url: baseUrl });
    if (res.precision > bestDate.precision || (res.precision === bestDate.precision && !bestDate.formatted)) {
      bestDate = res;
    }
  }
  const publishedAt = bestDate.formatted || (dateCandidates[0] ? normalizeDateTime(dateCandidates[0]).formatted : '');

  // Extra fields
  const extraFields: Record<string, string> = {};
  if (rule && Array.isArray(rule.extraFields)) {
    for (const field of rule.extraFields) {
      if (!field || !field.key || !field.selector) continue;
      const $target = safeFirst(field.selector);
      if ($target) {
        extraFields[field.key] = applyTransform(
          readCheerioAttr($target, field.attr),
          field.transform,
          baseUrl
        );
      }
    }
  }

  // 4. Dedicated summary extraction (rule.summarySelector -> AI摘要 container -> lead sentence fallback)
  let summary = '';
  if (rule?.summarySelector?.trim()) {
    const $sumEl = safeFirst(rule.summarySelector);
    if ($sumEl) {
      const $clone = $sumEl.clone();
      $clone.find('button, [role="button"], script, style, svg').remove();
      const candidate = cleanSummaryText($clone.text());
      if (candidate.length >= 12) {
        summary = candidate.slice(0, 600);
      }
    }
  }

  if (!summary) {
    const summarySelectors = [
      '[class*="ai-summary"]',
      '[class*="aisummary"]',
      '[class*="article-summary"]',
      '[class*="story-summary"]',
      '[class*="news-summary"]',
      '[class*="summary-content"]',
      '[class*="summary-box"]',
      '[class*="abstract"]',
      '[class*="digest"]',
      '[data-testid*="summary"]',
    ];
    for (const sSel of summarySelectors) {
      const $el = safeFirst(sSel);
      if (!$el) continue;
      const $clone = $el.clone();
      $clone.find('button, [role="button"], script, style, svg').remove();
      const txt = cleanSummaryText($clone.text());
      if (txt.length >= 12 && txt.length <= 900) {
        summary = txt.slice(0, 600);
        break;
      }
    }
  }

  if (!summary) {
    $('div, section, aside, p, span, h2, h3, h4').each((_i, node) => {
      if (summary) return false;
      const $node = $(node);
      const directTxt = $node.text().trim();
      if (directTxt.length < 2 || directTxt.length > 18) return;
      if (!/^(?:AI\s*摘要|AI\s*总结|智能摘要|文章摘要|内容摘要|核心要点)$/i.test(directTxt)) {
        return;
      }
      let $box = $node.parent();
      for (let d = 0; d < 3 && $box.length > 0; d++) {
        const tag = $box.prop('tagName')?.toString().toLowerCase();
        if (tag === 'body' || tag === 'html') break;
        const $clone = $box.clone();
        $clone.find('button, [role="button"], script, style, svg').remove();
        const txt = cleanSummaryText($clone.text());
        if (txt.length >= 20 && txt.length <= 900) {
          summary = txt.slice(0, 600);
          return false;
        }
        $box = $box.parent();
      }
      return;
    });
  }

  if (!summary && (wantSummary || Boolean(rule?.summarySelector)) && chosenResult.markdown) {
    const plainBody = chosenResult.markdown
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^[#>*\-\d.\s]+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plainBody) {
      const sentences = plainBody.match(/[^。！？.!?]+[。！？.!?]?/g) || [plainBody];
      let lead = '';
      for (const s of sentences) {
        if ((lead + s).length > 165 && lead.length >= 45) break;
        lead += s;
        if (lead.length >= 110) break;
      }
      summary = (lead || plainBody.slice(0, 140)).trim();
    }
  }

  // 5. Gentle paywall detection
  const paywallKeywords = [
    '订户专享',
    '订阅早报',
    '成为订户',
    '继续阅读全文',
    '订户限定',
    '会员专享',
    '付费阅读',
    '订阅解锁',
    '登录后阅读全文',
    'Subscribe to read',
    'Subscribe to continue',
    'Subscriber-only',
    'Members only',
  ];
  const bodySample = ($('body').text() || '').slice(0, 5000).toLowerCase();
  const hasPaywallKeyword = paywallKeywords.some((kw) => bodySample.includes(kw.toLowerCase()));
  const paywallHint = Boolean(hasPaywallKeyword && chosenResult.plainLength < 650);
  const paywallNotice = paywallHint
    ? '（注：该篇可能为订阅/登录专享内容，可在左侧浏览区登录后重试）'
    : undefined;

  let finalContent = chosenResult.markdown;
  if (paywallNotice) {
    finalContent = finalContent ? `${finalContent}\n\n${paywallNotice}` : paywallNotice;
  }

  return {
    title,
    author: author || undefined,
    publishedAt: publishedAt || undefined,
    summary: summary || undefined,
    content: finalContent,
    markdown: finalContent,
    plainLength: chosenResult.plainLength,
    extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
    paywallHint,
    paywallNotice,
  };
}

/**
 * 1-Second Auto-Benchmark Tiering:
 * Probes list (and optional detail sample) via L1 HTTP+Cheerio in parallel (capped at ~3.8s total)
 * to classify `tier` & `detailTier` as `http_fast` vs `browser_real`.
 */
export async function benchmarkPluginTier(
  params: BenchmarkPluginTierParams
): Promise<PluginExecutionProfile> {
  const perReqTimeout = Math.min(3600, Math.max(1500, params.timeoutMs ?? 3500));
  const listProbeUrl = normalizeTargetUrl(params.resolvedListUrl || params.targetUrl);
  const wantSummary = Boolean(
    params.detail?.wantSummary || params.detail?.extract?.summarySelector
  );

  // Probe list and detail in parallel for ~0.5-1.2s total benchmark latency
  const listProbePromise = (async (): Promise<{
    tier: PluginExecutionTier;
    latencyMs: number;
    count: number;
    reason?: string;
  }> => {
    if (!listProbeUrl) {
      return { tier: 'browser_real', latencyMs: 0, count: 0, reason: '缺少列表网址' };
    }
    // Multi-page infinite scroll requires real browser scrolling
    if (
      params.extract.pageType === 'list' &&
      params.pagination?.type === 'scroll' &&
      (params.pagination.maxPages || 1) > 1
    ) {
      return { tier: 'browser_real', latencyMs: 0, count: 0, reason: '多页无限滚动需真实浏览器' };
    }

    const res = await fetchHtmlWithSession(listProbeUrl, perReqTimeout, params.userAgent);
    if (!res.ok) {
      return {
        tier: 'browser_real',
        latencyMs: res.latencyMs,
        count: 0,
        reason: res.blockedReason || '动态渲染或受限',
      };
    }

    if (params.extract.pageType === 'article') {
      if (params.extract.comments?.enabled) {
        return {
          tier: 'browser_real',
          latencyMs: res.latencyMs,
          count: 1,
          reason: '含评论区懒加载与展开交互需真实浏览器',
        };
      }
      const art = extractDetailFromHtml(
        res.html,
        res.finalUrl,
        {
          titleSelector: params.extract.titleSelector,
          authorSelector: params.extract.authorSelector,
          dateSelector: params.extract.dateSelector,
          summarySelector: params.extract.summarySelector,
          contentSelector: params.extract.contentSelector,
          removeSelectors: params.extract.removeSelectors,
        },
        Boolean(params.extract.summarySelector)
      );
      if (art.plainLength >= 150) {
        return { tier: 'http_fast', latencyMs: res.latencyMs, count: 1 };
      }
      return {
        tier: 'browser_real',
        latencyMs: res.latencyMs,
        count: 0,
        reason: '正文依赖前端动态渲染',
      };
    }

    const listRes = extractListFromHtml(res.html, res.finalUrl, params.extract, params.pagination);
    const minRequired = Math.max(2, Math.floor(Math.max(1, params.browserRowCount) * 0.6));
    if (listRes.rows.length >= minRequired) {
      return {
        tier: 'http_fast',
        latencyMs: res.latencyMs,
        count: listRes.rows.length,
      };
    }
    return {
      tier: 'browser_real',
      latencyMs: res.latencyMs,
      count: listRes.rows.length,
      reason: `动态渲染或筛选差异（L1 命中 ${listRes.rows.length}/${params.browserRowCount} 条）`,
    };
  })();

  const detailProbePromise = (async (): Promise<{
    tier?: PluginExecutionTier;
    latencyMs: number;
    plainLength: number;
    reason?: string;
  }> => {
    if (!params.detail?.enabled || !params.sampleDetailUrl) {
      return { tier: undefined, latencyMs: 0, plainLength: 0 };
    }
    if (params.detail.wantComments || params.detail.extract?.comments?.enabled) {
      return {
        tier: 'browser_real',
        latencyMs: 0,
        plainLength: params.browserDetailPlainLen || 0,
        reason: '含评论区懒加载与展开交互需真实浏览器',
      };
    }
    const res = await fetchHtmlWithSession(
      params.sampleDetailUrl,
      perReqTimeout,
      params.userAgent
    );
    if (!res.ok) {
      return {
        tier: 'browser_real',
        latencyMs: res.latencyMs,
        plainLength: 0,
        reason: res.blockedReason || '详情页受限',
      };
    }

    const det = extractDetailFromHtml(
      res.html,
      res.finalUrl,
      params.detail.extract,
      wantSummary
    );
    const minPlain = Math.min(
      450,
      Math.max(
        150,
        params.browserDetailPlainLen ? Math.floor(params.browserDetailPlainLen * 0.55) : 150
      )
    );
    const summaryOk = !wantSummary || Boolean(det.summary && det.summary.length >= 15);
    if (det.plainLength >= minPlain && summaryOk) {
      return {
        tier: 'http_fast',
        latencyMs: res.latencyMs,
        plainLength: det.plainLength,
      };
    }
    return {
      tier: 'browser_real',
      latencyMs: res.latencyMs,
      plainLength: det.plainLength,
      reason: !summaryOk ? '摘要需点击展开渲染' : `正文需动态渲染（L1 仅 ${det.plainLength} 字）`,
    };
  })();

  const [listOutcome, detailOutcome] = await Promise.all([
    listProbePromise,
    detailProbePromise,
  ]);

  const listPart =
    listOutcome.tier === 'http_fast'
      ? `列表 L1 极速（${listOutcome.latencyMs}ms 命中 ${listOutcome.count} 条）`
      : `列表需 L3 真实浏览器（${listOutcome.reason || '动态渲染'}）`;

  let detailPart = '';
  if (detailOutcome.tier) {
    const sec = Math.max(0.1, detailOutcome.latencyMs / 1000).toFixed(1);
    detailPart =
      detailOutcome.tier === 'http_fast'
        ? `，详情正文 L1 极速（~${sec}s/篇）`
        : `，详情正文需 L3 真实浏览器（${detailOutcome.reason || '动态渲染'}）`;
  }

  return {
    tier: listOutcome.tier,
    ...(detailOutcome.tier ? { detailTier: detailOutcome.tier } : {}),
    ...(params.resolvedListUrl ? { resolvedListUrl: params.resolvedListUrl } : {}),
    autoEscalateToBrowser: true,
    benchmarkedAt: new Date().toISOString(),
    benchmarkNote: `自动定级：${listPart}${detailPart}`,
  };
}
