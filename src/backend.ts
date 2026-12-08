import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config, resolveUserPath } from "./config.js";
import { exclusive, type Op, runBatch } from "./runner.js";
import { type BackupEntry, fileExists, type SessionStatusInfo, StagingManager } from "./staging.js";

export type ReadSource = "auto" | "staged" | "disk" | "live";

export interface PreviewRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreviewOptions {
  frame?: number;
  frames?: string | number | number[];
  tag?: string;
  scale?: number;
  background?: string;
  grid?: boolean;
  layer?: string;
  onion?: boolean;
  onionNext?: boolean;
  columns?: number;
  maxSize?: number;
  region?: PreviewRegion | "auto";
  regionPadding?: number;
  source?: ReadSource;
}

export interface RenderedPreview {
  base64: string;
  mimeType: "image/png";
  width: number;
  height: number;
  scale: number;
  frames: number[];
}

export interface LiveExecInfo {
  spriteFilename: string;
  isModified: boolean;
  hasAssociatedFile: boolean;
  transactionLabel?: string;
  saved?: boolean;
  elapsedMs?: number;
}

export interface ExecResult {
  file: string;
  source: "staged" | "disk" | "live";
  mutated: boolean;
  results: Array<Record<string, unknown>>;
  sprite?: { width: number; height: number; frames: number };
  staging?: {
    dirty: boolean;
    cursor: number;
    canUndo: boolean;
    canRedo: boolean;
    autoCommitted?: boolean;
  };
  live?: LiveExecInfo;
  preview?: RenderedPreview;
}

/**
 * Common backend contract so StagedBackend, LiveBackend, and HybridBackend
 * share the exact same MCP tool surface.
 */
export interface AsepriteBackend {
  readonly mode: "staged" | "live" | "auto";
  createSprite(
    filePath: string,
    createArgs: Record<string, unknown>,
    opts?: { overwrite?: boolean; autoCommit?: boolean; preview?: boolean | PreviewOptions },
  ): Promise<ExecResult>;
  mutate(
    filePath: string,
    ops: Op[],
    opts: { label: string; autoCommit?: boolean; preview?: boolean | PreviewOptions; timeoutMs?: number },
  ): Promise<ExecResult>;
  read(filePath: string, ops: Op[], source?: ReadSource, opts?: { timeoutMs?: number }): Promise<ExecResult>;
  renderPreview(
    filePath: string,
    opts?: PreviewOptions,
  ): Promise<{ preview: RenderedPreview; source: "staged" | "disk" | "live"; file: string }>;
}

export const toLuaPath = (p: string) => p.replace(/\\/g, "/");

export async function createTempFile(ext: string): Promise<string> {
  const dir = path.join(config.dataDir, "tmp");
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${crypto.randomUUID()}.${ext}`);
}

export function previewOpArgs(outPath: string, opts?: boolean | PreviewOptions): Record<string, unknown> {
  const o: PreviewOptions = typeof opts === "object" && opts !== null ? opts : {};
  return {
    output: toLuaPath(outPath),
    frame: o.frame,
    frames: o.tag ? undefined : (o.frames ?? (o.frame == null ? "auto" : undefined)),
    tag: o.tag,
    scale: o.scale,
    background: o.background,
    grid: o.grid,
    layer: o.layer,
    onion: o.onion,
    onionNext: o.onionNext,
    columns: o.columns,
    maxSize: o.maxSize,
    region: o.region,
    regionPadding: o.regionPadding,
  };
}

export async function readAndRemovePng(pngPath: string, meta: Record<string, unknown>): Promise<RenderedPreview> {
  try {
    const buf = await fs.readFile(pngPath);
    return {
      base64: buf.toString("base64"),
      mimeType: "image/png",
      width: Number(meta.width ?? 0),
      height: Number(meta.height ?? 0),
      scale: Number(meta.scale ?? 1),
      frames: Array.isArray(meta.frames) ? (meta.frames as number[]) : [1],
    };
  } finally {
    await fs.rm(pngPath, { force: true }).catch(() => undefined);
  }
}

export class StagedBackend implements AsepriteBackend {
  readonly mode = "staged" as const;
  readonly staging: StagingManager;

  constructor(staging = new StagingManager()) {
    this.staging = staging;
  }

  private async tempFile(ext: string): Promise<string> {
    const dir = path.join(config.dataDir, "tmp");
    await fs.mkdir(dir, { recursive: true });
    return path.join(dir, `${crypto.randomUUID()}.${ext}`);
  }

  private async resolveInputFile(absPath: string, source: ReadSource = "auto"): Promise<{ inputPath: string; resolvedSource: "staged" | "disk" }> {
    const staged = await this.staging.hasSession(absPath);
    if (source === "staged") {
      if (!staged) throw new Error(`No staged session found for '${absPath}'.`);
      return { inputPath: this.staging.workingPath(absPath), resolvedSource: "staged" };
    }
    if (source === "disk") {
      if (!(await fileExists(absPath))) throw new Error(`File not found on disk: '${absPath}'.`);
      return { inputPath: absPath, resolvedSource: "disk" };
    }
    if (staged) return { inputPath: this.staging.workingPath(absPath), resolvedSource: "staged" };
    if (!(await fileExists(absPath))) throw new Error(`File not found: '${absPath}'.`);
    return { inputPath: absPath, resolvedSource: "disk" };
  }

  async createSprite(
    filePath: string,
    createArgs: Record<string, unknown>,
    opts: { overwrite?: boolean; autoCommit?: boolean; preview?: boolean | PreviewOptions } = {},
  ): Promise<ExecResult> {
    const absPath = resolveUserPath(filePath);
    return exclusive(async () => {
      if ((await fileExists(absPath)) && !opts.overwrite) {
        throw new Error(
          `Target file already exists: '${absPath}'. Pass overwrite=true to stage a replacement (previous file is backed up on commit).`,
        );
      }
      const nextAse = await this.tempFile("aseprite");
      const previewPng = opts.preview ? await this.tempFile("png") : null;
      const ops: Op[] = [];
      if (previewPng) {
        ops.push({ op: "render_preview", args: previewOpArgs(previewPng, opts.preview) });
      }
      try {
        const res = await runBatch({ create: createArgs, ops, save: true, savePath: nextAse });
        if (!res.ok) throw new Error(res.error || "Aseprite failed to create sprite");

        const meta = await this.staging.initFromCreated(absPath, nextAse, Boolean(opts.overwrite));
        let preview: RenderedPreview | undefined;
        if (previewPng && res.results && res.results[0]) {
          preview = await readAndRemovePng(previewPng, res.results[0]);
        }

        const shouldAutoCommit = opts.autoCommit ?? config.autoCommit;
        if (shouldAutoCommit) {
          await this.staging.commit(absPath, { force: Boolean(opts.overwrite) });
        }

        return {
          file: absPath,
          source: shouldAutoCommit ? "disk" : "staged",
          mutated: true,
          results: [{ created: absPath, width: res.width, height: res.height, frames: res.frames }],
          sprite: { width: res.width ?? 0, height: res.height ?? 0, frames: res.frames ?? 1 },
          staging: shouldAutoCommit
            ? { dirty: false, cursor: 0, canUndo: false, canRedo: false, autoCommitted: true }
            : { dirty: true, cursor: meta.cursor, canUndo: meta.cursor > 0, canRedo: false, autoCommitted: false },
          preview,
        };
      } finally {
        await fs.rm(nextAse, { force: true }).catch(() => undefined);
        if (previewPng) await fs.rm(previewPng, { force: true }).catch(() => undefined);
      }
    });
  }

  async mutate(
    filePath: string,
    ops: Op[],
    opts: { label: string; autoCommit?: boolean; preview?: boolean | PreviewOptions; timeoutMs?: number },
  ): Promise<ExecResult> {
    const absPath = resolveUserPath(filePath);
    if (ops.length === 0) throw new Error("At least one operation is required.");

    return exclusive(async () => {
      await this.staging.ensureStaged(absPath);
      const working = this.staging.workingPath(absPath);
      const nextAse = await this.tempFile("aseprite");
      const previewPng = opts.preview ? await this.tempFile("png") : null;

      const fullOps: Op[] = [...ops];
      if (previewPng) {
        fullOps.push({ op: "render_preview", args: previewOpArgs(previewPng, opts.preview) });
      }

      try {
        const res = await runBatch({ file: working, ops: fullOps, save: true, savePath: nextAse, timeoutMs: opts.timeoutMs });
        if (!res.ok) throw new Error(res.error || "Aseprite operation failed");

        const allResults = res.results ?? [];
        let preview: RenderedPreview | undefined;
        let opResults = allResults;
        if (previewPng) {
          const previewMeta = allResults[allResults.length - 1] ?? {};
          opResults = allResults.slice(0, -1);
          preview = await readAndRemovePng(previewPng, previewMeta);
        }

        let stagingInfo: ExecResult["staging"];
        const didMutate = Boolean(res.mutated);
        if (didMutate) {
          const meta = await this.staging.recordMutation(
            absPath,
            nextAse,
            opts.label,
            ops.map((o) => o.op),
          );
          const shouldAutoCommit = opts.autoCommit ?? config.autoCommit;
          if (shouldAutoCommit) {
            await this.staging.commit(absPath);
            stagingInfo = { dirty: false, cursor: 0, canUndo: false, canRedo: false, autoCommitted: true };
          } else {
            const status = await this.staging.getSessionStatus(absPath);
            stagingInfo = {
              dirty: status?.dirty ?? true,
              cursor: meta.cursor,
              canUndo: meta.cursor > 0,
              canRedo: meta.cursor < meta.journal.length - 1,
              autoCommitted: false,
            };
          }
        } else {
          const status = await this.staging.getSessionStatus(absPath);
          stagingInfo = status
            ? { dirty: status.dirty, cursor: status.cursor, canUndo: status.canUndo, canRedo: status.canRedo }
            : undefined;
        }

        return {
          file: absPath,
          source: stagingInfo?.autoCommitted ? "disk" : "staged",
          mutated: didMutate,
          results: opResults,
          sprite: { width: res.width ?? 0, height: res.height ?? 0, frames: res.frames ?? 1 },
          staging: stagingInfo,
          preview,
        };
      } finally {
        await fs.rm(nextAse, { force: true }).catch(() => undefined);
        if (previewPng) await fs.rm(previewPng, { force: true }).catch(() => undefined);
      }
    });
  }

  async read(filePath: string, ops: Op[], source: ReadSource = "auto", opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const absPath = resolveUserPath(filePath);
    return exclusive(async () => {
      const { inputPath, resolvedSource } = await this.resolveInputFile(absPath, source);
      const res = await runBatch({ file: inputPath, ops, save: false, timeoutMs: opts?.timeoutMs });
      if (!res.ok) throw new Error(res.error || "Aseprite read operation failed");
      return {
        file: absPath,
        source: resolvedSource,
        mutated: false,
        results: res.results ?? [],
        sprite: { width: res.width ?? 0, height: res.height ?? 0, frames: res.frames ?? 1 },
      };
    });
  }

  async renderPreview(
    filePath: string,
    opts: PreviewOptions = {},
  ): Promise<{ preview: RenderedPreview; source: "staged" | "disk"; file: string }> {
    const absPath = resolveUserPath(filePath);
    return exclusive(async () => {
      const { inputPath, resolvedSource } = await this.resolveInputFile(absPath, opts.source ?? "auto");
      const pngPath = await this.tempFile("png");
      try {
        const res = await runBatch({
          file: inputPath,
          ops: [{ op: "render_preview", args: previewOpArgs(pngPath, opts) }],
          save: false,
        });
        if (!res.ok) throw new Error(res.error || "Aseprite preview render failed");
        const preview = await readAndRemovePng(pngPath, res.results?.[0] ?? {});
        return { preview, source: resolvedSource, file: absPath };
      } finally {
        await fs.rm(pngPath, { force: true }).catch(() => undefined);
      }
    });
  }

  // Staging lifecycle helpers (serialized through exclusive queue)

  async status(filePath?: string): Promise<{
    mode: "staged";
    asepritePath: string;
    dataDir: string;
    autoCommit: boolean;
    session?: SessionStatusInfo | null;
    sessions?: SessionStatusInfo[];
  }> {
    return exclusive(async () => {
      const base = {
        mode: this.mode,
        asepritePath: config.asepritePath,
        dataDir: config.dataDir,
        autoCommit: config.autoCommit,
      };
      if (filePath) {
        const abs = resolveUserPath(filePath);
        return { ...base, session: await this.staging.getSessionStatus(abs) };
      }
      return { ...base, sessions: await this.staging.listSessions() };
    });
  }

  async commit(filePath: string, opts: { force?: boolean; keepSession?: boolean } = {}) {
    const abs = resolveUserPath(filePath);
    return exclusive(() => this.staging.commit(abs, opts));
  }

  async discard(filePath: string) {
    const abs = resolveUserPath(filePath);
    return exclusive(async () => ({ file: abs, discarded: await this.staging.discard(abs) }));
  }

  async undoRedo(filePath: string, action: "undo" | "redo", steps = 1, preview?: boolean | PreviewOptions) {
    const abs = resolveUserPath(filePath);
    return exclusive(async () => {
      const { meta, moved } = await this.staging.stepHistory(abs, action, steps);
      const status = await this.staging.getSessionStatus(abs);
      let rendered: RenderedPreview | undefined;
      if (preview) {
        const pngPath = await this.tempFile("png");
        try {
          const res = await runBatch({
            file: this.staging.workingPath(abs),
            ops: [{ op: "render_preview", args: previewOpArgs(pngPath, preview) }],
            save: false,
          });
          if (res.ok) rendered = await readAndRemovePng(pngPath, res.results?.[0] ?? {});
        } finally {
          await fs.rm(pngPath, { force: true }).catch(() => undefined);
        }
      }
      return {
        file: abs,
        action,
        moved,
        cursor: meta.cursor,
        currentStep: meta.journal[meta.cursor]?.label,
        canUndo: status?.canUndo ?? false,
        canRedo: status?.canRedo ?? false,
        dirty: status?.dirty ?? true,
        preview: rendered,
      };
    });
  }

  async listBackups(filePath: string): Promise<{ file: string; backups: BackupEntry[] }> {
    const abs = resolveUserPath(filePath);
    return exclusive(async () => ({ file: abs, backups: await this.staging.listBackups(abs) }));
  }

  async rollback(filePath: string, backupId?: string) {
    const abs = resolveUserPath(filePath);
    return exclusive(() => this.staging.rollback(abs, backupId));
  }
}
