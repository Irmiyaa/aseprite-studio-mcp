import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

export interface JournalEntry {
  seq: number;
  timestamp: string;
  label: string;
  ops: string[];
  snapshotFile: string;
  hash: string;
}

export interface SessionMeta {
  id: string;
  targetPath: string;
  existedAtStage: boolean;
  baseHash: string | null;
  baseMtimeMs: number | null;
  cursor: number;
  nextSeq: number;
  journal: JournalEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface BackupEntry {
  id: string;
  timestamp: string;
  targetPath: string;
  backupFile: string;
  hash: string;
  sizeBytes: number;
  reason: string;
}

export interface SessionStatusInfo {
  id: string;
  targetPath: string;
  workingPath: string;
  existedAtStage: boolean;
  dirty: boolean;
  diskConflict: boolean;
  diskConflictReason?: string;
  cursor: number;
  canUndo: boolean;
  canRedo: boolean;
  historyCount: number;
  journal: Array<{
    position: number;
    current: boolean;
    timestamp: string;
    label: string;
    ops: string[];
  }>;
  updatedAt: string;
}

function canonicalKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function fileIdFor(absPath: string): string {
  const key = canonicalKey(absPath);
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  const base = path.basename(absPath, path.extname(absPath)).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "sprite";
  return `${base}-${hash}`;
}

export async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Copies src to dst atomically by writing a sibling temp file first. */
export async function copyFileAtomic(src: string, dst: string): Promise<void> {
  const dir = path.dirname(dst);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(dst)}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.copyFile(src, tmp);
    await fs.rename(tmp, dst);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function writeJsonAtomic(dst: string, data: unknown): Promise<void> {
  const dir = path.dirname(dst);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(dst)}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tmp, dst);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export class StagingManager {
  readonly sessionsRoot: string;
  readonly backupsRoot: string;

  constructor(dataDir = config.dataDir) {
    this.sessionsRoot = path.join(dataDir, "sessions");
    this.backupsRoot = path.join(dataDir, "backups");
  }

  sessionDir(targetPath: string): string {
    return path.join(this.sessionsRoot, fileIdFor(targetPath));
  }

  workingPath(targetPath: string): string {
    return path.join(this.sessionDir(targetPath), "working.aseprite");
  }

  metaPath(targetPath: string): string {
    return path.join(this.sessionDir(targetPath), "meta.json");
  }

  snapshotsDir(targetPath: string): string {
    return path.join(this.sessionDir(targetPath), "snapshots");
  }

  backupDir(targetPath: string): string {
    return path.join(this.backupsRoot, fileIdFor(targetPath));
  }

  async loadMeta(targetPath: string): Promise<SessionMeta | null> {
    try {
      const raw = await fs.readFile(this.metaPath(targetPath), "utf8");
      return JSON.parse(raw) as SessionMeta;
    } catch {
      return null;
    }
  }

  async saveMeta(meta: SessionMeta): Promise<void> {
    meta.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.metaPath(meta.targetPath), meta);
  }

  async hasSession(targetPath: string): Promise<boolean> {
    return (await fileExists(this.metaPath(targetPath))) && (await fileExists(this.workingPath(targetPath)));
  }

  /** Ensures an existing file on disk is staged, returning its session metadata. */
  async ensureStaged(targetPath: string): Promise<SessionMeta> {
    const existing = await this.loadMeta(targetPath);
    if (existing && (await fileExists(this.workingPath(targetPath)))) {
      return existing;
    }
    if (!(await fileExists(targetPath))) {
      throw new Error(`File not found: '${targetPath}'. Use create_sprite to create a new sprite first.`);
    }

    const dir = this.sessionDir(targetPath);
    const snapsDir = this.snapshotsDir(targetPath);
    await fs.mkdir(snapsDir, { recursive: true });

    const stat = await fs.stat(targetPath);
    const hash = await sha256File(targetPath);
    const snapFile = "step-0000.aseprite";

    await copyFileAtomic(targetPath, this.workingPath(targetPath));
    await copyFileAtomic(targetPath, path.join(snapsDir, snapFile));

    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id: fileIdFor(targetPath),
      targetPath,
      existedAtStage: true,
      baseHash: hash,
      baseMtimeMs: stat.mtimeMs,
      cursor: 0,
      nextSeq: 1,
      journal: [
        {
          seq: 0,
          timestamp: now,
          label: "initial (from disk)",
          ops: [],
          snapshotFile: snapFile,
          hash,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    await this.saveMeta(meta);
    return meta;
  }

  /**
   * Initializes (or overwrites) a staged session from a freshly created sprite file.
   * If targetPath already exists on disk and overwrite=true, step 0 preserves the original
   * disk copy so both undo and commit-backup remain safe.
   */
  async initFromCreated(
    targetPath: string,
    createdFilePath: string,
    overwrite: boolean,
    label = "create_sprite",
    ops: string[] = ["create_sprite"],
  ): Promise<SessionMeta> {
    const existsOnDisk = await fileExists(targetPath);
    if (existsOnDisk && !overwrite) {
      throw new Error(
        `Target file already exists: '${targetPath}'. Pass overwrite=true to stage a replacement (with automatic backup on commit), or edit it directly.`,
      );
    }

    // Replace any previous staged session cleanly
    const dir = this.sessionDir(targetPath);
    await fs.rm(dir, { recursive: true, force: true });
    const snapsDir = this.snapshotsDir(targetPath);
    await fs.mkdir(snapsDir, { recursive: true });

    const now = new Date().toISOString();
    const createdHash = await sha256File(createdFilePath);

    if (existsOnDisk) {
      const stat = await fs.stat(targetPath);
      const diskHash = await sha256File(targetPath);
      const snap0 = "step-0000.aseprite";
      const snap1 = "step-0001.aseprite";
      await copyFileAtomic(targetPath, path.join(snapsDir, snap0));
      await copyFileAtomic(createdFilePath, path.join(snapsDir, snap1));
      await copyFileAtomic(createdFilePath, this.workingPath(targetPath));

      const meta: SessionMeta = {
        id: fileIdFor(targetPath),
        targetPath,
        existedAtStage: true,
        baseHash: diskHash,
        baseMtimeMs: stat.mtimeMs,
        cursor: 1,
        nextSeq: 2,
        journal: [
          { seq: 0, timestamp: now, label: "original (from disk)", ops: [], snapshotFile: snap0, hash: diskHash },
          { seq: 1, timestamp: now, label, ops, snapshotFile: snap1, hash: createdHash },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await this.saveMeta(meta);
      return meta;
    }

    const snap0 = "step-0000.aseprite";
    await copyFileAtomic(createdFilePath, path.join(snapsDir, snap0));
    await copyFileAtomic(createdFilePath, this.workingPath(targetPath));

    const meta: SessionMeta = {
      id: fileIdFor(targetPath),
      targetPath,
      existedAtStage: false,
      baseHash: null,
      baseMtimeMs: null,
      cursor: 0,
      nextSeq: 1,
      journal: [{ seq: 0, timestamp: now, label, ops, snapshotFile: snap0, hash: createdHash }],
      createdAt: now,
      updatedAt: now,
    };
    await this.saveMeta(meta);
    return meta;
  }

  /** Records a completed mutation from nextFilePath into the session working copy + journal. */
  async recordMutation(targetPath: string, nextFilePath: string, label: string, ops: string[]): Promise<SessionMeta> {
    const meta = await this.loadMeta(targetPath);
    if (!meta) throw new Error(`No staged session found for '${targetPath}'`);

    const snapsDir = this.snapshotsDir(targetPath);
    await fs.mkdir(snapsDir, { recursive: true });

    // Truncate redo tail if cursor is behind the tip
    if (meta.cursor < meta.journal.length - 1) {
      const removed = meta.journal.splice(meta.cursor + 1);
      for (const entry of removed) {
        await fs.rm(path.join(snapsDir, entry.snapshotFile), { force: true }).catch(() => undefined);
      }
    }

    const seq = meta.nextSeq++;
    const snapFile = `step-${String(seq).padStart(4, "0")}.aseprite`;
    const hash = await sha256File(nextFilePath);

    await copyFileAtomic(nextFilePath, path.join(snapsDir, snapFile));
    await copyFileAtomic(nextFilePath, this.workingPath(targetPath));

    meta.journal.push({
      seq,
      timestamp: new Date().toISOString(),
      label,
      ops,
      snapshotFile: snapFile,
      hash,
    });
    meta.cursor = meta.journal.length - 1;

    // Enforce historyLimit (keep index 0 as base when possible, prune oldest intermediate steps)
    const maxEntries = Math.max(2, config.historyLimit + 1);
    while (meta.journal.length > maxEntries) {
      const removeIdx = meta.existedAtStage ? 1 : 0;
      const [pruned] = meta.journal.splice(removeIdx, 1);
      if (pruned) {
        await fs.rm(path.join(snapsDir, pruned.snapshotFile), { force: true }).catch(() => undefined);
      }
      meta.cursor = Math.max(0, meta.cursor - 1);
    }

    await this.saveMeta(meta);
    return meta;
  }

  /** Moves the journal cursor backward (undo) or forward (redo). */
  async stepHistory(targetPath: string, direction: "undo" | "redo", steps = 1): Promise<{ meta: SessionMeta; moved: number }> {
    const meta = await this.loadMeta(targetPath);
    if (!meta) throw new Error(`No staged session found for '${targetPath}'`);

    const count = Math.max(1, Math.floor(steps));
    const targetCursor =
      direction === "undo"
        ? Math.max(0, meta.cursor - count)
        : Math.min(meta.journal.length - 1, meta.cursor + count);

    const moved = Math.abs(targetCursor - meta.cursor);
    if (moved === 0) return { meta, moved: 0 };

    const entry = meta.journal[targetCursor];
    const snapPath = path.join(this.snapshotsDir(targetPath), entry.snapshotFile);
    if (!(await fileExists(snapPath))) {
      throw new Error(`Snapshot missing for history entry #${targetCursor}: ${entry.snapshotFile}`);
    }

    await copyFileAtomic(snapPath, this.workingPath(targetPath));
    meta.cursor = targetCursor;
    await this.saveMeta(meta);
    return { meta, moved };
  }

  async checkDiskConflict(meta: SessionMeta): Promise<{ conflict: boolean; reason?: string }> {
    const existsNow = await fileExists(meta.targetPath);
    if (meta.existedAtStage) {
      if (!existsNow) {
        return { conflict: true, reason: "Target file was deleted on disk after it was staged." };
      }
      const diskHash = await sha256File(meta.targetPath);
      if (meta.baseHash && diskHash !== meta.baseHash) {
        return { conflict: true, reason: "Target file was modified externally on disk after it was staged." };
      }
    } else if (existsNow) {
      return { conflict: true, reason: "A file was created at the target path on disk after staging started." };
    }
    return { conflict: false };
  }

  async createBackup(targetPath: string, reason: string): Promise<BackupEntry | null> {
    if (!(await fileExists(targetPath))) return null;

    const dir = this.backupDir(targetPath);
    await fs.mkdir(dir, { recursive: true });

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const shortId = crypto.randomUUID().slice(0, 8);
    const id = `${stamp}_${shortId}`;
    const backupFile = `${id}.aseprite`;
    const backupPath = path.join(dir, backupFile);

    await copyFileAtomic(targetPath, backupPath);
    const stat = await fs.stat(backupPath);
    const hash = await sha256File(backupPath);

    const entry: BackupEntry = {
      id,
      timestamp: now.toISOString(),
      targetPath,
      backupFile,
      hash,
      sizeBytes: stat.size,
      reason,
    };

    const list = await this.listBackups(targetPath);
    list.unshift(entry);
    while (list.length > config.backupLimit) {
      const removed = list.pop();
      if (removed) {
        await fs.rm(path.join(dir, removed.backupFile), { force: true }).catch(() => undefined);
      }
    }
    await writeJsonAtomic(path.join(dir, "backups.json"), list);
    return entry;
  }

  async listBackups(targetPath: string): Promise<BackupEntry[]> {
    const indexPath = path.join(this.backupDir(targetPath), "backups.json");
    try {
      const raw = await fs.readFile(indexPath, "utf8");
      return JSON.parse(raw) as BackupEntry[];
    } catch {
      return [];
    }
  }

  async commit(
    targetPath: string,
    opts: { force?: boolean; keepSession?: boolean } = {},
  ): Promise<{ committed: string; backup: BackupEntry | null; stepsCommitted: number }> {
    const meta = await this.loadMeta(targetPath);
    if (!meta || !(await fileExists(this.workingPath(targetPath)))) {
      throw new Error(`No staged session found for '${targetPath}'`);
    }

    const conflict = await this.checkDiskConflict(meta);
    if (conflict.conflict && !opts.force) {
      throw new Error(
        `Commit aborted due to disk conflict: ${conflict.reason} Use force=true to overwrite (a backup will be created first), or discard_changes to drop staged edits.`,
      );
    }

    const backup = await this.createBackup(targetPath, conflict.conflict ? "pre-force-commit" : "pre-commit");
    await copyFileAtomic(this.workingPath(targetPath), targetPath);

    const stepsCommitted = meta.existedAtStage ? meta.cursor : meta.cursor + 1;

    if (opts.keepSession) {
      const newHash = await sha256File(targetPath);
      const stat = await fs.stat(targetPath);
      await this.discard(targetPath);
      // Re-stage cleanly from the committed file
      const dir = this.sessionDir(targetPath);
      const snapsDir = this.snapshotsDir(targetPath);
      await fs.mkdir(snapsDir, { recursive: true });
      const snap0 = "step-0000.aseprite";
      await copyFileAtomic(targetPath, this.workingPath(targetPath));
      await copyFileAtomic(targetPath, path.join(snapsDir, snap0));
      const now = new Date().toISOString();
      await this.saveMeta({
        id: fileIdFor(targetPath),
        targetPath,
        existedAtStage: true,
        baseHash: newHash,
        baseMtimeMs: stat.mtimeMs,
        cursor: 0,
        nextSeq: 1,
        journal: [{ seq: 0, timestamp: now, label: "committed checkpoint", ops: [], snapshotFile: snap0, hash: newHash }],
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await this.discard(targetPath);
    }

    return { committed: targetPath, backup, stepsCommitted };
  }

  async discard(targetPath: string): Promise<boolean> {
    const dir = this.sessionDir(targetPath);
    if (!(await fileExists(dir))) return false;
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  }

  async rollback(
    targetPath: string,
    backupId?: string,
  ): Promise<{ restoredFrom: BackupEntry; preRollbackBackup: BackupEntry | null; discardedStaged: boolean }> {
    const list = await this.listBackups(targetPath);
    if (list.length === 0) {
      throw new Error(`No backups found for '${targetPath}'.`);
    }
    const target = backupId ? list.find((b) => b.id === backupId) : list[0];
    if (!target) {
      throw new Error(`Backup '${backupId}' not found. Available IDs: ${list.map((b) => b.id).join(", ")}`);
    }
    const backupPath = path.join(this.backupDir(targetPath), target.backupFile);
    if (!(await fileExists(backupPath))) {
      throw new Error(`Backup file is missing on disk: ${backupPath}`);
    }

    const preRollbackBackup = await this.createBackup(targetPath, `pre-rollback-to-${target.id}`);
    await copyFileAtomic(backupPath, targetPath);
    const discardedStaged = await this.discard(targetPath);
    return { restoredFrom: target, preRollbackBackup, discardedStaged };
  }

  async getSessionStatus(targetPath: string): Promise<SessionStatusInfo | null> {
    const meta = await this.loadMeta(targetPath);
    if (!meta || !(await fileExists(this.workingPath(targetPath)))) return null;
    const conflict = await this.checkDiskConflict(meta);
    const current = meta.journal[meta.cursor];
    const dirty = !meta.existedAtStage || !meta.baseHash || (current ? current.hash !== meta.baseHash : meta.cursor > 0);
    return {
      id: meta.id,
      targetPath: meta.targetPath,
      workingPath: this.workingPath(targetPath),
      existedAtStage: meta.existedAtStage,
      dirty,
      diskConflict: conflict.conflict,
      diskConflictReason: conflict.reason,
      cursor: meta.cursor,
      canUndo: meta.cursor > 0,
      canRedo: meta.cursor < meta.journal.length - 1,
      historyCount: meta.journal.length,
      journal: meta.journal.map((entry, idx) => ({
        position: idx,
        current: idx === meta.cursor,
        timestamp: entry.timestamp,
        label: entry.label,
        ops: entry.ops,
      })),
      updatedAt: meta.updatedAt,
    };
  }

  async listSessions(): Promise<SessionStatusInfo[]> {
    if (!(await fileExists(this.sessionsRoot))) return [];
    const dirs = await fs.readdir(this.sessionsRoot, { withFileTypes: true });
    const out: SessionStatusInfo[] = [];
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const metaFile = path.join(this.sessionsRoot, d.name, "meta.json");
      try {
        const meta = JSON.parse(await fs.readFile(metaFile, "utf8")) as SessionMeta;
        const status = await this.getSessionStatus(meta.targetPath);
        if (status) out.push(status);
      } catch {
        // ignore broken dirs
      }
    }
    return out;
  }
}
