import fs from "node:fs/promises";
import path from "node:path";
import {
  type AsepriteBackend,
  createTempFile,
  type ExecResult,
  type PreviewOptions,
  previewOpArgs,
  readAndRemovePng,
  type ReadSource,
  type RenderedPreview,
  toLuaPath,
} from "./backend.js";
import { config, isLiveSentinel, resolveUserPath } from "./config.js";
import type { LiveBridgeServer } from "./live-bridge.js";
import type { Op } from "./runner.js";
import { type BackupEntry, fileExists, type StagingManager } from "./staging.js";

export interface OpenSpriteInfo {
  index: number;
  filename: string;
  name: string;
  width: number;
  height: number;
  frames: number;
  layers: number;
  colorMode: string;
  isModified: boolean;
  hasAssociatedFile: boolean;
  isActive: boolean;
}

interface LiveExecRpcResult {
  results?: Array<Record<string, unknown>>;
  mutated?: boolean;
  saved?: boolean;
  width?: number;
  height?: number;
  frames?: number;
  filename?: string;
  isModified?: boolean;
  hasAssociatedFile?: boolean;
  preview?: Record<string, unknown>;
}

interface LiveUndoRpcResult {
  filename?: string;
  action: "undo" | "redo";
  stepsRequested: number;
  stepsApplied: number;
  isModified?: boolean;
  preview?: Record<string, unknown>;
}

interface LiveSaveRpcResult {
  saved: string;
  isModified: boolean;
  hasAssociatedFile: boolean;
}

interface LiveReloadRpcResult {
  reloaded: string;
  hadModifications: boolean;
}

function resolveLiveTarget(filePath: string): { target: string; absPath: string | null; isSentinel: boolean } {
  if (isLiveSentinel(filePath)) {
    return { target: filePath, absPath: null, isSentinel: true };
  }
  const absPath = resolveUserPath(filePath);
  return { target: toLuaPath(absPath), absPath, isSentinel: false };
}

/**
 * Executes MCP operations directly inside a running Aseprite GUI session
 * via the local WebSocket Live Bridge extension, with native app.transaction()
 * Ctrl+Z undo and automatic pre-save disk backups.
 */
export class LiveBackend implements AsepriteBackend {
  readonly mode = "live" as const;

  constructor(
    readonly bridge: LiveBridgeServer,
    private readonly staging: StagingManager,
  ) {}

  async createSprite(
    filePath: string,
    createArgs: Record<string, unknown>,
    opts: { overwrite?: boolean; autoCommit?: boolean; preview?: boolean | PreviewOptions } = {},
  ): Promise<ExecResult> {
    const { target, absPath, isSentinel } = resolveLiveTarget(filePath);
    if (absPath && (await fileExists(absPath)) && !opts.overwrite) {
      throw new Error(
        `Target file already exists on disk: '${absPath}'. Pass overwrite=true to replace it (existing file is backed up before saving).`,
      );
    }

    const shouldSave = !isSentinel && (opts.autoCommit ?? config.autoCommit);
    if (shouldSave && absPath) {
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await this.staging.createBackup(absPath, "pre-live-create-overwrite");
    }

    const previewPng = opts.preview ? await createTempFile("png") : null;
    const t0 = Date.now();
    try {
      const rpc = await this.bridge.call<LiveExecRpcResult>("create", {
        file: isSentinel ? undefined : target,
        create: createArgs,
        overwrite: Boolean(opts.overwrite),
        save: shouldSave,
        savePath: shouldSave && absPath ? toLuaPath(absPath) : undefined,
        preview: previewPng ? previewOpArgs(previewPng, opts.preview) : undefined,
      });

      let preview: RenderedPreview | undefined;
      if (previewPng && rpc.preview) {
        preview = await readAndRemovePng(previewPng, rpc.preview);
      }

      const resolvedFile = rpc.filename || absPath || target;
      return {
        file: resolvedFile,
        source: "live",
        mutated: true,
        results: [{ created: resolvedFile, width: rpc.width, height: rpc.height, frames: rpc.frames, saved: Boolean(rpc.saved) }],
        sprite: { width: rpc.width ?? 0, height: rpc.height ?? 0, frames: rpc.frames ?? 1 },
        live: {
          spriteFilename: resolvedFile,
          isModified: Boolean(rpc.isModified),
          hasAssociatedFile: Boolean(rpc.hasAssociatedFile),
          transactionLabel: "create_sprite",
          saved: Boolean(rpc.saved),
          elapsedMs: Date.now() - t0,
        },
        preview,
      };
    } finally {
      if (previewPng) await fs.rm(previewPng, { force: true }).catch(() => undefined);
    }
  }

  async mutate(
    filePath: string,
    ops: Op[],
    opts: { label: string; autoCommit?: boolean; preview?: boolean | PreviewOptions; timeoutMs?: number },
  ): Promise<ExecResult> {
    if (ops.length === 0) throw new Error("At least one operation is required.");
    const { target, absPath, isSentinel } = resolveLiveTarget(filePath);
    const shouldSave = opts.autoCommit ?? config.autoCommit;

    let effectiveSave = shouldSave && !isSentinel;
    let effectiveSavePath = shouldSave && absPath ? toLuaPath(absPath) : undefined;

    if (shouldSave && absPath) {
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await this.staging.createBackup(absPath, "pre-live-autocommit");
    } else if (shouldSave && isSentinel) {
      const { sprites } = await this.listSprites();
      let match: OpenSpriteInfo | undefined;
      if (target === "@active") {
        match = sprites.find((s) => s.isActive);
      } else if (target.startsWith("@index:")) {
        match = sprites.find((s) => s.index === Number(target.slice("@index:".length)));
      } else if (target.startsWith("@name:")) {
        const q = target.slice("@name:".length).toLowerCase();
        match = sprites.find((s) => s.name.toLowerCase() === q || s.name.replace(/\.[^.]+$/, "").toLowerCase() === q);
      }
      if (match?.hasAssociatedFile && match.filename) {
        if (await fileExists(match.filename)) {
          await this.staging.createBackup(match.filename, "pre-live-autocommit");
        }
        effectiveSave = true;
        effectiveSavePath = toLuaPath(match.filename);
      }
    }

    const previewPng = opts.preview ? await createTempFile("png") : null;
    const t0 = Date.now();
    try {
      const rpc = await this.bridge.call<LiveExecRpcResult>(
        "exec",
        {
          file: target,
          ops,
          label: opts.label,
          save: effectiveSave,
          savePath: effectiveSavePath,
          preview: previewPng ? previewOpArgs(previewPng, opts.preview) : undefined,
        },
        opts.timeoutMs,
      );

      let preview: RenderedPreview | undefined;
      if (previewPng && rpc.preview) {
        preview = await readAndRemovePng(previewPng, rpc.preview);
      }

      const resolvedFile = rpc.filename || absPath || target;
      return {
        file: resolvedFile,
        source: "live",
        mutated: Boolean(rpc.mutated),
        results: Array.isArray(rpc.results) ? rpc.results : [],
        sprite: { width: rpc.width ?? 0, height: rpc.height ?? 0, frames: rpc.frames ?? 1 },
        live: {
          spriteFilename: resolvedFile,
          isModified: Boolean(rpc.isModified),
          hasAssociatedFile: Boolean(rpc.hasAssociatedFile),
          transactionLabel: opts.label,
          saved: Boolean(rpc.saved),
          elapsedMs: Date.now() - t0,
        },
        preview,
      };
    } finally {
      if (previewPng) await fs.rm(previewPng, { force: true }).catch(() => undefined);
    }
  }

  async read(filePath: string, ops: Op[], _source: ReadSource = "live", opts?: { timeoutMs?: number }): Promise<ExecResult> {
    if (ops.length === 0) throw new Error("At least one operation is required.");
    const { target, absPath } = resolveLiveTarget(filePath);
    const t0 = Date.now();

    const rpc = await this.bridge.call<LiveExecRpcResult>(
      "exec",
      {
        file: target,
        ops,
        readOnly: true,
      },
      opts?.timeoutMs,
    );

    const resolvedFile = rpc.filename || absPath || target;
    return {
      file: resolvedFile,
      source: "live",
      mutated: false,
      results: Array.isArray(rpc.results) ? rpc.results : [],
      sprite: { width: rpc.width ?? 0, height: rpc.height ?? 0, frames: rpc.frames ?? 1 },
      live: {
        spriteFilename: resolvedFile,
        isModified: Boolean(rpc.isModified),
        hasAssociatedFile: Boolean(rpc.hasAssociatedFile),
        elapsedMs: Date.now() - t0,
      },
    };
  }

  async renderPreview(
    filePath: string,
    opts: PreviewOptions = {},
  ): Promise<{ preview: RenderedPreview; source: "live"; file: string }> {
    const { target, absPath } = resolveLiveTarget(filePath);
    const pngPath = await createTempFile("png");
    try {
      const rpc = await this.bridge.call<LiveExecRpcResult>("exec", {
        file: target,
        ops: [],
        readOnly: true,
        preview: previewOpArgs(pngPath, opts),
      });
      const preview = await readAndRemovePng(pngPath, rpc.preview ?? {});
      return { preview, source: "live", file: rpc.filename || absPath || target };
    } finally {
      await fs.rm(pngPath, { force: true }).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------
  // Live-specific sprite & session controls
  // -------------------------------------------------------------------------

  async ping(): Promise<{ pong: true; latencyMs: number; asepriteVersion?: string; apiVersion?: number }> {
    const t0 = Date.now();
    const res = await this.bridge.call<{ pong?: boolean; asepriteVersion?: string; apiVersion?: number }>("ping", {}, 5_000);
    return {
      pong: true,
      latencyMs: Date.now() - t0,
      asepriteVersion: res.asepriteVersion,
      apiVersion: res.apiVersion,
    };
  }

  async listSprites(): Promise<{ activeIndex: number | null; sprites: OpenSpriteInfo[] }> {
    const res = await this.bridge.call<{ activeIndex?: number | null; sprites?: unknown }>("list_sprites", {});
    return {
      activeIndex: typeof res.activeIndex === "number" ? res.activeIndex : null,
      sprites: Array.isArray(res.sprites) ? (res.sprites as OpenSpriteInfo[]) : [],
    };
  }

  async activateSprite(filePath: string): Promise<{ activated: OpenSpriteInfo }> {
    const { target } = resolveLiveTarget(filePath);
    return this.bridge.call<{ activated: OpenSpriteInfo }>("activate_sprite", { file: target });
  }

  async openSprite(filePath: string): Promise<{ opened: OpenSpriteInfo }> {
    const absPath = resolveUserPath(filePath);
    if (!(await fileExists(absPath))) {
      throw new Error(`File not found on disk: '${absPath}'.`);
    }
    return this.bridge.call<{ opened: OpenSpriteInfo }>("open_sprite", { file: toLuaPath(absPath) });
  }

  async saveSprite(
    filePath: string,
    saveAsPath?: string,
  ): Promise<{ saved: string; backup: BackupEntry | null; isModified: boolean; source: "live" }> {
    const { target, absPath } = resolveLiveTarget(filePath);
    const destAbs = saveAsPath ? resolveUserPath(saveAsPath) : absPath;

    let backup: BackupEntry | null = null;
    if (destAbs) {
      await fs.mkdir(path.dirname(destAbs), { recursive: true });
      backup = await this.staging.createBackup(destAbs, "pre-live-save");
    } else {
      // Saving "@active" — inspect active sprite filename first so we can back up existing file on disk
      const listed = await this.listSprites();
      const active = listed.sprites.find((s) => s.isActive);
      if (active?.hasAssociatedFile && active.filename && (await fileExists(active.filename))) {
        backup = await this.staging.createBackup(active.filename, "pre-live-save");
      }
    }

    const res = await this.bridge.call<LiveSaveRpcResult>("save_sprite", {
      file: target,
      saveAs: destAbs ? toLuaPath(destAbs) : undefined,
    });
    return {
      saved: res.saved,
      backup,
      isModified: Boolean(res.isModified),
      source: "live",
    };
  }

  async closeSprite(filePath: string, force = false): Promise<{ closed: string; wasModified: boolean }> {
    const { target } = resolveLiveTarget(filePath);
    return this.bridge.call<{ closed: string; wasModified: boolean }>("close_sprite", { file: target, force });
  }

  async reloadSprite(filePath: string): Promise<LiveReloadRpcResult> {
    const { target } = resolveLiveTarget(filePath);
    return this.bridge.call<LiveReloadRpcResult>("reload_sprite", { file: target });
  }

  async undoRedo(
    filePath: string,
    action: "undo" | "redo",
    steps = 1,
    preview?: boolean | PreviewOptions,
  ): Promise<{
    file: string;
    source: "live";
    action: "undo" | "redo";
    moved: number;
    isModified: boolean;
    preview?: RenderedPreview;
  }> {
    const { target, absPath } = resolveLiveTarget(filePath);
    const previewPng = preview ? await createTempFile("png") : null;
    try {
      const res = await this.bridge.call<LiveUndoRpcResult>("undo_redo", {
        file: target,
        action,
        steps,
        preview: previewPng ? previewOpArgs(previewPng, preview) : undefined,
      });
      let rendered: RenderedPreview | undefined;
      if (previewPng && res.preview) {
        rendered = await readAndRemovePng(previewPng, res.preview);
      }
      return {
        file: res.filename || absPath || target,
        source: "live",
        action,
        moved: res.stepsApplied ?? steps,
        isModified: Boolean(res.isModified),
        preview: rendered,
      };
    } finally {
      if (previewPng) await fs.rm(previewPng, { force: true }).catch(() => undefined);
    }
  }
}
