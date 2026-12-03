import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256(p) {
  return crypto.createHash("sha256").update(await fs.readFile(p)).digest("hex");
}

function parseResult(res, label) {
  if (res.isError) {
    throw new Error(`${label} returned error: ${res.content.map((c) => c.text ?? "").join("\n")}`);
  }
  const textBlock = res.content.find((c) => c.type === "text");
  assert(textBlock && textBlock.type === "text", `${label}: missing text block`);
  const imageBlock = res.content.find((c) => c.type === "image");
  return { json: JSON.parse(textBlock.text), image: imageBlock ?? null };
}

async function main() {
  const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "aseprite-studio-e2e-"));
  const dataDir = path.join(sandboxDir, "data");
  const workDir = path.join(sandboxDir, "work");
  await fs.mkdir(workDir, { recursive: true });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(rootDir, "dist", "index.js")],
    env: {
      ...process.env,
      ASEPRITE_PATH: process.env.ASEPRITE_PATH || "C:\\Aseprite\\build\\bin\\aseprite.exe",
      ASEPRITE_MCP_DATA_DIR: dataDir,
      ASEPRITE_MCP_WORKDIR: workDir,
      ASEPRITE_MCP_ALLOWED_DIRS: workDir,
      ASEPRITE_MCP_WS_PORT: "0",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "e2e-test", version: "1.0.0" });
  await client.connect(transport);

  try {
    // 1. Tool listing
    const { tools } = await client.listTools();
    console.log(`[1] Registered tools: ${tools.length}`);
    assert.equal(tools.length, 25, `expected 25 tools, got ${tools.length}`);

    // 2. Status
    const status0 = parseResult(await client.callTool({ name: "aseprite_status", arguments: {} }), "status0");
    assert.equal(status0.json.mode, "staged");
    assert.equal(status0.json.requestedMode, "auto");
    assert.equal(status0.json.effectiveMode, "staged");
    console.log(`[2] Mode=${status0.json.mode} (requested=${status0.json.requestedMode}), Aseprite=${status0.json.asepritePath}`);

    const spriteFile = path.join(workDir, "slime.aseprite");

    // 3. Create sprite (staged, not yet on disk!)
    const created = parseResult(
      await client.callTool({
        name: "create_sprite",
        arguments: { file: spriteFile, width: 16, height: 16, colorMode: "rgb", palette: "pico-8", layerName: "Body", preview: true },
      }),
      "create_sprite",
    );
    assert.equal(await exists(spriteFile), false, "staged create_sprite must not touch disk before commit");
    assert(created.image && created.image.mimeType === "image/png", "create_sprite should return inline PNG preview");
    console.log(`[3] Staged new sprite (not on disk yet), preview=${created.json.previewMeta.width}x${created.json.previewMeta.height}`);

    // 4. Batch ops: draw slime + highlight + outline + 2nd bounced frame + tag + inline preview
    const batch = parseResult(
      await client.callTool({
        name: "batch_ops",
        arguments: {
          file: spriteFile,
          label: "draw animated slime",
          ops: [
            {
              op: "draw_pattern",
              args: {
                layer: "Body",
                x: 2,
                y: 4,
                rows: [
                  "....bbbb....",
                  "..bbbbbbbb..",
                  ".bbbbbbbbbb.",
                  ".bbbbbbbbbb.",
                  "bbbwbbbbwbbb",
                  "bbbdbbbbdbbb",
                  "bbbbbbbbbbbb",
                  "bbbbbbbbbbbb",
                  ".bbbbbbbbbb.",
                  "..bbbbbbbb..",
                ],
                legend: { b: "#29adff", w: "#fff1e8", d: "#1d2b53" },
              },
            },
            { op: "add_outline", args: { layer: "Body", color: "#1d2b53" } },
            { op: "add_layer", args: { name: "Shine" } },
            { op: "draw_pixels", args: { layer: "Shine", color: "#fff1e8", pixels: [[5, 6], [6, 6], [5, 7]] } },
            { op: "add_frame", args: { count: 1, copy: true, duration: 150 } },
            { op: "move_cel", args: { layer: "Body", frame: 2, dx: 0, dy: -2 } },
            { op: "move_cel", args: { layer: "Shine", frame: 2, dx: 0, dy: -2 } },
            { op: "add_tag", args: { name: "bounce", from: 1, to: 2, direction: "ping_pong" } },
          ],
          preview: { frames: "all", scale: 8, grid: true },
        },
      }),
      "batch_ops",
    );
    assert.equal(batch.json.sprite.frames, 2);
    assert(batch.image, "batch_ops should return inline preview");
    const previewOut = path.join(rootDir, "tmp", "e2e-slime-preview.png");
    await fs.mkdir(path.dirname(previewOut), { recursive: true });
    await fs.writeFile(previewOut, Buffer.from(batch.image.data, "base64"));
    console.log(`[4] Batch drew 2-frame slime in 1 step, cursor=${batch.json.staging.cursor}`);

    // 5. Inspect & get_pixels
    const info = parseResult(await client.callTool({ name: "inspect_sprite", arguments: { file: spriteFile } }), "inspect_sprite");
    assert.equal(info.json.source, "staged");
    assert.equal(info.json.results[0].frameCount, 2);
    assert.equal(info.json.results[0].tags[0].name, "bounce");

    const pxBefore = parseResult(
      await client.callTool({ name: "get_pixels", arguments: { file: spriteFile, frame: 1 } }),
      "get_pixels",
    );
    assert(Object.values(pxBefore.json.results[0].legend).includes("#29adff"));
    const previewArr = parseResult(
      await client.callTool({ name: "render_preview", arguments: { file: spriteFile, frames: [1, 2], scale: 4, background: "#262b44" } }),
      "render_preview array+hex",
    );
    assert.deepEqual(previewArr.json.frames, [1, 2]);
    assert(previewArr.json.width > 32 && previewArr.json.height > 32);
    console.log(`[5] Inspected staged sprite: 2 frames, tag 'bounce', colors=${Object.keys(pxBefore.json.results[0].legend).length}`);

    // 6. Recolor + Undo/Redo test
    await parseResult(
      await client.callTool({ name: "replace_color", arguments: { file: spriteFile, from: "#29adff", to: "#00e436" } }),
      "replace_color",
    );
    const pxGreen = parseResult(await client.callTool({ name: "get_pixels", arguments: { file: spriteFile, frame: 1 } }), "get_pixels green");
    assert(Object.values(pxGreen.json.results[0].legend).includes("#00e436"));

    const undone = parseResult(
      await client.callTool({ name: "undo_redo", arguments: { file: spriteFile, action: "undo", steps: 1 } }),
      "undo",
    );
    assert.equal(undone.json.moved, 1);
    assert.equal(undone.json.canRedo, true);
    const pxRestored = parseResult(await client.callTool({ name: "get_pixels", arguments: { file: spriteFile, frame: 1 } }), "get_pixels undo");
    assert(Object.values(pxRestored.json.results[0].legend).includes("#29adff"));

    const redone = parseResult(
      await client.callTool({ name: "undo_redo", arguments: { file: spriteFile, action: "redo", steps: 1 } }),
      "redo",
    );
    assert.equal(redone.json.moved, 1);
    console.log(`[6] Undo/Redo verified (recolor blue->green -> undo blue -> redo green)`);

    // 7. Commit to disk
    const committed = parseResult(
      await client.callTool({ name: "commit_changes", arguments: { file: spriteFile } }),
      "commit_changes",
    );
    assert.equal(await exists(spriteFile), true, "committed file should exist on disk");
    const v1Hash = await sha256(spriteFile);
    console.log(`[7] Committed v1 to disk (steps=${committed.json.stepsCommitted}, hash=${v1Hash.slice(0, 10)})`);

    // 8. Export PNG, GIF, Spritesheet
    const expPng = path.join(workDir, "exports", "slime.png");
    const expGif = path.join(workDir, "exports", "slime.gif");
    const expSheet = path.join(workDir, "exports", "sheet.png");
    const expData = path.join(workDir, "exports", "sheet.json");

    parseResult(await client.callTool({ name: "export_asset", arguments: { file: spriteFile, format: "png", output: expPng, scale: 4, frame: "all" } }), "export png");
    parseResult(await client.callTool({ name: "export_asset", arguments: { file: spriteFile, format: "gif", output: expGif, scale: 4, tag: "bounce" } }), "export gif");
    parseResult(await client.callTool({ name: "export_asset", arguments: { file: spriteFile, format: "spritesheet", output: expSheet, data: expData, scale: 2 } }), "export sheet");

    assert.equal(await exists(path.join(workDir, "exports", "slime_001.png")), true);
    assert.equal(await exists(path.join(workDir, "exports", "slime_002.png")), true);
    assert.equal(await exists(expGif), true);
    assert.equal(await exists(expSheet), true);
    assert.equal(await exists(expData), true);
    const sheetMeta = JSON.parse(await fs.readFile(expData, "utf8"));
    assert(Object.keys(sheetMeta.frames).length === 2, "spritesheet JSON should list 2 frames");
    console.log(`[8] Exports verified (PNG frames, GIF, SpriteSheet + JSON)`);

    // 9. Conflict detection & force commit + backup + rollback
    parseResult(
      await client.callTool({ name: "replace_color", arguments: { file: spriteFile, from: "#00e436", to: "#ff004d" } }),
      "stage red edit",
    );
    // Simulate external modification on disk while staged
    const originalBuf = await fs.readFile(spriteFile);
    await fs.writeFile(spriteFile, Buffer.concat([originalBuf, Buffer.from([0])]));
    const conflictRes = await client.callTool({ name: "commit_changes", arguments: { file: spriteFile } });
    assert.equal(conflictRes.isError, true, "commit must fail on disk conflict without force");
    console.log(`[9] Disk conflict correctly blocked uncommitted overwrite`);

    // Restore clean v1 bytes on disk then commit properly with backup
    await fs.writeFile(spriteFile, originalBuf);
    const commitV2 = parseResult(
      await client.callTool({ name: "commit_changes", arguments: { file: spriteFile } }),
      "commit v2",
    );
    assert(commitV2.json.backup && commitV2.json.backup.id, "overwriting commit should create a backup");
    const v2Hash = await sha256(spriteFile);
    assert.notEqual(v1Hash, v2Hash);

    const backups = parseResult(
      await client.callTool({ name: "manage_backups", arguments: { file: spriteFile, action: "list" } }),
      "list backups",
    );
    assert(backups.json.backups.length >= 1);

    parseResult(
      await client.callTool({ name: "manage_backups", arguments: { file: spriteFile, action: "rollback", backupId: commitV2.json.backup.id } }),
      "rollback",
    );
    assert.equal(await sha256(spriteFile), v1Hash, "rollback must restore exact v1 bytes");
    console.log(`[10] Backup & Rollback restored exact v1 hash (${v1Hash.slice(0, 10)})`);

    // 11. run_lua + discard_changes
    const luaRes = parseResult(
      await client.callTool({
        name: "run_lua",
        arguments: { file: spriteFile, code: "sprite:resize(32, 32); return { w = sprite.width, h = sprite.height }" },
      }),
      "run_lua",
    );
    assert.equal(luaRes.json.results[0].result.w, 32);
    parseResult(await client.callTool({ name: "discard_changes", arguments: { file: spriteFile } }), "discard");
    assert.equal(await sha256(spriteFile), v1Hash, "discard must leave disk untouched");
    console.log(`[11] run_lua + discard_changes verified`);

    // 12. Full toolset smoke test (shapes, fill, layers, transforms, palette, frames, tags)
    const labFile = path.join(workDir, "lab.aseprite");
    parseResult(
      await client.callTool({ name: "create_sprite", arguments: { file: labFile, width: 16, height: 12, palette: "sweetie-16" } }),
      "lab create",
    );
    parseResult(
      await client.callTool({ name: "draw_shapes", arguments: { file: labFile, shape: "rect", x: 1, y: 1, width: 14, height: 10, color: "#5d275d" } }),
      "lab rect",
    );
    parseResult(
      await client.callTool({ name: "fill_area", arguments: { file: labFile, x: 4, y: 4, color: "#ef7d57" } }),
      "lab fill",
    );
    parseResult(
      await client.callTool({ name: "draw_shapes", arguments: { file: labFile, shape: "line", points: [[2, 2], [13, 9]], color: "#ffcd75" } }),
      "lab line",
    );
    parseResult(
      await client.callTool({ name: "manage_layer", arguments: { file: labFile, action: "add", name: "FX", type: "group" } }),
      "lab group",
    );
    parseResult(
      await client.callTool({ name: "manage_layer", arguments: { file: labFile, action: "add", name: "Glow", group: "FX", opacity: 180, blendMode: "addition" } }),
      "lab child layer",
    );
    parseResult(
      await client.callTool({ name: "draw_shapes", arguments: { file: labFile, shape: "ellipse", layer: "FX/Glow", x: 4, y: 2, width: 8, height: 8, color: "#73eff7", filled: true } }),
      "lab ellipse",
    );
    parseResult(
      await client.callTool({ name: "manage_layer", arguments: { file: labFile, action: "duplicate", layer: "FX/Glow", name: "Glow2" } }),
      "lab dup",
    );
    parseResult(
      await client.callTool({ name: "manage_layer", arguments: { file: labFile, action: "merge_down", layer: "FX/Glow2" } }),
      "lab merge",
    );
    const rot = parseResult(
      await client.callTool({ name: "transform_sprite", arguments: { file: labFile, action: "rotate", angle: 90 } }),
      "lab rotate",
    );
    assert.equal(rot.json.sprite.width, 12);
    assert.equal(rot.json.sprite.height, 16);
    parseResult(
      await client.callTool({ name: "transform_sprite", arguments: { file: labFile, action: "expand", left: 2, right: 2, top: 2, bottom: 2 } }),
      "lab expand",
    );
    const modeRes = parseResult(
      await client.callTool({ name: "transform_sprite", arguments: { file: labFile, action: "set_color_mode", mode: "indexed" } }),
      "lab indexed",
    );
    assert.equal(modeRes.json.results[0].colorMode, "indexed");
    const pal = parseResult(
      await client.callTool({ name: "manage_palette", arguments: { file: labFile, action: "get" } }),
      "lab palette",
    );
    assert(pal.json.results[0].size > 0);
    parseResult(
      await client.callTool({ name: "manage_frames", arguments: { file: labFile, action: "add", count: 2, copy: false, duration: 80 } }),
      "lab frames add",
    );
    parseResult(
      await client.callTool({ name: "manage_tags", arguments: { file: labFile, action: "add", name: "spin", from: 1, to: 3 } }),
      "lab tag add",
    );
    parseResult(
      await client.callTool({ name: "manage_tags", arguments: { file: labFile, action: "set", name: "spin", newName: "spin2", to: 2 } }),
      "lab tag set",
    );
    parseResult(
      await client.callTool({ name: "manage_frames", arguments: { file: labFile, action: "delete", frame: 3 } }),
      "lab frame del",
    );
    parseResult(
      await client.callTool({ name: "manage_tags", arguments: { file: labFile, action: "delete", name: "spin2" } }),
      "lab tag del",
    );
    parseResult(await client.callTool({ name: "discard_changes", arguments: { file: labFile } }), "lab discard");
    console.log(`[12] Full toolset smoke test passed (shapes, fill, groups, merge, rotate, expand, indexed, palette, frames, tags)`);

    // 13. Security check: path outside ASEPRITE_MCP_ALLOWED_DIRS must fail
    const blocked = await client.callTool({
      name: "inspect_sprite",
      arguments: { file: path.join(os.tmpdir(), "outside.aseprite") },
    });
    assert.equal(blocked.isError, true, "path outside ASEPRITE_MCP_ALLOWED_DIRS should be rejected");
    console.log(`[13] Allowed-dir path guard verified`);

    console.log("\nALL E2E TESTS PASSED!");
  } finally {
    await client.close();
    await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("\nE2E TEST FAILED:", err);
  process.exit(1);
});
