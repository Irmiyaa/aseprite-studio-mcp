import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config, LUA_DIR } from "./config.js";

export interface Op {
  op: string;
  args?: Record<string, unknown>;
}

export interface BatchRequest {
  file?: string;
  create?: Record<string, unknown>;
  ops: Op[];
  save: boolean;
  savePath?: string;
  timeoutMs?: number;
}

export interface BatchResponse {
  ok: boolean;
  error?: string;
  results?: Array<Record<string, unknown>>;
  mutated?: boolean;
  width?: number;
  height?: number;
  frames?: number;
}

const toLuaPath = (p: string) => p.replace(/\\/g, "/");

/** Runs one headless Aseprite process that executes `req.ops` on one sprite. */
export async function runBatch(req: BatchRequest): Promise<BatchResponse> {
  const tmpDir = path.join(config.dataDir, "tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const id = randomUUID();
  const reqPath = path.join(tmpDir, `${id}.req.json`);
  const resPath = path.join(tmpDir, `${id}.res.json`);
  const effectiveTimeout = req.timeoutMs ?? config.timeoutMs;
  const payload: BatchRequest = {
    file: req.file && toLuaPath(req.file),
    create: req.create,
    ops: req.ops,
    save: req.save,
    savePath: req.savePath && toLuaPath(req.savePath),
  };
  await fs.writeFile(reqPath, JSON.stringify(payload), "utf8");

  const args = [
    "-b",
    "--script-param", `lib=${toLuaPath(LUA_DIR)}`,
    "--script-param", `req=${toLuaPath(reqPath)}`,
    "--script-param", `res=${toLuaPath(resPath)}`,
    "--script", path.join(LUA_DIR, "batch.lua"),
  ];

  let output = "";
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(config.asepritePath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Aseprite did not finish within ${effectiveTimeout} ms`));
    }, effectiveTimeout);
    child.stdout.on("data", (d) => (output += d.toString()));
    child.stderr.on("data", (d) => (output += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`could not start Aseprite at '${config.asepritePath}': ${err.message}. Set ASEPRITE_PATH.`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  }).finally(() => fs.rm(reqPath, { force: true }));

  let raw: string;
  try {
    raw = await fs.readFile(resPath, "utf8");
  } catch {
    throw new Error(`Aseprite exited (code ${exitCode}) without a result. ${output.trim().slice(0, 2000)}`);
  } finally {
    await fs.rm(resPath, { force: true });
  }
  return JSON.parse(raw) as BatchResponse;
}

/** Serializes all Aseprite work so staged files are never written concurrently. */
let chain: Promise<unknown> = Promise.resolve();
export function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}
