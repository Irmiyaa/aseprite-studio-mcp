#!/usr/bin/env node
/**
 * Installs bundled Antigravity/agent skills from skills/ into ~/.gemini/config/skills/
 * so they are automatically discovered across all projects on this machine.
 *
 * Usage:
 *   node scripts/install-skill.mjs
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const srcRoot = path.join(root, "skills");
const dstRoot = path.join(os.homedir(), ".gemini", "config", "skills");

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) {
      await copyDir(s, d);
    } else {
      await fs.copyFile(s, d);
    }
  }
}

async function main() {
  const entries = await fs.readdir(srcRoot, { withFileTypes: true });
  const installed = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const srcSkill = path.join(srcRoot, e.name);
    const dstSkill = path.join(dstRoot, e.name);
    await copyDir(srcSkill, dstSkill);
    installed.push(dstSkill);
  }
  for (const p of installed) {
    console.log(`Installed skill: ${p}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
