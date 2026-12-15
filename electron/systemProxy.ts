import { execFileSync } from 'node:child_process';

export interface ParsedSystemProxy {
  httpProxy?: string;
  httpsProxy?: string;
  socksProxy?: string;
  pacUrl?: string;
  bypassList: string[];
}

const PROXY_CACHE_TTL_MS = 15_000;

let cachedOsProxy: { checkedAt: number; parsed: ParsedSystemProxy } = {
  checkedAt: 0,
  parsed: { bypassList: [] },
};

function stripWrappingQuotes(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function normalizeProxyEndpoint(
  rawHost: string,
  rawPort?: string | number,
  defaultScheme: 'http' | 'https' | 'socks5' = 'http'
): string | undefined {
  const hostClean = stripWrappingQuotes(rawHost || '').replace(/\/+$/, '');
  if (!hostClean) return undefined;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(hostClean)) {
    try {
      const u = new URL(hostClean);
      if (!u.hostname) return undefined;
      if (!u.port && rawPort !== undefined && rawPort !== '') {
        const portNum = Number(rawPort);
        if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
          u.port = String(portNum);
        }
      }
      return u.toString().replace(/\/+$/, '');
    } catch {
      return undefined;
    }
  }

  let hostPart = hostClean;
  let portPart =
    rawPort !== undefined && rawPort !== '' ? String(rawPort).trim() : '';

  // Handle host:port when rawPort wasn't passed separately (avoid splitting bare IPv6 like ::1)
  if (!portPart) {
    if (hostPart.startsWith('[')) {
      const m = /^(\[[^\]]+\])(?::(\d+))?$/.exec(hostPart);
      if (!m) return undefined;
      hostPart = m[1];
      portPart = m[2] || '';
    } else {
      const colonCount = (hostPart.match(/:/g) || []).length;
      if (colonCount === 1) {
        const idx = hostPart.lastIndexOf(':');
        portPart = hostPart.slice(idx + 1).trim();
        hostPart = hostPart.slice(0, idx).trim();
      } else if (colonCount > 1) {
        hostPart = `[${hostPart}]`;
      }
    }
  } else if (hostPart.includes(':') && !hostPart.startsWith('[')) {
    hostPart = `[${hostPart}]`;
  }

  if (!hostPart) return undefined;
  if (portPart) {
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
      return undefined;
    }
    return `${defaultScheme}://${hostPart}:${portNum}`;
  }
  return `${defaultScheme}://${hostPart}`;
}

export function isFetchSupportedProxy(proxyUrl?: string): boolean {
  if (!proxyUrl) return false;
  return /^https?:\/\//i.test(proxyUrl.trim());
}

function splitBypassEntries(raw: string): string[] {
  return (raw || '')
    .split(/[;,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Pure parser for macOS `scutil --proxy` output.
 * Supports HTTP/HTTPS/SOCKS, PAC metadata, and both multi-line & comma-delimited `ExceptionsList`.
 */
export function parseMacScutilProxy(output: string): ParsedSystemProxy {
  const result: ParsedSystemProxy = { bypassList: [] };
  if (!output || !output.trim()) return result;

  const lines = output.split(/\r?\n/);
  const kv = new Map<string, string>();
  const bypassEntries: string[] = [];
  let inExceptionsArray = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (inExceptionsArray) {
      if (line === '}' || line.startsWith('}')) {
        inExceptionsArray = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch?.[1]) {
        bypassEntries.push(...splitBypassEntries(itemMatch[1]));
      }
      continue;
    }

    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptionsArray = true;
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kvMatch) {
      kv.set(kvMatch[1], kvMatch[2].trim());
    }
  }

  if (kv.get('HTTPEnable') === '1') {
    result.httpProxy = normalizeProxyEndpoint(
      kv.get('HTTPProxy') || '',
      kv.get('HTTPPort'),
      'http'
    );
  }
  if (kv.get('HTTPSEnable') === '1') {
    result.httpsProxy = normalizeProxyEndpoint(
      kv.get('HTTPSProxy') || '',
      kv.get('HTTPSPort'),
      'http'
    );
  }
  if (kv.get('SOCKSEnable') === '1') {
    result.socksProxy = normalizeProxyEndpoint(
      kv.get('SOCKSProxy') || '',
      kv.get('SOCKSPort'),
      'socks5'
    );
  }
  if (kv.get('ProxyAutoConfigEnable') === '1') {
    const pac = kv.get('ProxyAutoConfigURLString')?.trim();
    if (pac) result.pacUrl = pac;
  }

  result.bypassList = Array.from(new Set(bypassEntries));
  return result;
}

/**
 * Pure parser for Windows `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"`.
 * Handles `ProxyEnable`, single & per-protocol `ProxyServer` (`http=...;https=...;socks=...`), and `ProxyOverride`.
 */
export function parseWindowsRegistryProxy(output: string): ParsedSystemProxy {
  const result: ParsedSystemProxy = { bypassList: [] };
  if (!output || !output.trim()) return result;

  const enabledMatch = output.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  const enabled = enabledMatch ? Number.parseInt(enabledMatch[1], 16) === 1 : false;
  if (!enabled) {
    return result;
  }

  const serverMatch = output.match(/ProxyServer\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);
  const overrideMatch = output.match(/ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);
  const pacMatch = output.match(/AutoConfigURL\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);

  if (overrideMatch?.[1]) {
    result.bypassList = Array.from(new Set(splitBypassEntries(overrideMatch[1])));
  }
  if (pacMatch?.[1]?.trim()) {
    result.pacUrl = pacMatch[1].trim();
  }

  const rawServer = serverMatch?.[1]?.trim() || '';
  if (!rawServer) return result;

  if (rawServer.includes('=')) {
    const pairs = rawServer
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const proto = pair.slice(0, eqIdx).trim().toLowerCase();
      const addr = pair.slice(eqIdx + 1).trim();
      if (!addr) continue;
      if (proto === 'http') {
        result.httpProxy = normalizeProxyEndpoint(addr, undefined, 'http');
      } else if (proto === 'https') {
        result.httpsProxy = normalizeProxyEndpoint(addr, undefined, 'http');
      } else if (proto === 'socks' || proto === 'socks5' || proto === 'socks4') {
        result.socksProxy = normalizeProxyEndpoint(addr, undefined, 'socks5');
      }
    }
  } else {
    const schemeLower = rawServer.toLowerCase();
    if (/^socks\d*:\/\//.test(schemeLower)) {
      result.socksProxy = normalizeProxyEndpoint(rawServer, undefined, 'socks5');
    } else {
      const normalized = normalizeProxyEndpoint(rawServer, undefined, 'http');
      result.httpProxy = normalized;
      result.httpsProxy = normalized;
    }
  }

  return result;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function matchIpv4Cidr(hostname: string, pattern: string): boolean {
  const slashIdx = pattern.indexOf('/');
  if (slashIdx <= 0) return false;
  const hostIp = parseIpv4ToUint32(hostname);
  if (hostIp === null) return false;

  const baseRaw = pattern.slice(0, slashIdx).trim();
  const prefixLen = Number(pattern.slice(slashIdx + 1).trim());
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return false;

  // Support macOS shorthand CIDRs like "169.254/16" or "127/8"
  const octets = baseRaw.split('.');
  if (octets.length < 1 || octets.length > 4) return false;
  while (octets.length < 4) octets.push('0');
  const netIp = parseIpv4ToUint32(octets.join('.'));
  if (netIp === null) return false;

  if (prefixLen === 0) return true;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return (hostIp & mask) === (netIp & mask);
}

function isAlwaysBypassedHost(rawHost: string): boolean {
  const host = (rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '127.0.0.1' ||
    host.endsWith('.local')
  ) {
    return true;
  }
  // Entire 127.0.0.0/8 loopback block
  if (matchIpv4Cidr(host, '127.0.0.0/8')) {
    return true;
  }
  return false;
}

function globToRegExp(glob: string): RegExp | null {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i');
  } catch {
    return null;
  }
}

/**
 * Checks if `hostname` (and optional `port`) should bypass proxy based on built-in loopback rules
 * plus macOS `ExceptionsList` / Windows `ProxyOverride` / `NO_PROXY` entries.
 */
export function matchesProxyBypass(
  rawHostname: string,
  bypassList: string[],
  port?: string
): boolean {
  const hostname = (rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (isAlwaysBypassedHost(hostname)) return true;

  for (const rawEntry of bypassList) {
    let pat = (rawEntry || '').trim().toLowerCase();
    if (!pat) continue;
    if (pat === '*') return true;
    if (pat === '<local>') {
      if (!hostname.includes('.')) return true;
      continue;
    }

    // Strip optional scheme & path from patterns like "http://intranet.corp/*"
    pat = pat.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slashForPath = pat.indexOf('/');
    const looksLikeCidr = /^\d+(?:\.\d+){0,3}\/\d{1,2}$/.test(pat);
    if (!looksLikeCidr && slashForPath >= 0) {
      pat = pat.slice(0, slashForPath);
    }

    // Optional :port suffix check (skip IPv6 bracket handling carefully)
    let patPort = '';
    if (pat.startsWith('[')) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(pat);
      if (m) {
        pat = m[1];
        patPort = m[2] || '';
      }
    } else if (!looksLikeCidr) {
      const colonIdx = pat.lastIndexOf(':');
      if (colonIdx > 0 && /^\d+$/.test(pat.slice(colonIdx + 1))) {
        patPort = pat.slice(colonIdx + 1);
        pat = pat.slice(0, colonIdx);
      }
    }
    if (patPort && port && patPort !== port) {
      continue;
    }
    if (!pat) continue;

    if (looksLikeCidr) {
      if (matchIpv4Cidr(hostname, pat)) return true;
      continue;
    }

    if (pat.startsWith('.')) {
      const bare = pat.slice(1);
      if (bare && (hostname === bare || hostname.endsWith(`.${bare}`))) return true;
      continue;
    }

    if (pat.startsWith('*.') && !pat.slice(2).includes('*')) {
      const bare = pat.slice(2);
      if (bare && (hostname === bare || hostname.endsWith(`.${bare}`))) return true;
      continue;
    }

    if (pat.includes('*')) {
      const re = globToRegExp(pat);
      if (re && re.test(hostname)) return true;
      continue;
    }

    if (hostname === pat || hostname.endsWith(`.${pat}`)) {
      return true;
    }
  }

  return false;
}

function readOsSystemProxy(forceRefresh = false): ParsedSystemProxy {
  const now = Date.now();
  if (!forceRefresh && now - cachedOsProxy.checkedAt <= PROXY_CACHE_TTL_MS) {
    return cachedOsProxy.parsed;
  }

  let parsed: ParsedSystemProxy = { bypassList: [] };
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf-8',
        timeout: 1500,
      });
      parsed = parseMacScutilProxy(out);
    } else if (process.platform === 'win32') {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf-8', timeout: 1500, windowsHide: true }
      );
      parsed = parseWindowsRegistryProxy(out);
    }
  } catch {
    parsed = { bypassList: [] };
  }

  cachedOsProxy = { checkedAt: now, parsed };
  return parsed;
}

export function clearSystemProxyCache(): void {
  cachedOsProxy = { checkedAt: 0, parsed: { bypassList: [] } };
}

function resolveEnvProxy(protocol: 'http:' | 'https:'): string | undefined {
  const candidates =
    protocol === 'https:'
      ? [
          process.env.HTTPS_PROXY,
          process.env.https_proxy,
          process.env.HTTP_PROXY,
          process.env.http_proxy,
          process.env.ALL_PROXY,
          process.env.all_proxy,
        ]
      : [
          process.env.HTTP_PROXY,
          process.env.http_proxy,
          process.env.HTTPS_PROXY,
          process.env.https_proxy,
          process.env.ALL_PROXY,
          process.env.all_proxy,
        ];

  for (const raw of candidates) {
    const trimmed = (raw || '').trim();
    if (!trimmed) continue;
    const normalized = normalizeProxyEndpoint(trimmed, undefined, 'http');
    if (normalized && isFetchSupportedProxy(normalized)) {
      return normalized;
    }
  }
  return undefined;
}

/**
 * Resolves the effective HTTP/HTTPS proxy URL for a given target URL across macOS (`scutil --proxy`),
 * Windows Registry (`Internet Settings`), and `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` env vars.
 * Returns `undefined` when direct connection should be used (loopback, bypass match, or no proxy).
 */
export function resolveSystemProxy(
  targetUrl: string,
  options?: { forceRefresh?: boolean }
): string | undefined {
  let urlObj: URL;
  try {
    urlObj = new URL(targetUrl);
  } catch {
    return undefined;
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return undefined;
  }

  const hostname = urlObj.hostname.toLowerCase();
  const port = urlObj.port || (urlObj.protocol === 'https:' ? '443' : '80');

  if (isAlwaysBypassedHost(hostname)) {
    return undefined;
  }

  // Respect NO_PROXY / no_proxy environment bypasses first
  const envNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (envNoProxy && matchesProxyBypass(hostname, splitBypassEntries(envNoProxy), port)) {
    return undefined;
  }

  // 1. OS System Proxy (macOS scutil --proxy / Windows Registry)
  const osProxy = readOsSystemProxy(Boolean(options?.forceRefresh));
  const osChosen =
    urlObj.protocol === 'https:'
      ? osProxy.httpsProxy || osProxy.httpProxy
      : osProxy.httpProxy || osProxy.httpsProxy;

  if (osChosen && isFetchSupportedProxy(osChosen)) {
    if (matchesProxyBypass(hostname, osProxy.bypassList, port)) {
      return undefined;
    }
    return osChosen;
  }

  // 2. Fallback to HTTPS_PROXY / HTTP_PROXY / ALL_PROXY env vars
  return resolveEnvProxy(urlObj.protocol);
}

function isNetworkConnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Unable to connect|ECONNREFUSED|ConnectionRefused|FailedToOpenSocket|ECONNRESET|ConnectionClosed|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|ProxyConnectionError|UnsupportedProxyProtocol|socket/i.test(
    msg
  );
}

function isProxyRefusedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Unable to connect|ECONNREFUSED|ConnectionRefused|FailedToOpenSocket|ProxyConnectionError|UnsupportedProxyProtocol/i.test(
    msg
  );
}

/**
 * Cross-platform `fetch` wrapper that automatically honors macOS & Windows system proxy settings
 * (plus env fallback), refreshes stale proxy cache once on network errors, and falls back to direct
 * once if a stale local proxy port refuses connections immediately.
 */
export async function fetchWithSystemProxy(
  input: string,
  init?: RequestInit
): Promise<Response> {
  const firstProxy = resolveSystemProxy(input, { forceRefresh: false });
  const startedAt = Date.now();

  const doFetch = (proxyUrl: string | undefined): Promise<Response> => {
    if (proxyUrl) {
      return fetch(input, { ...(init || {}), proxy: proxyUrl } as RequestInit);
    }
    return fetch(input, init);
  };

  try {
    return await doFetch(firstProxy);
  } catch (firstErr) {
    if (init?.signal?.aborted || !isNetworkConnectError(firstErr)) {
      throw firstErr;
    }

    const elapsedMs = Date.now() - startedAt;
    const refreshedProxy = resolveSystemProxy(input, { forceRefresh: true });

    // Case A: OS proxy configuration changed (e.g. user toggled VPN/Clash on or off or changed port)
    if (refreshedProxy !== firstProxy) {
      return await doFetch(refreshedProxy);
    }

    // Case B: Proxy refused connection quickly (e.g. VPN crashed leaving stale port in OS settings) -> try direct once
    if (firstProxy && elapsedMs < 8_000 && isProxyRefusedError(firstErr)) {
      try {
        return await doFetch(undefined);
      } catch {
        throw firstErr;
      }
    }

    throw firstErr;
  }
}
