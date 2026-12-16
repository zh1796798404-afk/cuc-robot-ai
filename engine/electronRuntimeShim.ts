import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fetchWithSystemProxy } from '../electron/systemProxy';

/**
 * Platform-independent Electron runtime shim backed by Tauri v2 Native Webview Host
 * (macOS Apple WKWebView / Windows Microsoft Edge WebView2) over authenticated loopback RPC.
 */

const HOST_PORT = Number(process.env.CUC_HOST_PORT || 0);
const AUTH_TOKEN = process.env.CUC_AUTH_TOKEN || '';
function resolveUserDataDir(): string {
  return (
    process.env.CUC_USER_DATA_DIR ||
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'cuc robot AI版')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || os.homedir(), 'cuc robot AI版')
        : path.join(os.homedir(), '.config', 'cuc-robot-ai'))
  );
}
const RESOURCE_DIR = process.env.CUC_RESOURCE_DIR || process.cwd();

type EventBroadcaster = (channel: string, payload: unknown) => void;
let globalBroadcaster: EventBroadcaster = () => {};

export function setRendererEventBroadcaster(fn: EventBroadcaster): void {
  globalBroadcaster = fn;
}

async function hostCall<T = Record<string, unknown>>(
  endpoint: string,
  body: Record<string, unknown> = {}
): Promise<T> {
  if (!HOST_PORT) {
    throw new Error(`Tauri native host port not configured (CUC_HOST_PORT missing) for ${endpoint}`);
  }
  const resp = await fetch(`http://127.0.0.1:${HOST_PORT}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Cuc-Token': AUTH_TOKEN,
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Invalid host response on ${endpoint}: ${text.slice(0, 160)}`);
  }
  if (!resp.ok) {
    const errMsg =
      typeof json === 'object' && json && 'error' in json
        ? String((json as { error?: unknown }).error || resp.statusText)
        : `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return json as T;
}

function getDefaultNativeUa(): string {
  if (process.platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15';
  }
  if (process.platform === 'win32') {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0';
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';
}

// =============================================================================
// nativeImage shim (backed by Rust `image` crate cropped/compressed JPEG bytes)
// =============================================================================
export class ShimNativeImage {
  private readonly buf: Buffer;
  private readonly width: number;
  private readonly height: number;
  private readonly mime: string;

  constructor(buf: Buffer, width = 1280, height = 720, mime = 'image/jpeg') {
    this.buf = buf;
    this.width = width;
    this.height = height;
    this.mime = mime;
  }

  isEmpty(): boolean {
    return !this.buf || this.buf.length === 0;
  }

  getSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  resize(_opts: { width?: number; height?: number; quality?: string }): ShimNativeImage {
    // Rust screenshot handler already downscales to maxWidth <= 1280
    return this;
  }

  crop(_rect: { x: number; y: number; width: number; height: number }): ShimNativeImage {
    return this;
  }

  toJPEG(_quality?: number): Buffer {
    return this.buf;
  }

  toPNG(): Buffer {
    return this.buf;
  }

  toDataURL(): string {
    if (this.isEmpty()) return '';
    return `data:${this.mime};base64,${this.buf.toString('base64')}`;
  }
}

export const nativeImage = {
  createEmpty: () => new ShimNativeImage(Buffer.alloc(0), 0, 0),
  createFromPath: () => new ShimNativeImage(Buffer.alloc(0), 0, 0),
  createFromBuffer: (buf: Buffer) => new ShimNativeImage(buf, 1280, 720, 'image/jpeg'),
  createFromDataURL: (dataUrl: string) => {
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(dataUrl || '');
    if (!m) return new ShimNativeImage(Buffer.alloc(0), 0, 0);
    return new ShimNativeImage(Buffer.from(m[2], 'base64'), 1280, 720, m[1]);
  },
};

// =============================================================================
// Active Webview tracking for Session cookies / clearStorageData
// =============================================================================
let primaryStageWebviewId = 'main_stage';
const activeMainChildWebviewIds = new Set<string>();
let workerSeq = 0;

interface NativeCookiePayload {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
}

class ShimSession {
  private ua = getDefaultNativeUa();
  readonly webRequest = {
    onBeforeSendHeaders: () => {},
  };
  readonly cookies = {
    get: async (filter?: { url?: string }): Promise<NativeCookiePayload[]> => {
      try {
        const res = await hostCall<{ ok: boolean; cookies?: NativeCookiePayload[] }>(
          '/webview/cookies',
          { id: primaryStageWebviewId, url: filter?.url }
        );
        return Array.isArray(res.cookies) ? res.cookies : [];
      } catch {
        return [];
      }
    },
  };

  getUserAgent(): string {
    return this.ua;
  }

  setUserAgent(ua: string, _acceptLang?: string): void {
    if (ua && ua.trim()) this.ua = ua.trim();
  }

  async clearStorageData(): Promise<void> {
    await hostCall('/webview/clear-session', { id: primaryStageWebviewId }).catch(() => {});
  }

  async clearCache(): Promise<void> {
    await hostCall('/webview/clear-session', { id: primaryStageWebviewId }).catch(() => {});
  }

  async fetch(input: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers || {});
    if (!headers.has('User-Agent')) {
      headers.set('User-Agent', this.ua);
    }
    if (!headers.has('Cookie')) {
      const cookies = await this.cookies.get({ url: input });
      if (cookies.length > 0) {
        const cookieStr = cookies
          .filter((c) => /^[\x20-\xFF]*$/.test(`${c.name}=${c.value}`))
          .map((c) => `${c.name}=${c.value}`)
          .join('; ');
        if (cookieStr) headers.set('Cookie', cookieStr);
      }
    }
    return fetchWithSystemProxy(input, { ...init, headers });
  }
}

const sessionCache = new Map<string, ShimSession>();
export const session = {
  fromPartition: (partition: string): ShimSession => {
    let s = sessionCache.get(partition);
    if (!s) {
      s = new ShimSession();
      sessionCache.set(partition, s);
    }
    return s;
  },
};

// =============================================================================
// Native WebContents & WebContentsView backed by Tauri WKWebView / Edge WebView2
// =============================================================================
class NativeWebContents extends EventEmitter {
  readonly webviewId: string;
  private isMainChild: boolean;
  private destroyed = false;
  private ensured = false;
  private ensurePromise: Promise<void> | null = null;
  private cachedUrl = '';
  private cachedTitle = '';
  private cachedLoading = false;
  private cachedCanGoBack = false;
  private cachedCanGoForward = false;
  private ua = getDefaultNativeUa();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private isPolling = false;
  private lastBounds = { x: 0, y: 88, width: 960, height: 720 };
  private lastVisible = false;
  private winTitle = 'cuc robot AI';

  readonly navigationHistory = {
    canGoBack: () => this.cachedCanGoBack,
    canGoForward: () => this.cachedCanGoForward,
    goBack: () => {
      void this.ensureCreated().then(() =>
        hostCall('/webview/nav-action', { id: this.webviewId, action: 'back' }).catch(() => {})
      );
    },
    goForward: () => {
      void this.ensureCreated().then(() =>
        hostCall('/webview/nav-action', { id: this.webviewId, action: 'forward' }).catch(() => {})
      );
    },
  };

  constructor(webviewId: string, isMainChild: boolean, title?: string) {
    super();
    this.webviewId = webviewId;
    this.isMainChild = isMainChild;
    if (title) this.winTitle = title;
    if (isMainChild) {
      activeMainChildWebviewIds.add(webviewId);
      if (webviewId === 'main_stage' || !activeMainChildWebviewIds.has(primaryStageWebviewId)) {
        primaryStageWebviewId = webviewId;
      }
    }
  }

  configureHostMeta(opts: {
    isMainChild?: boolean;
    bounds?: { x: number; y: number; width: number; height: number };
    visible?: boolean;
    title?: string;
  }): void {
    if (opts.isMainChild !== undefined) {
      this.isMainChild = opts.isMainChild;
      if (opts.isMainChild) {
        activeMainChildWebviewIds.add(this.webviewId);
        if (
          this.webviewId === 'main_stage' ||
          !activeMainChildWebviewIds.has(primaryStageWebviewId)
        ) {
          primaryStageWebviewId = this.webviewId;
        }
      }
    }
    if (opts.bounds) this.lastBounds = opts.bounds;
    if (opts.visible !== undefined) this.lastVisible = opts.visible;
    if (opts.title) this.winTitle = opts.title;
  }

  async ensureCreated(): Promise<void> {
    if (this.destroyed) throw new Error('WebContents is destroyed');
    if (this.ensured) return;
    if (!this.ensurePromise) {
      this.ensurePromise = hostCall('/webview/ensure', {
        id: this.webviewId,
        isMainChild: this.isMainChild,
        title: this.winTitle,
        x: this.lastBounds.x,
        y: this.lastBounds.y,
        width: this.lastBounds.width,
        height: this.lastBounds.height,
        visible: this.lastVisible,
      })
        .then(() => {
          if (this.destroyed) {
            // Closed while /webview/ensure was still in flight -> tear down native webview immediately
            void hostCall('/webview/close', { id: this.webviewId }).catch(() => {});
            return;
          }
          this.ensured = true;
          this.startStatePoller();
        })
        .finally(() => {
          this.ensurePromise = null;
        });
    }
    return this.ensurePromise;
  }

  private startStatePoller(): void {
    if (this.pollTimer || this.destroyed) return;
    this.pollTimer = setInterval(() => {
      if (this.destroyed || !this.ensured || this.isPolling) return;
      // Only poll actively when we have a real page or main stage
      if (!this.isMainChild && !this.cachedUrl) return;
      this.isPolling = true;
      void this.syncStateFromHost()
        .catch(() => {})
        .finally(() => {
          this.isPolling = false;
        });
    }, 450);
  }

  private async syncStateFromHost(): Promise<void> {
    const res = await hostCall<{
      ok: boolean;
      state?: {
        url: string;
        title: string;
        isLoading: boolean;
        canGoBack: boolean;
        canGoForward: boolean;
      };
    }>('/webview/state', { id: this.webviewId });
    const st = res.state;
    if (!st) return;

    const prevUrl = this.cachedUrl;
    const prevTitle = this.cachedTitle;
    const prevLoading = this.cachedLoading;

    this.cachedUrl = st.url || '';
    this.cachedTitle = st.title || '';
    this.cachedLoading = Boolean(st.isLoading);
    this.cachedCanGoBack = Boolean(st.canGoBack);
    this.cachedCanGoForward = Boolean(st.canGoForward);

    if (!prevLoading && this.cachedLoading) {
      this.emit('did-start-loading');
    }
    if (prevUrl !== this.cachedUrl && this.cachedUrl) {
      this.emit('did-navigate', {}, this.cachedUrl);
    }
    if (prevTitle !== this.cachedTitle && this.cachedTitle) {
      this.emit('page-title-updated', {}, this.cachedTitle);
    }
    if (prevLoading && !this.cachedLoading) {
      this.emit('did-stop-loading');
      this.emit('did-finish-load');
    }

    // Drain any region-capture / element-picker payloads queued by the currently visible active tab
    if (
      this.isMainChild &&
      this.lastVisible &&
      this.cachedUrl &&
      /^https?:\/\//i.test(this.cachedUrl)
    ) {
      const drained = await hostCall<{ ok: boolean; value?: string[] }>('/webview/eval', {
        id: this.webviewId,
        script: `(() => {
          const q = window.__whEventQueue;
          if (!Array.isArray(q) || q.length === 0) return [];
          const copy = q.slice();
          window.__whEventQueue = [];
          return copy;
        })()`,
        timeoutMs: 2500,
      }).catch(() => null);
      if (drained?.ok && Array.isArray(drained.value)) {
        for (const msg of drained.value) {
          if (typeof msg === 'string' && msg) {
            this.emit('console-message', { message: msg });
          }
        }
      }
    }
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getURL(): string {
    return this.cachedUrl;
  }

  getTitle(): string {
    return this.cachedTitle;
  }

  isLoading(): boolean {
    return this.cachedLoading;
  }

  getUserAgent(): string {
    return this.ua;
  }

  setUserAgent(ua: string): void {
    if (ua && ua.trim()) this.ua = ua.trim();
  }

  setZoomFactor(factor: number): void {
    if (!this.ensured) return;
    void hostCall('/webview/zoom', { id: this.webviewId, factor }).catch(() => {});
  }

  setWindowOpenHandler(_fn: unknown): void {
    // Handled natively in Rust WebviewBuilder::on_new_window
  }

  focus(): void {
    if (this.isMainChild) {
      void hostCall('/os/focus-main').catch(() => {});
    }
  }

  reload(): void {
    void this.ensureCreated().then(() =>
      hostCall('/webview/nav-action', { id: this.webviewId, action: 'reload' }).catch(() => {})
    );
  }

  async loadURL(targetUrl: string): Promise<void> {
    await this.ensureCreated();
    this.cachedLoading = true;
    this.emit('did-start-loading');
    try {
      await hostCall('/webview/navigate', { id: this.webviewId, url: targetUrl });

      // Wait cleanly for native webview navigation to settle (up to 16s, with fast DOM-ready exit after 2.2s
      // so heavy ad/video trackers on news sites don't stall navigation after content is already loaded)
      const started = Date.now();
      let sawLoadOrUrl = false;
      let lastDomCheck = 0;
      const prevUrlBeforeNav = this.cachedUrl;
      while (!this.destroyed && Date.now() - started < 16_000) {
        await new Promise((r) => setTimeout(r, 180));
        try {
          await this.syncStateFromHost();
          const elapsed = Date.now() - started;
          if (!this.cachedLoading) {
            if (this.cachedUrl && this.cachedUrl !== 'about:blank') {
              if (sawLoadOrUrl || this.cachedUrl !== prevUrlBeforeNav || elapsed >= 600) {
                break;
              }
            }
            continue;
          }
          sawLoadOrUrl = true;
          if (elapsed >= 2200 && elapsed - lastDomCheck >= 900) {
            lastDomCheck = elapsed;
            const ready = await hostCall<{ ok: boolean; value?: { rs: string; len: number } }>(
              '/webview/eval',
              {
                id: this.webviewId,
                script: `({ rs: document.readyState, len: (document.body?.innerText || '').trim().length })`,
                timeoutMs: 1800,
              }
            ).catch(() => null);
            const rs = ready?.value?.rs || '';
            const len = Number(ready?.value?.len || 0);
            if (rs === 'complete' || (elapsed >= 3500 && rs === 'interactive' && len >= 200)) {
              break;
            }
          }
        } catch {
          break;
        }
      }
    } finally {
      this.cachedLoading = false;
      this.emit('did-stop-loading');
      this.emit('did-finish-load');
    }
  }

  async executeJavaScript<T = unknown>(code: string, _userGesture?: boolean): Promise<T> {
    await this.ensureCreated();
    const res = await hostCall<{ ok: boolean; value?: T; error?: string }>('/webview/eval', {
      id: this.webviewId,
      script: code,
      timeoutMs: 25_000,
    });
    if (!res.ok) {
      throw new Error(res.error || 'Native webview eval failed');
    }
    return res.value as T;
  }

  async capturePage(rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<ShimNativeImage> {
    await this.ensureCreated();
    const res = await hostCall<{
      ok: boolean;
      dataUrl?: string;
      width?: number;
      height?: number;
      error?: string;
    }>('/webview/screenshot', {
      id: this.webviewId,
      rect: rect || null,
      maxWidth: rect ? 1100 : 1280,
      jpegQuality: 80,
    });
    if (!res.ok || !res.dataUrl) {
      return nativeImage.createEmpty();
    }
    const comma = res.dataUrl.indexOf(',');
    const b64 = comma >= 0 ? res.dataUrl.slice(comma + 1) : '';
    const buf = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
    return new ShimNativeImage(buf, res.width || 1280, res.height || 720, 'image/jpeg');
  }

  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    activeMainChildWebviewIds.delete(this.webviewId);
    if (primaryStageWebviewId === this.webviewId) {
      const next = activeMainChildWebviewIds.values().next().value;
      primaryStageWebviewId = next || 'main_stage';
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.ensured) {
      void hostCall('/webview/close', { id: this.webviewId }).catch(() => {});
    }
  }
}

export class WebContentsView {
  readonly webContents: NativeWebContents;
  private isMainChild = false;
  private visible = false;
  private bounds = { x: 0, y: 88, width: 960, height: 720 };
  private readonly preferredWebviewId?: string;

  constructor(opts?: { webPreferences?: unknown; __webviewId?: string }) {
    const customId =
      typeof opts?.__webviewId === 'string' && opts.__webviewId.trim()
        ? opts.__webviewId.trim()
        : undefined;
    this.preferredWebviewId = customId;
    // ID is bound when attached to BrowserWindow.contentView.addChildView(view)
    this.webContents = new NativeWebContents(customId || `worker_${++workerSeq}`, false);
  }

  attachToHostWindow(hostWin: BrowserWindow): void {
    this.isMainChild = hostWin.isMainAppWindow;
    const assignedId =
      this.preferredWebviewId || (this.isMainChild ? 'main_stage' : hostWin.workerWebviewId);
    (this.webContents as unknown as { webviewId: string }).webviewId = assignedId;
    this.webContents.configureHostMeta({
      isMainChild: this.isMainChild,
      bounds: this.bounds,
      visible: this.visible,
      title: hostWin.titleText,
    });
    void this.webContents.ensureCreated().catch(() => {});
  }

  setBackgroundColor(_color: string): void {}

  setBounds(b: { x: number; y: number; width: number; height: number }): void {
    this.bounds = b;
    this.webContents.configureHostMeta({ bounds: b });
    if (this.isMainChild) {
      void this.webContents
        .ensureCreated()
        .then(() =>
          hostCall('/webview/bounds', {
            id: this.webContents.webviewId,
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
          }).catch(() => {})
        )
        .catch(() => {});
    }
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.webContents.configureHostMeta({ visible: v });
    if (this.isMainChild) {
      void this.webContents
        .ensureCreated()
        .then(() =>
          hostCall('/webview/visible', {
            id: this.webContents.webviewId,
            visible: v,
          }).catch(() => {})
        )
        .catch(() => {});
    }
  }
}

// =============================================================================
// BrowserWindow shim (Main UI window broadcasts via WebSocket; Worker windows wrap native WebviewWindow)
// =============================================================================
export class BrowserWindow extends EventEmitter {
  readonly isMainAppWindow: boolean;
  readonly workerWebviewId: string;
  titleText: string;
  private destroyed = false;
  private shown = false;
  private readonly attachedViews = new Set<WebContentsView>();

  private get firstAttachedView(): WebContentsView | null {
    return this.attachedViews.values().next().value || null;
  }

  readonly webContents = {
    send: (channel: string, payload: unknown) => {
      if (this.isMainAppWindow) {
        globalBroadcaster(channel, payload);
      }
    },
    isDestroyed: () => this.destroyed,
    setWindowOpenHandler: () => {},
  };

  readonly contentView = {
    addChildView: (view: WebContentsView) => {
      this.attachedViews.add(view);
      view.attachToHostWindow(this);
    },
    removeChildView: (view: WebContentsView) => {
      this.attachedViews.delete(view);
    },
  };

  constructor(opts?: { title?: string; show?: boolean; __isMainAppWindow?: boolean }) {
    super();
    this.isMainAppWindow = Boolean(opts?.__isMainAppWindow);
    this.workerWebviewId = this.isMainAppWindow ? 'main_stage' : `worker_${++workerSeq}`;
    this.titleText = opts?.title || 'cuc robot AI';
    this.shown = Boolean(opts?.show);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.shown;
  }

  isMinimized(): boolean {
    return false;
  }

  restore(): void {}

  setTitle(t: string): void {
    this.titleText = t;
    if (!this.isMainAppWindow && this.firstAttachedView) {
      void hostCall('/webview/visible', {
        id: this.workerWebviewId,
        visible: this.shown,
        title: t,
      }).catch(() => {});
    }
  }

  show(): void {
    this.shown = true;
    if (this.isMainAppWindow) {
      void hostCall('/os/focus-main').catch(() => {});
    } else if (this.firstAttachedView) {
      void this.firstAttachedView.webContents
        .ensureCreated()
        .then(() =>
          hostCall('/webview/visible', {
            id: this.workerWebviewId,
            visible: true,
            title: this.titleText,
          }).catch(() => {})
        )
        .catch(() => {});
    }
  }

  focus(): void {
    this.show();
  }

  flashFrame(flag: boolean): void {
    void hostCall('/os/attention', {
      kind: flag ? 'critical' : 'cancel',
      sound: false,
    }).catch(() => {});
  }

  hide(): void {
    this.shown = false;
    if (!this.isMainAppWindow && this.firstAttachedView) {
      void hostCall('/webview/visible', {
        id: this.workerWebviewId,
        visible: false,
      }).catch(() => {});
    }
  }

  getContentBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: 1200, height: 820 };
  }

  getContentSize(): [number, number] {
    return [1200, 820];
  }

  getBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: 1200, height: 820 };
  }

  loadURL(_url: string): Promise<void> {
    return Promise.resolve();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (!this.isMainAppWindow) {
      for (const v of Array.from(this.attachedViews)) {
        v.webContents.close();
      }
      this.attachedViews.clear();
    }
    this.emit('closed');
  }

  close(): void {
    this.destroy();
  }
}

// =============================================================================
// OS Primitives (app, Notification, dialog, shell, ipcMain, Menu)
// =============================================================================
export const app = {
  getPath: (name: string): string => {
    if (name === 'userData') return resolveUserDataDir();
    return os.tmpdir();
  },
  getAppPath: (): string => RESOURCE_DIR,
  dock: {
    bounce: (type: 'critical' | 'informational' = 'critical'): number => {
      void hostCall('/os/attention', {
        kind: type === 'informational' ? 'informational' : 'critical',
        sound: type === 'critical',
      }).catch(() => {});
      return 1;
    },
    cancelBounce: (_id?: number): void => {
      void hostCall('/os/attention', { kind: 'cancel', sound: false }).catch(() => {});
    },
    setIcon: () => {},
  },
  commandLine: {
    appendSwitch: () => {},
  },
  whenReady: () => Promise.resolve(),
  on: () => {},
  quit: () => process.exit(0),
};

export class Notification extends EventEmitter {
  private readonly title: string;
  private readonly body: string;
  private readonly silent: boolean;

  static isSupported(): boolean {
    return true;
  }

  constructor(opts: { title?: string; body?: string; silent?: boolean }) {
    super();
    this.title = opts?.title || 'cuc robot AI版';
    this.body = opts?.body || '';
    this.silent = Boolean(opts?.silent);
  }

  show(): void {
    void hostCall('/os/notify', {
      title: this.title,
      body: this.body,
      silent: this.silent,
    }).catch(() => {});
  }
}

export const dialog = {
  showSaveDialog: async (
    _win: unknown,
    opts?: {
      title?: string;
      defaultPath?: string;
      filters?: Array<{ name: string; extensions: string[] }>;
    }
  ): Promise<{ canceled: boolean; filePath?: string }> => {
    const res = await hostCall<{ canceled: boolean; filePath?: string }>('/os/save-dialog', {
      title: opts?.title,
      defaultName: opts?.defaultPath ? path.basename(opts.defaultPath) : undefined,
      filters: opts?.filters,
    });
    return { canceled: Boolean(res.canceled), filePath: res.filePath };
  },
  showOpenDialog: async (
    _win: unknown,
    opts?: {
      title?: string;
      filters?: Array<{ name: string; extensions: string[] }>;
    }
  ): Promise<{ canceled: boolean; filePaths: string[] }> => {
    const res = await hostCall<{ canceled: boolean; filePaths?: string[] }>('/os/open-dialog', {
      title: opts?.title,
      filters: opts?.filters,
    });
    return {
      canceled: Boolean(res.canceled),
      filePaths: Array.isArray(res.filePaths) ? res.filePaths : [],
    };
  },
};

export const shell = {
  openExternal: async (target: string): Promise<void> => {
    await hostCall('/os/open-external', { target }).catch(() => {});
  },
  openPath: async (target: string): Promise<string> => {
    try {
      await hostCall('/os/open-path', { target });
      return '';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  },
};

export const ipcMain = {
  handle: () => {},
};

export const Menu = {
  buildFromTemplate: () => ({}),
  setApplicationMenu: () => {},
};
