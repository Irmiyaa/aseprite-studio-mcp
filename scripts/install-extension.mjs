#!/usr/bin/env node
/**
 * Syncs lua/ops.lua into extension/aseprite-studio-bridge/, builds a distributable
 * .aseprite-extension archive (ZIP), and optionally installs it directly into
 * Aseprite's user extensions directory.
 *
 * Usage:
 *   node scripts/install-extension.mjs           # sync + pack + install to Aseprite user extensions
 *   node scripts/install-extension.mjs --pack    # sync + pack .aseprite-extension only
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const extSrcDir = path.join(root, "extension", "aseprite-studio-bridge");
const opsSrc = path.join(root, "lua", "ops.lua");
const opsDst = path.join(extSrcDir, "ops.lua");
const opsProSrc = path.join(root, "lua", "ops_pro.lua");
const opsProDst = path.join(extSrcDir, "ops_pro.lua");
const packOut = path.join(root, "dist", "aseprite-studio-bridge.aseprite-extension");

function asepriteExtensionsDir() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Aseprite", "extensions");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Aseprite", "extensions");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "aseprite", "extensions");
}

// Minimal CRC32 + standard ZIP writer (deflate, zero external deps)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name.replace(/\\/g, "/"), "utf8");
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, end]);
}

async function main() {
  const packOnly = process.argv.includes("--pack");

  // 1. Sync shared ops.lua & ops_pro.lua into extension folder
  await fs.copyFile(opsSrc, opsDst);
  await fs.copyFile(opsProSrc, opsProDst);

  // 2. Pack .aseprite-extension archive
  const names = ["package.json", "extension.lua", "ops.lua", "ops_pro.lua"];
  const files = [];
  for (const name of names) {
    const data = await fs.readFile(path.join(extSrcDir, name));
    files.push({ name, data });
  }
  await fs.mkdir(path.dirname(packOut), { recursive: true });
  await fs.writeFile(packOut, buildZip(files));
  console.log(`Packed: ${packOut}`);

  if (packOnly) return;

  // 3. Install directly into Aseprite user extensions directory (with __info.json for clean GUI uninstall)
  const installDir = path.join(asepriteExtensionsDir(), "aseprite-studio-bridge");
  await fs.mkdir(installDir, { recursive: true });
  for (const { name, data } of files) {
    await fs.writeFile(path.join(installDir, name), data);
  }
  await fs.writeFile(
    path.join(installDir, "__info.json"),
    JSON.stringify({ installedFiles: names }, null, 2) + "\n",
    "utf8",
  );
  console.log(`Installed into Aseprite extensions: ${installDir}`);
  console.log("Restart Aseprite (or Preferences -> Extensions) and grant trust when prompted.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
