import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { config } from "./config.js";

export interface LiveClientInfo {
  protocol: number;
  asepriteVersion?: string;
  apiVersion?: number;
  extensionVersion?: string;
  platform?: string;
  connectedAt: string;
  lastActivityAt: string;
  requestCount: number;
}

export interface LiveBridgeStatus {
  enabled: boolean;
  listening: boolean;
  host: string;
  port: number;
  url: string;
  connected: boolean;
  authRequired: boolean;
  listenError?: string;
  client: LiveClientInfo | null;
}

export interface LiveBridgeOptions {
  host?: string;
  port?: number;
  token?: string;
  defaultTimeoutMs?: number;
}

interface PendingRequest {
  id: string;
  method: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcResponseEnvelope {
  type?: string;
  id?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
  // hello fields
  protocol?: number;
  token?: string;
  asepriteVersion?: string;
  apiVersion?: number;
  extensionVersion?: string;
  platform?: string;
}

/**
 * Local WebSocket RPC server that pairs with the Aseprite Live Bridge extension.
 *
 * - Accepts a single active Aseprite GUI connection (newer connection supersedes stale socket).
 * - Serializes RPC requests in FIFO order so Aseprite's single UI thread executes each batch atomically.
 * - Handles EADDRINUSE gracefully so running multiple MCP servers never breaks Staged CLI fallback.
 */
export class LiveBridgeServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly token: string;
  private readonly defaultTimeoutMs: number;

  private wss: WebSocketServer | null = null;
  private boundPort: number;
  private listening = false;
  private listenError: string | undefined;

  private activeSocket: WebSocket | null = null;
  private clientInfo: LiveClientInfo | null = null;
  private pending = new Map<string, PendingRequest>();
  private rpcQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: LiveBridgeOptions = {}) {
    this.host = opts.host ?? config.wsHost;
    this.requestedPort = opts.port ?? config.wsPort;
    this.boundPort = this.requestedPort;
    this.token = opts.token ?? config.wsToken;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? config.liveTimeoutMs;
  }

  get url(): string {
    return `ws://${this.host}:${this.boundPort}`;
  }

  get port(): number {
    return this.boundPort;
  }

  isListening(): boolean {
    return this.listening;
  }

  isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  getStatus(): LiveBridgeStatus {
    return {
      enabled: true,
      listening: this.listening,
      host: this.host,
      port: this.boundPort,
      url: this.url,
      connected: this.isConnected(),
      authRequired: this.token.length > 0,
      listenError: this.listenError,
      client: this.clientInfo ? { ...this.clientInfo } : null,
    };
  }

  async start(): Promise<LiveBridgeStatus> {
    if (this.wss) return this.getStatus();
    this.listenError = undefined;

    return new Promise((resolve) => {
      const wss = new WebSocketServer({
        host: this.host,
        port: this.requestedPort,
        perMessageDeflate: false,
      });

      let settled = false;

      wss.once("listening", () => {
        const addr = wss.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        this.wss = wss;
        this.listening = true;
        this.listenError = undefined;
        settled = true;
        resolve(this.getStatus());
      });

      wss.on("error", (err: NodeJS.ErrnoException) => {
        const msg =
          err.code === "EADDRINUSE"
            ? `Port ${this.requestedPort} is already in use by another aseprite-studio-mcp instance.`
            : err.message;
        this.listenError = msg;
        if (!settled) {
          settled = true;
          this.listening = false;
          try {
            wss.close();
          } catch {
            // ignore
          }
          resolve(this.getStatus());
        } else {
          process.stderr.write(`[aseprite-studio-mcp] LiveBridge WS error: ${msg}\n`);
        }
      });

      wss.on("connection", (ws, req) => this.handleConnection(ws, req));
    });
  }

  async stop(): Promise<void> {
    this.rejectAllPending(new Error("Live Bridge server stopped."));
    if (this.activeSocket) {
      try {
        this.activeSocket.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
      this.activeSocket = null;
      this.clientInfo = null;
    }
    if (this.wss) {
      const server = this.wss;
      this.wss = null;
      this.listening = false;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  private extractQueryToken(req: IncomingMessage): string {
    try {
      const url = new URL(req.url ?? "/", `http://${this.host}`);
      return url.searchParams.get("token") ?? "";
    } catch {
      return "";
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const queryToken = this.extractQueryToken(req);
    let authed = this.token.length === 0 || queryToken === this.token;

    const now = new Date().toISOString();
    const attachIfAuthed = (hello?: RpcResponseEnvelope) => {
      // Only supersede an existing authenticated connection AFTER this client is authenticated
      if (this.activeSocket && this.activeSocket !== ws) {
        const prev = this.activeSocket;
        this.activeSocket = null;
        this.clientInfo = null;
        this.rejectAllPending(new Error("Aseprite Live Bridge reconnected from a newer session."));
        try {
          prev.close(4000, "Replaced by newer connection");
        } catch {
          // ignore
        }
      }
      this.activeSocket = ws;
      this.clientInfo = {
        protocol: Number(hello?.protocol ?? 1),
        asepriteVersion: hello?.asepriteVersion,
        apiVersion: typeof hello?.apiVersion === "number" ? hello.apiVersion : undefined,
        extensionVersion: hello?.extensionVersion,
        platform: hello?.platform,
        connectedAt: this.clientInfo?.connectedAt ?? now,
        lastActivityAt: new Date().toISOString(),
        requestCount: this.clientInfo?.requestCount ?? 0,
      };
    };

    if (authed) {
      attachIfAuthed();
    }

    ws.on("message", (raw) => {
      let msg: RpcResponseEnvelope;
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        msg = JSON.parse(text) as RpcResponseEnvelope;
      } catch {
        return;
      }

      if (msg.type === "hello") {
        if (this.token.length > 0 && !authed) {
          if (msg.token === this.token) {
            authed = true;
          } else {
            ws.close(4001, "Invalid Live Bridge token");
            return;
          }
        }
        attachIfAuthed(msg);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "welcome",
              server: "aseprite-studio-mcp",
              version: "0.2.0",
              protocol: 1,
            }),
          );
        }
        return;
      }

      if (!authed) {
        ws.close(4001, "Authentication required");
        return;
      }

      if (this.clientInfo && this.activeSocket === ws) {
        this.clientInfo.lastActivityAt = new Date().toISOString();
      }

      if (msg.type === "pong") {
        return;
      }

      if (msg.type === "res" && typeof msg.id === "string") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.data ?? {});
        } else {
          entry.reject(new Error(msg.error || `Aseprite Live RPC '${entry.method}' failed`));
        }
      }
    });

    ws.on("close", () => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.clientInfo = null;
        this.rejectAllPending(new Error("Aseprite Live Bridge disconnected before completing the request."));
      }
    });

    ws.on("error", () => {
      // 'close' event cleans up socket state
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  /**
   * Sends an RPC request to the connected Aseprite extension and awaits its response.
   * Requests are serialized so Aseprite processes each transaction atomically.
   */
  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    const task = this.rpcQueue.then(() => this.sendOnce<T>(method, params, timeoutMs));
    this.rpcQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private sendOnce<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const ws = this.activeSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      const hint = this.listening
        ? `Listening on ${this.url}. Open Aseprite and enable 'File -> Scripts -> Aseprite Studio MCP: Toggle Live Bridge'.`
        : `Live Bridge server is not listening (${this.listenError ?? "disabled"}).`;
      return Promise.reject(new Error(`Aseprite Live Bridge is not connected. ${hint}`));
    }

    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Aseprite Live RPC '${method}' timed out after ${timeoutMs}ms. Check if Aseprite is showing a permission/modal dialog.`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        id,
        method,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });

      const payload = JSON.stringify({
        type: "req",
        id,
        method,
        params,
      });

      ws.send(payload, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
          }
          reject(new Error(`Failed to send Live RPC '${method}': ${err.message}`));
          return;
        }
        if (this.clientInfo) {
          this.clientInfo.requestCount += 1;
          this.clientInfo.lastActivityAt = new Date().toISOString();
        }
      });
    });
  }
}
