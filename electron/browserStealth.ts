import { app, type Session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export interface RealChromeProfile {
  fullVersion: string;
  major: string;
  userAgent: string;
  acceptLanguage: string;
  /** Plain comma-separated codes for Electron session.setUserAgent (Chromium auto-appends ;q= weights!) */
  sessionAcceptLanguages: string;
  platform: 'macOS' | 'Windows' | 'Linux';
  platformVersion: string;
  architecture: 'arm' | 'x86';
  bitness: '64' | '32';
  secChUa: string;
  secChUaFullVersion: string;
  secChUaFullVersionList: string;
  secChUaPlatform: string;
  secChUaPlatformVersion: string;
  secChUaArch: string;
  secChUaBitness: string;
  secChUaMobile: string;
  secChUaModel: string;
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
}

const stealthConfiguredSessions = new WeakSet<Session>();
let switchesApplied = false;

export function getRealChromeProfile(): RealChromeProfile {
  const rawChrome = (process.versions?.chrome || '').trim();
  const fullVersion = /^\d+\.\d+\.\d+\.\d+$/.test(rawChrome) ? rawChrome : '156.0.8078.129';
  const major = fullVersion.split('.')[0] || '156';

  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const platform: RealChromeProfile['platform'] = isMac
    ? 'macOS'
    : isWin
      ? 'Windows'
      : 'Linux';
  const platformVersion = isMac ? '15.4.0' : isWin ? '15.0.0' : '6.8.0';
  const architecture: RealChromeProfile['architecture'] =
    process.arch === 'arm64' ? 'arm' : 'x86';
  const bitness: RealChromeProfile['bitness'] =
    process.arch === 'ia32' ? '32' : '64';

  // Modern Chrome reduced User-Agent (freezes minor.build.patch to .0.0.0 since Chrome 110+)
  const uaOsToken = isMac
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : isWin
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  const userAgent = `Mozilla/5.0 (${uaOsToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

  const brands = [
    { brand: 'Not(A:Brand', version: '99' },
    { brand: 'Google Chrome', version: major },
    { brand: 'Chromium', version: major },
  ];
  const fullVersionList = [
    { brand: 'Not(A:Brand', version: '99.0.0.0' },
    { brand: 'Google Chrome', version: fullVersion },
    { brand: 'Chromium', version: fullVersion },
  ];

  const formatBrandList = (list: Array<{ brand: string; version: string }>) =>
    list.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');

  return {
    fullVersion,
    major,
    userAgent,
    acceptLanguage: 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    sessionAcceptLanguages: 'zh-CN,zh,en-US,en',
    platform,
    platformVersion,
    architecture,
    bitness,
    secChUa: formatBrandList(brands),
    secChUaFullVersion: `"${fullVersion}"`,
    secChUaFullVersionList: formatBrandList(fullVersionList),
    secChUaPlatform: `"${platform}"`,
    secChUaPlatformVersion: `"${platformVersion}"`,
    secChUaArch: `"${architecture}"`,
    secChUaBitness: `"${bitness}"`,
    secChUaMobile: '?0',
    secChUaModel: '""',
    brands,
    fullVersionList,
  };
}

/**
 * Must be invoked BEFORE app.whenReady() so Blink disables navigator.webdriver at the C++ engine layer.
 */
export function applyStealthAppSwitches(): void {
  if (switchesApplied) return;
  switchesApplied = true;
  try {
    app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
  } catch {
    // Ignore if invoked outside Electron app lifecycle
  }
}

export function resolveWebStealthPreloadPath(): string | null {
  const candidates = [
    path.join(__dirname, 'web-stealth-preload.cjs'),
    path.resolve(process.cwd(), 'dist-electron', 'web-stealth-preload.cjs'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  canonicalName: string,
  value: string,
  onlyIfPresent = false
): void {
  const lower = canonicalName.toLowerCase();
  let foundKey: string | null = null;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      foundKey = k;
      break;
    }
  }
  if (foundKey) {
    headers[foundKey] = value;
  } else if (!onlyIfPresent) {
    headers[canonicalName] = value;
  }
}

/**
 * Applies real-Chrome Client Hints (Sec-CH-UA*), clean User-Agent, and frame-level main-world stealth preload
 * to an Electron Session (idempotent).
 */
export function applyStealthToSession(ses: Session): RealChromeProfile {
  const profile = getRealChromeProfile();
  if (stealthConfiguredSessions.has(ses)) {
    return profile;
  }
  stealthConfiguredSessions.add(ses);

  try {
    ses.setUserAgent(profile.userAgent, profile.sessionAcceptLanguages);
  } catch {
    // Ignore
  }

  // Register frame-level stealth preload so main frame + ALL iframes inherit main-world consistency patches
  const preloadPath = resolveWebStealthPreloadPath();
  if (preloadPath) {
    try {
      const sesAny = ses as unknown as {
        registerPreloadScript?: (script: {
          type: 'frame' | 'service-worker';
          filePath: string;
          id?: string;
        }) => string;
        getPreloadScripts?: () => Array<{ filePath?: string }>;
        setPreloads?: (preloads: string[]) => void;
        getPreloads?: () => string[];
      };

      if (typeof sesAny.registerPreloadScript === 'function') {
        const existing =
          typeof sesAny.getPreloadScripts === 'function' ? sesAny.getPreloadScripts() : [];
        if (!existing.some((s) => s?.filePath === preloadPath)) {
          sesAny.registerPreloadScript({
            id: 'cuc-robot-web-stealth',
            type: 'frame',
            filePath: preloadPath,
          });
        }
      } else if (typeof sesAny.setPreloads === 'function') {
        const existing = typeof sesAny.getPreloads === 'function' ? sesAny.getPreloads() : [];
        if (!existing.includes(preloadPath)) {
          sesAny.setPreloads([...existing, preloadPath]);
        }
      }
    } catch {
      // Ignore preload registration failure
    }
  }

  // Rewrite network-layer User-Agent & Sec-CH-UA* Client Hints to match genuine desktop Google Chrome
  try {
    ses.webRequest.onBeforeSendHeaders(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => {
        const headers = { ...(details.requestHeaders || {}) };
        setHeaderCaseInsensitive(headers, 'User-Agent', profile.userAgent);

        const isHttps = details.url.startsWith('https://');
        // Always ensure Sec-CH-UA* carries genuine "Google Chrome" brand on HTTPS (never bare "Chromium")
        setHeaderCaseInsensitive(headers, 'sec-ch-ua', profile.secChUa, !isHttps);
        setHeaderCaseInsensitive(headers, 'sec-ch-ua-mobile', profile.secChUaMobile, !isHttps);
        setHeaderCaseInsensitive(headers, 'sec-ch-ua-platform', profile.secChUaPlatform, !isHttps);

        // Rewrite high-entropy Client Hints whenever requested by the server
        setHeaderCaseInsensitive(
          headers,
          'sec-ch-ua-full-version',
          profile.secChUaFullVersion,
          true
        );
        setHeaderCaseInsensitive(
          headers,
          'sec-ch-ua-full-version-list',
          profile.secChUaFullVersionList,
          true
        );
        setHeaderCaseInsensitive(
          headers,
          'sec-ch-ua-platform-version',
          profile.secChUaPlatformVersion,
          true
        );
        setHeaderCaseInsensitive(headers, 'sec-ch-ua-arch', profile.secChUaArch, true);
        setHeaderCaseInsensitive(headers, 'sec-ch-ua-bitness', profile.secChUaBitness, true);
        setHeaderCaseInsensitive(headers, 'sec-ch-ua-model', profile.secChUaModel, true);

        callback({ requestHeaders: headers });
      }
    );
  } catch {
    // Ignore webRequest hook error
  }

  return profile;
}
