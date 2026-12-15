import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  CHROME_BRIDGE_HOST,
  CHROME_BRIDGE_PORT,
  type BridgeHelloMessage,
  type BridgeRegionCapturedMessage,
  type BridgeRequestMessage,
  type BridgeResponseMessage,
  type BridgeRpcMethod,
  type BridgeTabInfo,
  type BridgeTabUpdateMessage,
} from '@shared/chromeBridgeProtocol';
import type {
  BrowserEngineMode,
  ChatImageAttachment,
  ChromeBridgeStatus,
} from '@shared/types';

interface PendingRpc {
  method: BridgeRpcMethod;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_MISSED_HEARTBEATS = 3;
const DISCONNECTED_ERROR_MSG =
  '本机 Chrome 扩展尚未连接，请先在 Chrome 中加载扩展或切回内置浏览器';

export function resolveChromeExtensionDir(): string {
  const resourcesPath =
    typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === 'string'
      ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath!
      : '';

  const candidates = [
    resourcesPath ? path.join(resourcesPath, 'app.asar.unpacked', 'chrome-extension') : '',
    resourcesPath ? path.join(resourcesPath, 'chrome-extension') : '',
    path.resolve(__dirname, '../chrome-extension'),
    path.resolve(process.cwd(), 'chrome-extension'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }

  return path.resolve(__dirname, '../chrome-extension');
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return true;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function normalizeTabInfo(raw: unknown): BridgeTabInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const tabId = typeof obj.tabId === 'number' && Number.isFinite(obj.tabId) ? obj.tabId : -1;
  const url = typeof obj.url === 'string' ? obj.url : '';
  const title = typeof obj.title === 'string' ? obj.title : '';
  const isLoading = Boolean(obj.isLoading);
  if (tabId < 0 && !url && !title) return null;
  return { tabId, url, title, isLoading };
}

interface BridgeSocketLike {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

interface BunServerWebSocket {
  data: { adapter: BridgeSocketLike; remoteAddress?: string };
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
}

interface BunServerHandle {
  stop(closeActiveConnections?: boolean): void;
}

interface BunGlobalLike {
  serve?: (opts: {
    hostname: string;
    port: number;
    fetch: (
      req: Request,
      server: {
        upgrade: (req: Request, opts?: { data?: unknown }) => boolean;
        requestIP?: (req: Request) => { address?: string } | null;
      }
    ) => Response | undefined;
    websocket: {
      open: (ws: BunServerWebSocket) => void;
      message: (ws: BunServerWebSocket, message: string | Buffer | Uint8Array) => void;
      close: (ws: BunServerWebSocket) => void;
      pong?: (ws: BunServerWebSocket) => void;
    };
  }) => BunServerHandle;
}

export class ChromeBridgeServer {
  private readonly host: string;
  private readonly port: number;
  private readonly extensionDirPath: string;

  private wss: WebSocketServer | null = null;
  private bunServer: BunServerHandle | null = null;
  private client: BridgeSocketLike | null = null;
  private connected = false;
  private extensionVersion: string | undefined;
  private supportsMultiTab = false;
  private activeTab: BridgeTabInfo | null = null;
  private lastHeartbeat: string | undefined;
  private listenError: string | undefined;

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private missedHeartbeats = 0;

  private readonly pending = new Map<string, PendingRpc>();
  private readonly statusListeners = new Set<() => void>();
  private readonly tabUpdateListeners = new Set<(tab: BridgeTabInfo) => void>();
  private readonly regionCapturedListeners = new Set<(attachment: ChatImageAttachment) => void>();

  constructor(options?: { host?: string; port?: number; extensionDirPath?: string }) {
    this.host = options?.host || CHROME_BRIDGE_HOST;
    this.port = options?.port ?? CHROME_BRIDGE_PORT;
    this.extensionDirPath = options?.extensionDirPath || resolveChromeExtensionDir();
  }

  start(): void {
    if (this.wss || this.bunServer) return;

    // When running inside Bun-compiled Tauri sidecar, use Bun's native uWebSockets server
    // (npm `ws` bundled via esbuild does not interoperate with Bun's node:http upgrade socket)
    const bunGlobal = (globalThis as unknown as { Bun?: BunGlobalLike }).Bun;
    if (bunGlobal && typeof bunGlobal.serve === 'function') {
      try {
        const srv = bunGlobal.serve({
          hostname: this.host,
          port: this.port,
          fetch: (req, server) => {
            const ip = server.requestIP?.(req)?.address;
            if (!isLoopbackAddress(ip)) {
              return new Response('Loopback connections only', { status: 403 });
            }
            const socketRef: { open: boolean; raw: BunServerWebSocket | null } = {
              open: true,
              raw: null,
            };
            const adapter: BridgeSocketLike = {
              get readyState() {
                return socketRef.open ? WebSocket.OPEN : WebSocket.CLOSED;
              },
              send(data: string, cb?: (err?: Error) => void) {
                if (!socketRef.open || !socketRef.raw) {
                  cb?.(new Error('WebSocket is closed'));
                  return;
                }
                try {
                  socketRef.raw.send(data);
                  cb?.();
                } catch (err) {
                  cb?.(err instanceof Error ? err : new Error(String(err)));
                }
              },
              close(code?: number, reason?: string) {
                socketRef.open = false;
                try {
                  socketRef.raw?.close(code ?? 1000, reason ?? '');
                } catch {
                  // Ignore
                }
              },
              terminate() {
                socketRef.open = false;
                try {
                  socketRef.raw?.close(1000, 'terminated');
                } catch {
                  // Ignore
                }
              },
            };
            const upgraded = server.upgrade(req, {
              data: { adapter, remoteAddress: ip, socketRef },
            });
            if (upgraded) return undefined;
            return new Response('cuc robot AI Chrome Bridge', { status: 200 });
          },
          websocket: {
            open: (ws) => {
              const meta = ws.data as unknown as {
                adapter: BridgeSocketLike;
                socketRef: { open: boolean; raw: BunServerWebSocket | null };
              };
              meta.socketRef.raw = ws;
              meta.socketRef.open = true;
              this.acceptClient(meta.adapter);
            },
            message: (ws, data) => {
              const adapter = ws.data.adapter;
              const raw: RawData =
                typeof data === 'string'
                  ? Buffer.from(data, 'utf8')
                  : Buffer.isBuffer(data)
                    ? data
                    : Buffer.from(data);
              this.handleMessage(adapter, raw);
            },
            pong: (ws) => {
              if (ws.data.adapter !== this.client) return;
              this.missedHeartbeats = 0;
              this.lastHeartbeat = new Date().toISOString();
            },
            close: (ws) => {
              const meta = ws.data as unknown as {
                adapter: BridgeSocketLike;
                socketRef: { open: boolean; raw: BunServerWebSocket | null };
              };
              meta.socketRef.open = false;
              if (meta.adapter !== this.client) return;
              this.handleDisconnect('本机 Chrome 扩展连接已断开');
            },
          },
        });
        this.bunServer = srv;
        this.listenError = undefined;
        this.startHeartbeat();
        return;
      } catch (err) {
        this.listenError = err instanceof Error ? err.message : String(err);
        console.warn(
          `[ChromeBridgeServer] Bun WebSocket listen error on ${this.host}:${this.port}:`,
          this.listenError
        );
        this.bunServer = null;
        this.emitStatusChange();
        return;
      }
    }

    try {
      const wss = new WebSocketServer({
        host: this.host,
        port: this.port,
      });
      this.wss = wss;

      wss.on('listening', () => {
        this.listenError = undefined;
      });

      wss.on('error', (err: NodeJS.ErrnoException) => {
        this.listenError = err?.message || String(err);
        console.warn(
          `[ChromeBridgeServer] WebSocket listen error on ${this.host}:${this.port}:`,
          this.listenError
        );
        if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
          if (this.wss === wss) {
            this.wss = null;
          }
          try {
            wss.close();
          } catch {
            // Ignore close failure
          }
        }
        this.emitStatusChange();
      });

      wss.on('connection', (ws, req) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          try {
            ws.close(1008, 'Loopback connections only');
          } catch {
            // Ignore
          }
          return;
        }

        this.acceptClient(ws);

        ws.on('message', (data) => {
          this.handleMessage(ws, data);
        });

        ws.on('pong', () => {
          if (ws !== this.client) return;
          this.missedHeartbeats = 0;
          this.lastHeartbeat = new Date().toISOString();
        });

        ws.on('close', () => {
          if (ws !== this.client) return;
          this.handleDisconnect('本机 Chrome 扩展连接已断开');
        });

        ws.on('error', () => {
          if (ws !== this.client) return;
          this.handleDisconnect('本机 Chrome 扩展连接异常中断');
        });
      });

      this.startHeartbeat();
    } catch (err) {
      this.listenError = err instanceof Error ? err.message : String(err);
      console.warn('[ChromeBridgeServer] Failed to initialize WebSocket server:', this.listenError);
      this.wss = null;
    }
  }

  private acceptClient(ws: BridgeSocketLike): void {
    const hasHealthyMultiTabClient = Boolean(
      this.client &&
        this.client !== ws &&
        this.client.readyState === WebSocket.OPEN &&
        this.supportsMultiTab
    );

    if (!hasHealthyMultiTabClient) {
      const prevClient = this.client;
      this.client = ws;
      this.connected = true;
      this.missedHeartbeats = 0;
      this.lastHeartbeat = new Date().toISOString();

      if (prevClient && prevClient !== ws) {
        try {
          prevClient.terminate();
        } catch {
          // Ignore stale client close errors
        }
      }
      this.emitStatusChange();
    }
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.rejectAllPending('Chrome 桥接服务已关闭');

    const activeClient = this.client;
    this.client = null;
    this.connected = false;
    this.activeTab = null;
    this.extensionVersion = undefined;
    this.supportsMultiTab = false;
    this.lastHeartbeat = undefined;

    if (activeClient) {
      try {
        activeClient.close(1000, 'Server shutting down');
      } catch {
        // Ignore
      }
    }

    const server = this.wss;
    this.wss = null;
    if (server) {
      try {
        server.close();
      } catch {
        // Ignore
      }
    }

    const bunSrv = this.bunServer;
    this.bunServer = null;
    if (bunSrv) {
      try {
        bunSrv.stop(true);
      } catch {
        // Ignore
      }
    }

    this.emitStatusChange();
  }

  isConnected(): boolean {
    return Boolean(this.connected && this.client && this.client.readyState === WebSocket.OPEN);
  }

  getPort(): number {
    return this.port;
  }

  getListenError(): string | undefined {
    return this.listenError;
  }

  getExtensionDirPath(): string {
    return this.extensionDirPath;
  }

  getActiveTab(): BridgeTabInfo | null {
    if (!this.isConnected() || !this.activeTab) return null;
    return { ...this.activeTab };
  }

  updateActiveTabHint(partial: Partial<BridgeTabInfo>): void {
    if (!this.isConnected()) return;
    const prev = this.activeTab;
    const next: BridgeTabInfo = {
      tabId:
        typeof partial.tabId === 'number' && Number.isFinite(partial.tabId)
          ? partial.tabId
          : (prev?.tabId ?? -1),
      url: typeof partial.url === 'string' && partial.url ? partial.url : (prev?.url ?? ''),
      title:
        typeof partial.title === 'string' && partial.title !== undefined
          ? partial.title
          : (prev?.title ?? ''),
      isLoading:
        typeof partial.isLoading === 'boolean' ? partial.isLoading : Boolean(prev?.isLoading),
    };
    const changed =
      !prev ||
      prev.tabId !== next.tabId ||
      prev.url !== next.url ||
      prev.title !== next.title ||
      prev.isLoading !== next.isLoading;
    this.activeTab = next;
    if (changed) {
      this.emitTabUpdate(next);
      this.emitStatusChange();
    }
  }

  getStatus(mode: BrowserEngineMode): ChromeBridgeStatus {
    const connected = this.isConnected();
    return {
      mode,
      connected,
      port: this.port,
      extensionVersion: connected ? this.extensionVersion : undefined,
      supportsMultiTab: connected ? this.supportsMultiTab : false,
      activeTabId: connected && this.activeTab && this.activeTab.tabId >= 0 ? this.activeTab.tabId : undefined,
      activeTabUrl: connected ? this.activeTab?.url || undefined : undefined,
      activeTabTitle: connected ? this.activeTab?.title || undefined : undefined,
      lastHeartbeat: connected ? this.lastHeartbeat : undefined,
      extensionDirPath: this.extensionDirPath,
    };
  }

  async call<T = unknown>(
    method: BridgeRpcMethod,
    params?: Record<string, unknown>,
    timeoutMs = 25_000
  ): Promise<T> {
    if (!this.isConnected() || !this.client) {
      throw new Error(DISCONNECTED_ERROR_MSG);
    }

    const id = crypto.randomUUID();
    const effectiveTimeout = Math.max(1000, Number.isFinite(timeoutMs) ? timeoutMs : 25_000);
    const request: BridgeRequestMessage = {
      type: 'request',
      id,
      method,
      params: params ?? {},
    };

    const socket = this.client;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `本机 Chrome 扩展执行 ${method} 超时（${Math.round(effectiveTimeout / 1000)}s），请确认目标标签页未阻塞后重试`
          )
        );
      }, effectiveTimeout);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        socket.send(JSON.stringify(request), (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              this.pending.delete(id);
              entry.reject(new Error(`向本机 Chrome 扩展发送指令失败：${err.message}`));
            }
          }
        });
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        reject(
          new Error(
            `向本机 Chrome 扩展发送指令失败：${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  }

  onStatusChange(cb: () => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  onTabUpdate(cb: (tab: BridgeTabInfo) => void): () => void {
    this.tabUpdateListeners.add(cb);
    return () => {
      this.tabUpdateListeners.delete(cb);
    };
  }

  onRegionCaptured(cb: (attachment: ChatImageAttachment) => void): () => void {
    this.regionCapturedListeners.add(cb);
    return () => {
      this.regionCapturedListeners.delete(cb);
    };
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.client) return;
      if (this.client.readyState !== WebSocket.OPEN) {
        this.handleDisconnect('本机 Chrome 扩展连接已关闭');
        return;
      }

      this.missedHeartbeats += 1;
      if (this.missedHeartbeats > MAX_MISSED_HEARTBEATS) {
        const stale = this.client;
        this.handleDisconnect('本机 Chrome 扩展心跳超时');
        try {
          stale.terminate();
        } catch {
          // Ignore
        }
        return;
      }

      try {
        this.client.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch {
        // Error/close listener will handle disconnect
      }
    }, HEARTBEAT_INTERVAL_MS);

    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  private handleMessage(ws: BridgeSocketLike, raw: RawData): void {
    const text =
      typeof raw === 'string'
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8');

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const msgType = typeof msg.type === 'string' ? msg.type : '';

    // Prevent stale/older Chrome extension profiles from kicking off an active v1.0.6+ multi-tab client
    if (ws !== this.client) {
      if (msgType === 'hello') {
        const hello = msg as unknown as BridgeHelloMessage;
        const incomingMultiTab = Array.isArray(hello.capabilities)
          ? hello.capabilities.includes('create_tab')
          : false;
        if (incomingMultiTab || !this.client || this.client.readyState !== WebSocket.OPEN) {
          const prev = this.client;
          this.client = ws;
          this.connected = true;
          this.missedHeartbeats = 0;
          this.lastHeartbeat = new Date().toISOString();
          if (prev && prev !== ws) {
            try {
              prev.terminate();
            } catch {
              // Ignore
            }
          }
        } else {
          try {
            ws.close(1000, 'Newer multi-tab Chrome extension client already connected');
          } catch {
            // Ignore
          }
          return;
        }
      } else {
        return;
      }
    }

    this.missedHeartbeats = 0;
    this.lastHeartbeat = new Date().toISOString();

    if (msgType === 'hello') {
      const hello = msg as unknown as BridgeHelloMessage;
      if (typeof hello.extensionVersion === 'string' && hello.extensionVersion.trim()) {
        this.extensionVersion = hello.extensionVersion.trim();
      }
      this.supportsMultiTab = Array.isArray(hello.capabilities)
        ? hello.capabilities.includes('create_tab')
        : false;
      const tab = normalizeTabInfo(hello.activeTab);
      if (tab) {
        this.activeTab = tab;
        this.emitTabUpdate(tab);
      } else {
        // Hydrate active tab opportunistically if hello did not include it
        void this.call<BridgeTabInfo | null>('get_active_tab', {}, 5000)
          .then((fetched) => {
            const normalized = normalizeTabInfo(fetched);
            if (normalized && this.isConnected()) {
              this.activeTab = normalized;
              this.emitTabUpdate(normalized);
              this.emitStatusChange();
            }
          })
          .catch(() => {});
      }
      this.emitStatusChange();
      return;
    }

    if (msgType === 'tab_update') {
      const update = msg as unknown as BridgeTabUpdateMessage;
      const tab = normalizeTabInfo(update.activeTab);
      if (tab) {
        this.activeTab = tab;
        this.emitTabUpdate(tab);
        this.emitStatusChange();
      }
      return;
    }

    if (msgType === 'pong') {
      return;
    }

    if (msgType === 'ping') {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // Ignore
      }
      return;
    }

    if (msgType === 'region_captured') {
      const regionMsg = msg as unknown as BridgeRegionCapturedMessage;
      const rawAtt = regionMsg.attachment;
      if (rawAtt && typeof rawAtt.dataUrl === 'string' && rawAtt.dataUrl) {
        const attachment: ChatImageAttachment = {
          id: typeof rawAtt.id === 'string' && rawAtt.id ? rawAtt.id : crypto.randomUUID(),
          dataUrl: rawAtt.dataUrl,
          label:
            typeof rawAtt.label === 'string' && rawAtt.label
              ? rawAtt.label
              : 'Chrome 网页框选区域',
          source: 'region_crop',
          regionContext: rawAtt.regionContext,
        };
        if (rawAtt.regionContext?.pageUrl) {
          this.updateActiveTabHint({
            url: rawAtt.regionContext.pageUrl,
            title: rawAtt.regionContext.pageTitle,
          });
        }
        this.emitRegionCaptured(attachment);
      }
      return;
    }

    if (msgType === 'response') {
      const resp = msg as unknown as BridgeResponseMessage;
      const id = typeof resp.id === 'string' ? resp.id : '';
      if (!id) return;
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if (resp.ok) {
        entry.resolve(resp.result);
      } else {
        entry.reject(
          new Error(
            typeof resp.error === 'string' && resp.error.trim()
              ? resp.error.trim()
              : `本机 Chrome 扩展执行 ${entry.method} 失败`
          )
        );
      }
    }
  }

  private handleDisconnect(reason: string): void {
    const wasConnected = this.connected;
    this.client = null;
    this.connected = false;
    this.activeTab = null;
    this.extensionVersion = undefined;
    this.supportsMultiTab = false;
    this.lastHeartbeat = undefined;
    this.missedHeartbeats = 0;

    this.rejectAllPending(reason);

    if (wasConnected) {
      this.emitStatusChange();
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private emitStatusChange(): void {
    for (const cb of this.statusListeners) {
      try {
        cb();
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  private emitTabUpdate(tab: BridgeTabInfo): void {
    for (const cb of this.tabUpdateListeners) {
      try {
        cb({ ...tab });
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  private emitRegionCaptured(attachment: ChatImageAttachment): void {
    for (const cb of this.regionCapturedListeners) {
      try {
        cb(attachment);
      } catch {
        // Isolate subscriber failures
      }
    }
  }
}
