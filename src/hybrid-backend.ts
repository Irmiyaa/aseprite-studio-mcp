import {
  type AsepriteBackend,
  type ExecResult,
  type PreviewOptions,
  type ReadSource,
  type RenderedPreview,
  StagedBackend,
} from "./backend.js";
import { config, isLiveSentinel, resolveUserPath, type ServerMode } from "./config.js";
import { LiveBackend, type OpenSpriteInfo } from "./live-backend.js";
import { LiveBridgeServer, type LiveBridgeStatus } from "./live-bridge.js";
import type { Op } from "./runner.js";
import type { BackupEntry, SessionStatusInfo } from "./staging.js";

/**
 * Dual-mode coordinator combining StagedBackend (CLI + snapshots + conflict check)
 * and LiveBackend (WebSocket GUI bridge + native app.transaction Ctrl+Z undo).
 *
 * Routing policy:
 * - mode="staged": always uses StagedBackend.
 * - mode="live": always uses LiveBackend (errors if Aseprite Live Bridge is disconnected).
 * - mode="auto": uses LiveBackend whenever Aseprite GUI is connected, otherwise falls back
 *   transparently to StagedBackend. Guards against silent divergence if a file already has
 *   uncommitted dirty edits in Staged mode.
 */
export class HybridBackend implements AsepriteBackend {
  readonly staged: StagedBackend;
  readonly bridge: LiveBridgeServer;
  readonly live: LiveBackend;
  private requestedMode: ServerMode;

  constructor(opts: { staged?: StagedBackend; bridge?: LiveBridgeServer; mode?: ServerMode } = {}) {
    this.staged = opts.staged ?? new StagedBackend();
    this.bridge = opts.bridge ?? new LiveBridgeServer();
    this.live = new LiveBackend(this.bridge, this.staged.staging);
    this.requestedMode = opts.mode ?? config.mode;
  }

  get mode(): ServerMode {
    return this.requestedMode;
  }

  get effectiveMode(): "live" | "staged" {
    if (this.requestedMode === "live") return "live";
    if (this.requestedMode === "staged") return "staged";
    return this.bridge.isConnected() ? "live" : "staged";
  }

  async init(): Promise<void> {
    if (config.wsEnabled || this.requestedMode === "live") {
      const status = await this.bridge.start();
      if (status.listenError) {
        process.stderr.write(`[aseprite-studio-mcp] Live Bridge note: ${status.listenError}\n`);
      }
    }
  }

  async shutdown(): Promise<void> {
    await this.bridge.stop();
  }

  async setMode(next: ServerMode): Promise<{
    requestedMode: ServerMode;
    effectiveMode: "live" | "staged";
    live: LiveBridgeStatus;
  }> {
    this.requestedMode = next;
    if ((next === "live" || next === "auto") && !this.bridge.isListening()) {
      await this.bridge.start();
    }
    return {
      requestedMode: this.requestedMode,
      effectiveMode: this.effectiveMode,
      live: this.bridge.getStatus(),
    };
  }

  private async pickTargetBackend(filePath: string, source: ReadSource = "auto"): Promise<"live" | "staged"> {
    if (isLiveSentinel(filePath)) {
      if (this.requestedMode === "staged") {
        throw new Error(
          `Target '${filePath}' refers to an open sprite in Aseprite GUI, which requires Live mode. Call aseprite_live(action='set_mode', mode='auto') or 'live' first.`,
        );
      }
      if (!this.bridge.isConnected()) {
        throw new Error(
          `Target '${filePath}' requires an active Aseprite Live Bridge connection (${this.bridge.url}). Enable the bridge inside Aseprite first.`,
        );
      }
      return "live";
    }

    if (source === "staged" || source === "disk") return "staged";
    if (source === "live") return "live";

    if (this.requestedMode === "staged") return "staged";
    if (this.requestedMode === "live") return "live";

    // mode === "auto"
    if (!this.bridge.isConnected()) return "staged";

    // Prevent silent divergence when a file still has uncommitted edits in Staged mode
    const absPath = resolveUserPath(filePath);
    const stagedStatus = await this.staged.staging.getSessionStatus(absPath);
    if (stagedStatus?.dirty) {
      throw new Error(
        `File '${absPath}' has uncommitted edits in Staged CLI mode. Call commit_changes or discard_changes before editing it via Live Bridge, or switch to Staged mode via aseprite_live(action='set_mode', mode='staged').`,
      );
    }
    return "live";
  }

  async createSprite(
    filePath: string,
    createArgs: Record<string, unknown>,
    opts?: { overwrite?: boolean; autoCommit?: boolean; preview?: boolean | PreviewOptions },
  ): Promise<ExecResult> {
    const target = await this.pickTargetBackend(filePath);
    return target === "live"
      ? this.live.createSprite(filePath, createArgs, opts)
      : this.staged.createSprite(filePath, createArgs, opts);
  }

  async mutate(
    filePath: string,
    ops: Op[],
    opts: { label: string; autoCommit?: boolean; preview?: boolean | PreviewOptions; timeoutMs?: number },
  ): Promise<ExecResult> {
    const target = await this.pickTargetBackend(filePath);
    return target === "live"
      ? this.live.mutate(filePath, ops, opts)
      : this.staged.mutate(filePath, ops, opts);
  }

  async read(filePath: string, ops: Op[], source: ReadSource = "auto", opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const target = await this.pickTargetBackend(filePath, source);
    return target === "live"
      ? this.live.read(filePath, ops, source, opts)
      : this.staged.read(filePath, ops, source, opts);
  }

  async renderPreview(
    filePath: string,
    opts: PreviewOptions = {},
  ): Promise<{ preview: RenderedPreview; source: "staged" | "disk" | "live"; file: string }> {
    const target = await this.pickTargetBackend(filePath, opts.source ?? "auto");
    return target === "live"
      ? this.live.renderPreview(filePath, opts)
      : this.staged.renderPreview(filePath, opts);
  }

  async status(filePath?: string): Promise<{
    mode: "live" | "staged";
    requestedMode: ServerMode;
    effectiveMode: "live" | "staged";
    asepritePath: string;
    dataDir: string;
    autoCommit: boolean;
    live: LiveBridgeStatus & { openSprites?: OpenSpriteInfo[] };
    session?: SessionStatusInfo | null;
    sessions?: SessionStatusInfo[];
  }> {
    const stagedTarget = filePath && !isLiveSentinel(filePath) ? filePath : undefined;
    const stagedInfo = await this.staged.status(stagedTarget);
    const liveStatus = this.bridge.getStatus();
    let openSprites: OpenSpriteInfo[] | undefined;
    if (liveStatus.connected) {
      try {
        const listed = await this.live.listSprites();
        openSprites = listed.sprites;
      } catch {
        // ignore transient query error in status
      }
    }
    return {
      mode: this.effectiveMode,
      requestedMode: this.requestedMode,
      effectiveMode: this.effectiveMode,
      asepritePath: stagedInfo.asepritePath,
      dataDir: stagedInfo.dataDir,
      autoCommit: stagedInfo.autoCommit,
      live: {
        ...liveStatus,
        openSprites,
      },
      ...(stagedTarget ? { session: stagedInfo.session } : { sessions: stagedInfo.sessions }),
    };
  }

  async commit(filePath: string, opts: { force?: boolean; keepSession?: boolean } = {}) {
    if (!isLiveSentinel(filePath)) {
      const absPath = resolveUserPath(filePath);
      if (await this.staged.staging.hasSession(absPath)) {
        return this.staged.commit(filePath, opts);
      }
    }
    if (this.effectiveMode === "live" || isLiveSentinel(filePath)) {
      const saved = await this.live.saveSprite(filePath);
      return {
        committed: saved.saved,
        backup: saved.backup,
        source: "live" as const,
        isModified: saved.isModified,
      };
    }
    return this.staged.commit(filePath, opts);
  }

  async discard(filePath: string) {
    if (!isLiveSentinel(filePath)) {
      const absPath = resolveUserPath(filePath);
      if (await this.staged.staging.hasSession(absPath)) {
        return this.staged.discard(filePath);
      }
    }
    if (this.effectiveMode === "live" || isLiveSentinel(filePath)) {
      const res = await this.live.reloadSprite(filePath);
      return { file: res.reloaded, discarded: res.hadModifications, source: "live" as const };
    }
    return this.staged.discard(filePath);
  }

  private async resolveBackupPath(filePath: string): Promise<string> {
    if (!isLiveSentinel(filePath)) return filePath;
    if (!this.bridge.isConnected()) {
      throw new Error(`Target '${filePath}' requires an active Aseprite Live Bridge connection to resolve its file path.`);
    }
    const { sprites } = await this.live.listSprites();
    let match: OpenSpriteInfo | undefined;
    if (filePath === "@active") {
      match = sprites.find((s) => s.isActive);
    } else if (filePath.startsWith("@index:")) {
      const idx = Number(filePath.slice("@index:".length));
      match = sprites.find((s) => s.index === idx);
    } else if (filePath.startsWith("@name:")) {
      const q = filePath.slice("@name:".length).toLowerCase();
      match = sprites.find((s) => s.name.toLowerCase() === q || s.name.replace(/\.[^.]+$/, "").toLowerCase() === q);
    }
    if (!match) throw new Error(`No open sprite matched target '${filePath}'.`);
    if (!match.hasAssociatedFile || !match.filename) {
      throw new Error(`Sprite '${match.name || filePath}' has not been saved to disk yet and has no backup history.`);
    }
    return match.filename;
  }

  async undoRedo(filePath: string, action: "undo" | "redo", steps = 1, preview?: boolean | PreviewOptions) {
    if (!isLiveSentinel(filePath)) {
      const absPath = resolveUserPath(filePath);
      if (await this.staged.staging.hasSession(absPath)) {
        return this.staged.undoRedo(filePath, action, steps, preview);
      }
    }
    const target = await this.pickTargetBackend(filePath);
    if (target === "live") {
      return this.live.undoRedo(filePath, action, steps, preview);
    }
    return this.staged.undoRedo(filePath, action, steps, preview);
  }

  async listBackups(filePath: string): Promise<{ file: string; backups: BackupEntry[] }> {
    const resolved = await this.resolveBackupPath(filePath);
    return this.staged.listBackups(resolved);
  }

  async rollback(filePath: string, backupId?: string) {
    const resolved = await this.resolveBackupPath(filePath);
    const res = await this.staged.rollback(resolved, backupId);
    let reloadedLive = false;
    if (this.bridge.isConnected()) {
      try {
        await this.live.reloadSprite(resolved);
        reloadedLive = true;
      } catch {
        // File might not be open in Aseprite — totally fine
      }
    }
    return { ...res, reloadedLive };
  }
}
