import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Directory that holds ops.lua and batch.lua. */
export const LUA_DIR = path.resolve(here, "..", "lua");

function detectAseprite(): string {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    candidates.push(
      path.join(pf, "Aseprite", "Aseprite.exe"),
      path.join(pf86, "Steam", "steamapps", "common", "Aseprite", "Aseprite.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Aseprite", "Aseprite.exe"),
      "C:\\Aseprite\\build\\bin\\aseprite.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Aseprite.app/Contents/MacOS/aseprite",
      path.join(os.homedir(), "Library/Application Support/Steam/steamapps/common/Aseprite/Aseprite.app/Contents/MacOS/aseprite"),
    );
  } else {
    candidates.push("/usr/bin/aseprite", "/usr/local/bin/aseprite", path.join(os.homedir(), ".steam/steam/steamapps/common/Aseprite/aseprite"));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return "aseprite"; // fall back to PATH
}

function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function numNonNeg(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

export type ServerMode = "auto" | "live" | "staged";

function parseMode(raw: string | undefined): ServerMode {
  const m = (raw ?? "auto").trim().toLowerCase();
  if (m === "live" || m === "staged" || m === "auto") return m;
  return "auto";
}

const initialMode = parseMode(process.env.ASEPRITE_MCP_MODE);
const wsDisabledEnv = /^(0|false|no|off)$/i.test(process.env.ASEPRITE_MCP_WS_ENABLED ?? "");

export const config = {
  asepritePath: process.env.ASEPRITE_PATH || detectAseprite(),
  dataDir: process.env.ASEPRITE_MCP_DATA_DIR || path.join(os.homedir(), ".aseprite-studio-mcp"),
  workDir: process.env.ASEPRITE_MCP_WORKDIR || process.cwd(),
  timeoutMs: num("ASEPRITE_MCP_TIMEOUT_MS", 120_000),
  historyLimit: num("ASEPRITE_MCP_HISTORY_LIMIT", 50),
  backupLimit: num("ASEPRITE_MCP_BACKUP_LIMIT", 20),
  autoCommit: /^(1|true|yes)$/i.test(process.env.ASEPRITE_MCP_AUTOCOMMIT ?? ""),
  mode: initialMode,
  wsEnabled: !wsDisabledEnv && initialMode !== "staged",
  wsHost: process.env.ASEPRITE_MCP_WS_HOST || "127.0.0.1",
  wsPort: numNonNeg("ASEPRITE_MCP_WS_PORT", 49210),
  wsToken: process.env.ASEPRITE_MCP_WS_TOKEN || "",
  liveTimeoutMs: num("ASEPRITE_MCP_LIVE_TIMEOUT_MS", 30_000),
  allowedDirs: (process.env.ASEPRITE_MCP_ALLOWED_DIRS ?? "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(d)),
};

/**
 * Returns true if the target refers to an open sprite inside Aseprite Live Bridge
 * rather than a filesystem path (e.g. "@active", "@index:1", "@name:Sprite-0001").
 */
export function isLiveSentinel(p: string | undefined | null): boolean {
  if (!p || typeof p !== "string") return false;
  return p === "@active" || p.startsWith("@index:") || p.startsWith("@name:");
}

/** Resolves a user-supplied path and enforces ASEPRITE_MCP_ALLOWED_DIRS. */
export function resolveUserPath(p: string): string {
  if (!p || typeof p !== "string") throw new Error("a file path is required");
  const abs = path.resolve(config.workDir, p);
  if (config.allowedDirs.length > 0) {
    const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
    const ok = config.allowedDirs.some((d) => {
      const rel = path.relative(norm(d), norm(abs));
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
    if (!ok) throw new Error(`path '${abs}' is outside ASEPRITE_MCP_ALLOWED_DIRS`);
  }
  return abs;
}
