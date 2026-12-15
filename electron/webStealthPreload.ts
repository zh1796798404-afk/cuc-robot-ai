import { webFrame } from 'electron';

/**
 * Sandboxed frame preload script registered on USER_PARTITION ONLY (never on the app UI window).
 * Synchronously aligns the webpage's MAIN WORLD fingerprint with genuine desktop Google Chrome
 * before any third-party script runs, keeping contextIsolation: true and sandbox: true intact.
 */
(() => {
  try {
    const href = typeof window !== 'undefined' && window.location ? window.location.href : '';
    if (href && /^(?:file|devtools|chrome-extension):/i.test(href)) {
      return;
    }

    const rawChrome = (process?.versions?.chrome || '').trim();
    const fullVersion = /^\d+\.\d+\.\d+\.\d+$/.test(rawChrome) ? rawChrome : '156.0.8078.129';
    const major = fullVersion.split('.')[0] || '156';
    const isMac = process.platform === 'darwin';
    const isWin = process.platform === 'win32';
    const platform = isMac ? 'macOS' : isWin ? 'Windows' : 'Linux';
    const platformVersion = isMac ? '15.4.0' : isWin ? '15.0.0' : '6.8.0';
    const architecture = process.arch === 'arm64' ? 'arm' : 'x86';
    const bitness = process.arch === 'ia32' ? '32' : '64';

    const cfg = {
      fullVersion,
      major,
      platform,
      platformVersion,
      architecture,
      bitness,
      brands: [
        { brand: 'Not(A:Brand', version: '99' },
        { brand: 'Google Chrome', version: major },
        { brand: 'Chromium', version: major },
      ],
      fullVersionList: [
        { brand: 'Not(A:Brand', version: '99.0.0.0' },
        { brand: 'Google Chrome', version: fullVersion },
        { brand: 'Chromium', version: fullVersion },
      ],
    };

    const mainWorldPatch = `((cfg) => {
      if (window.__cucStealthPatched) return;
      try {
        Object.defineProperty(window, '__cucStealthPatched', {
          value: true,
          enumerable: false,
          configurable: false,
        });
      } catch {}

      const nativeFnStrings = new WeakMap();
      const origToString = Function.prototype.toString;
      const markNative = (fn, name) => {
        if (typeof fn === 'function') {
          nativeFnStrings.set(fn, 'function ' + (name || fn.name || '') + '() { [native code] }');
        }
        return fn;
      };
      try {
        const patchedToString = function toString() {
          if (nativeFnStrings.has(this)) return nativeFnStrings.get(this);
          return origToString.call(this);
        };
        markNative(patchedToString, 'toString');
        Object.defineProperty(Function.prototype, 'toString', {
          value: patchedToString,
          writable: true,
          configurable: true,
        });
      } catch {}

      // 1. navigator.webdriver -> false (align with genuine Chrome)
      try {
        const navProto = Object.getPrototypeOf(navigator);
        const wdGetter = markNative(function webdriver() { return false; }, 'get webdriver');
        Object.defineProperty(navProto, 'webdriver', {
          get: wdGetter,
          enumerable: true,
          configurable: true,
        });
      } catch {}

      // 2. navigator.userAgentData -> align with Sec-CH-UA* HTTP headers (genuine "Google Chrome" brand)
      try {
        const navProto = Object.getPrototypeOf(navigator);
        const getHighEntropyValues = markNative(async function getHighEntropyValues(hints) {
          const out = {
            brands: cfg.brands.map((b) => ({ brand: b.brand, version: b.version })),
            mobile: false,
            platform: cfg.platform,
          };
          const req = Array.isArray(hints) ? hints : [];
          for (const h of req) {
            if (h === 'architecture') out.architecture = cfg.architecture;
            else if (h === 'bitness') out.bitness = cfg.bitness;
            else if (h === 'fullVersionList') {
              out.fullVersionList = cfg.fullVersionList.map((b) => ({ brand: b.brand, version: b.version }));
            } else if (h === 'model') out.model = '';
            else if (h === 'platformVersion') out.platformVersion = cfg.platformVersion;
            else if (h === 'uaFullVersion') out.uaFullVersion = cfg.fullVersion;
            else if (h === 'wow64') out.wow64 = false;
            else if (h === 'formFactors') out.formFactors = ['Desktop'];
          }
          return out;
        }, 'getHighEntropyValues');

        const toJSON = markNative(function toJSON() {
          return {
            brands: cfg.brands.map((b) => ({ brand: b.brand, version: b.version })),
            mobile: false,
            platform: cfg.platform,
          };
        }, 'toJSON');

        const uaDataProto =
          navigator.userAgentData ? Object.getPrototypeOf(navigator.userAgentData) : Object.prototype;
        const uaDataObj = Object.create(uaDataProto);
        Object.defineProperties(uaDataObj, {
          brands: {
            get: markNative(function brands() {
              return cfg.brands.map((b) => ({ brand: b.brand, version: b.version }));
            }, 'get brands'),
            enumerable: true,
            configurable: true,
          },
          mobile: {
            get: markNative(function mobile() { return false; }, 'get mobile'),
            enumerable: true,
            configurable: true,
          },
          platform: {
            get: markNative(function platform() { return cfg.platform; }, 'get platform'),
            enumerable: true,
            configurable: true,
          },
          getHighEntropyValues: {
            value: getHighEntropyValues,
            enumerable: false,
            configurable: true,
          },
          toJSON: {
            value: toJSON,
            enumerable: false,
            configurable: true,
          },
        });

        Object.defineProperty(navProto, 'userAgentData', {
          get: markNative(function userAgentData() { return uaDataObj; }, 'get userAgentData'),
          enumerable: true,
          configurable: true,
        });
      } catch {}

      // 3. window.chrome -> realistic desktop Chrome object (app, csi, loadTimes)
      try {
        if (!window.chrome || typeof window.chrome !== 'object') {
          Object.defineProperty(window, 'chrome', {
            value: {},
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        const ch = window.chrome;
        if (!ch.app) {
          ch.app = {
            isInstalled: false,
            InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
            RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
            getDetails: markNative(function getDetails() { return null; }, 'getDetails'),
            getIsInstalled: markNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
            runningState: markNative(function runningState() { return 'cannot_run'; }, 'runningState'),
          };
        }
        if (typeof ch.csi !== 'function') {
          const startE = Date.now();
          ch.csi = markNative(function csi() {
            return {
              startE,
              onloadT: startE + 180,
              pageT: Math.max(1, performance.now()),
              tran: 15,
            };
          }, 'csi');
        }
        if (typeof ch.loadTimes !== 'function') {
          const navStart = (performance.timeOrigin || Date.now()) / 1000;
          ch.loadTimes = markNative(function loadTimes() {
            return {
              commitLoadTime: navStart + 0.08,
              connectionInfo: 'h2',
              finishDocumentLoadTime: navStart + 0.25,
              finishLoadTime: navStart + 0.42,
              firstPaintAfterLoadTime: 0,
              firstPaintTime: navStart + 0.14,
              navigationType: 'Other',
              npnNegotiatedProtocol: 'h2',
              requestTime: navStart,
              startLoadTime: navStart,
              wasAlternateProtocolAvailable: false,
              wasFetchedViaSpdy: true,
              wasNpnNegotiated: true,
            };
          }, 'loadTimes');
        }
      } catch {}

      // 4. Hidden background worker windows: ensure outerWidth/outerHeight are realistic non-zero desktop dimensions
      try {
        if (window.outerWidth === 0 || window.outerHeight === 0) {
          Object.defineProperty(window, 'outerWidth', {
            get: markNative(function outerWidth() { return window.innerWidth || 1280; }, 'get outerWidth'),
            configurable: true,
          });
          Object.defineProperty(window, 'outerHeight', {
            get: markNative(function outerHeight() { return (window.innerHeight || 800) + 76; }, 'get outerHeight'),
            configurable: true,
          });
        }
      } catch {}

      // 5. Consistent navigator.languages matching Accept-Language header
      try {
        const navProto = Object.getPrototypeOf(navigator);
        if (!navigator.languages || navigator.languages.length < 2) {
          Object.defineProperty(navProto, 'languages', {
            get: markNative(function languages() { return Object.freeze(['zh-CN', 'zh', 'en-US', 'en']); }, 'get languages'),
            enumerable: true,
            configurable: true,
          });
        }
      } catch {}

      // 6. Clean permissions.query consistency for notifications in headless/hidden windows
      try {
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          const origQuery = navigator.permissions.query.bind(navigator.permissions);
          navigator.permissions.query = markNative(function query(parameters) {
            if (parameters && parameters.name === 'notifications') {
              const state = typeof Notification !== 'undefined' && Notification.permission === 'default'
                ? 'prompt'
                : (typeof Notification !== 'undefined' ? Notification.permission : 'prompt');
              return Promise.resolve({ state, onchange: null });
            }
            return origQuery(parameters);
          }, 'query');
        }
      } catch {}
    })(${JSON.stringify(cfg)});`;

    void webFrame.executeJavaScript(mainWorldPatch).catch(() => {});
  } catch {
    // Never break host page load
  }
})();
