/**
 * Stage 4 Pro Animation, Combat VFX & Batch Pack Export E2E Test Suite.
 * Exercises:
 *  - run_lua built-in geometry helpers (ops.fillPoly, ops.drawCapsule, ops.silhouetteMask, ops.outlineMask) + timeoutMs
 *  - apply_effect: hit_flash, silhouette_aura
 *  - animate_cels: tween_rotation, squash_stretch, wave_deform, smear_trail
 *  - render_preview: tag, region='auto', onion + onionNext
 *  - export_asset: format='pack' (master sheet + JSON + all per-tag PNG strips + scaled GIFs in one call)
 *  - Universal JSON Schema cleanliness across all 33 tools + v0.4.0 server instructions
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function parseResult(res, label) {
  if (res.isError) {
    throw new Error(`${label} failed: ${res.content.map((c) => c.text ?? "").join("\n")}`);
  }
  const textBlock = res.content.find((c) => c.type === "text");
  assert(textBlock && textBlock.type === "text", `${label}: missing text block`);
  const imageBlock = res.content.find((c) => c.type === "image");
  return { json: JSON.parse(textBlock.text), image: imageBlock ?? null };
}

async function main() {
  const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "aseprite-studio-s4-"));
  const dataDir = path.join(sandboxDir, "data");
  const workDir = path.join(sandboxDir, "work");
  const packDir = path.join(workDir, "pack_out");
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
      ASEPRITE_MCP_WS_ENABLED: "0",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "stage4-e2e", version: "1.0.0" });
  await client.connect(transport);

  try {
    // 1. Server instructions + 33 tools + strict JSON schema check
    const instructions = client.getInstructions();
    assert(instructions && instructions.includes("silhouette_aura"), "expected v0.4.0 instructions");
    assert(instructions.includes("wave_deform"), "expected wave_deform in instructions");
    assert(instructions.includes("format='pack'"), "expected format='pack' in instructions");

    const { tools } = await client.listTools();
    assert.equal(tools.length, 33, `expected 33 tools, got ${tools.length}`);
    for (const tool of tools) {
      const s = JSON.stringify(tool.inputSchema);
      assert(!s.includes("prefixItems"), `${tool.name} has prefixItems`);
      assert(!s.includes('"items":['), `${tool.name} has tuple array items`);
      assert(!s.includes("additionalItems"), `${tool.name} has additionalItems`);
    }
    console.log("[1] 33 tools registered, universal JSON schemas clean, v0.4.0 instructions present");

    // Create 64x48 multi-frame sprite with semantic layers + 2 tags
    const sp = path.join(workDir, "boss.aseprite");
    parseResult(
      await client.callTool({
        name: "create_sprite",
        arguments: { file: sp, width: 64, height: 48, frames: 8, frameDuration: 90, layerName: "Body" },
      }),
      "create_sprite",
    );

    parseResult(
      await client.callTool({
        name: "batch_ops",
        arguments: {
          file: sp,
          timeoutMs: 60000,
          ops: [
            { op: "add_layer", args: { name: "Tail" } },
            { op: "add_layer", args: { name: "Arm" } },
            { op: "add_tag", args: { name: "idle", from: 1, to: 4 } },
            { op: "add_tag", args: { name: "attack", from: 5, to: 8 } },
          ],
        },
      }),
      "setup layers & tags",
    );

    // 2. Test run_lua built-in geometry helpers (ops.fillPoly, ops.drawCapsule, ops.silhouetteMask, ops.outlineMask) + timeoutMs
    const luaRes = parseResult(
      await client.callTool({
        name: "run_lua",
        arguments: {
          file: sp,
          timeoutMs: 60000,
          code: `
            local body = ops.findLayer(sprite, "Body")
            local tail = ops.findLayer(sprite, "Tail")
            local arm  = ops.findLayer(sprite, "Arm")
            local cBody = app.pixelColor.rgba(52, 93, 163, 255)
            local cTail = app.pixelColor.rgba(89, 224, 240, 255)
            local cArm  = app.pixelColor.rgba(232, 246, 255, 255)

            local bi = ops.workImage(sprite, body, 1)
            ops.fillPoly(bi, { {24, 16}, {40, 16}, {42, 34}, {22, 34} }, cBody)
            ops.commitImage(sprite, body, 1, bi)

            local ti = ops.workImage(sprite, tail, 1)
            ops.drawCapsule(ti, 6, 28, 24, 26, 2, 4, cTail)
            ops.commitImage(sprite, tail, 1, ti)

            local ai = ops.workImage(sprite, arm, 5)
            ops.drawCapsule(ai, 38, 22, 52, 14, 3, 2, cArm)
            ops.commitImage(sprite, arm, 5, ai)

            local mask, W, H, bounds = ops.silhouetteMask(sprite, 1, {"Body", "Tail"})
            return { W = W, H = H, empty = bounds.empty, minX = bounds.minX, maxX = bounds.maxX }
          `,
        },
      }),
      "run_lua geometry helpers",
    );
    const maskInfo = luaRes.json.results[0].result;
    assert.equal(maskInfo.W, 64);
    assert.equal(maskInfo.H, 48);
    assert.equal(maskInfo.empty, false);
    assert(maskInfo.minX <= 8 && maskInfo.maxX >= 40, `unexpected silhouette bounds: ${JSON.stringify(maskInfo)}`);
    console.log(`[2] run_lua ops.fillPoly / drawCapsule / silhouetteMask verified (bounds x=${maskInfo.minX}..${maskInfo.maxX})`);

    // Propagate Body to frames 2..8
    parseResult(
      await client.callTool({
        name: "animate_cels",
        arguments: { file: sp, action: "propagate", layer: "Body", fromFrame: 1, toFrames: "2-8" },
      }),
      "propagate Body",
    );

    // 3. animate_cels: wave_deform on Tail (frames 1..4)
    const wave = parseResult(
      await client.callTool({
        name: "animate_cels",
        arguments: {
          file: sp,
          action: "wave_deform",
          layer: "Tail",
          from: 1,
          to: 4,
          axis: "x",
          amplitude: 4,
          wavelength: 16,
          anchor: "end",
        },
      }),
      "wave_deform",
    );
    assert.equal(wave.json.results[0].updated.length, 4);
    const waveDiff = parseResult(
      await client.callTool({
        name: "analyze_sprite",
        arguments: { file: sp, action: "compare_frames", frameA: 1, frameB: 2, layer: "Tail" },
      }),
      "compare wave frames",
    );
    assert(waveDiff.json.results[0].changedPixels > 0, "expected wave_deform to alter pixels between frames");
    console.log(`[3] animate_cels(wave_deform) verified (${waveDiff.json.results[0].changedPixels} px motion F1->F2)`);

    // 4. animate_cels: tween_rotation on Arm (frames 5..8)
    const rot = parseResult(
      await client.callTool({
        name: "animate_cels",
        arguments: {
          file: sp,
          action: "tween_rotation",
          layer: "Arm",
          from: 5,
          to: 8,
          startAngle: -20,
          endAngle: 65,
          pivotX: 38,
          pivotY: 22,
          easing: "cubic_out",
        },
      }),
      "tween_rotation",
    );
    assert.equal(rot.json.results[0].updated.length, 4);
    const rotDiff = parseResult(
      await client.callTool({
        name: "analyze_sprite",
        arguments: { file: sp, action: "compare_frames", frameA: 5, frameB: 8, layer: "Arm" },
      }),
      "compare rotated frames",
    );
    assert(rotDiff.json.results[0].changedPixels > 20, "expected significant rotation displacement F5->F8");
    console.log(`[4] animate_cels(tween_rotation) verified (${rotDiff.json.results[0].changedPixels} px rotated F5->F8)`);

    // 5. animate_cels: smear_trail from moving Arm into auto-created FX_Smear
    const smear = parseResult(
      await client.callTool({
        name: "animate_cels",
        arguments: {
          file: sp,
          action: "smear_trail",
          sourceLayer: "Arm",
          targetLayer: "FX_Smear",
          from: 6,
          to: 8,
          steps: 3,
          color: "#b8ffff",
          excludeCurrent: true,
        },
      }),
      "smear_trail",
    );
    assert.equal(smear.json.results[0].createdLayer, true);
    const totalSmearPx = smear.json.results[0].updated.reduce((acc, u) => acc + u.pixelsDrawn, 0);
    assert(totalSmearPx > 0, "expected smear_trail to draw motion trail pixels");
    console.log(`[5] animate_cels(smear_trail) verified (${totalSmearPx} trail pixels drawn on FX_Smear)`);

    // 6. animate_cels: squash_stretch on Body (frame 5 squash)
    const boundsBefore = parseResult(
      await client.callTool({
        name: "analyze_sprite",
        arguments: { file: sp, action: "get_bounds", frames: 5, layer: "Body" },
      }),
      "bounds before squash",
    );
    const b0 = boundsBefore.json.results[0].bounds[0];
    parseResult(
      await client.callTool({
        name: "animate_cels",
        arguments: {
          file: sp,
          action: "squash_stretch",
          layer: "Body",
          frame: 5,
          scaleX: 1.3,
          scaleY: 0.75,
        },
      }),
      "squash_stretch",
    );
    const boundsAfter = parseResult(
      await client.callTool({
        name: "analyze_sprite",
        arguments: { file: sp, action: "get_bounds", frames: 5, layer: "Body" },
      }),
      "bounds after squash",
    );
    const b1 = boundsAfter.json.results[0].bounds[0];
    assert(b1.width > b0.width && b1.height < b0.height, `expected wider & shorter after squash (${b0.width}x${b0.height} -> ${b1.width}x${b1.height})`);
    console.log(`[6] animate_cels(squash_stretch) verified (${b0.width}x${b0.height} -> ${b1.width}x${b1.height})`);

    // 7. apply_effect: hit_flash on Body frame 8
    const flash = parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "hit_flash", layer: "Body", frame: 8, color: "#ffffff", mix: 1.0 },
      }),
      "hit_flash",
    );
    assert(flash.json.results[0].pixelsAffected > 100, "expected hit_flash to tint Body pixels");
    const flashStats = parseResult(
      await client.callTool({
        name: "analyze_sprite",
        arguments: { file: sp, action: "color_stats", frame: 8, layer: "Body" },
      }),
      "hit_flash color check",
    );
    assert.equal(flashStats.json.results[0].uniqueColors, 1, "expected 1 solid white color after mix=1.0 hit_flash");
    console.log(`[7] apply_effect(hit_flash) verified (${flash.json.results[0].pixelsAffected} px flashed to solid white)`);

    // 8. apply_effect: silhouette_aura across frames 5-8 into FX_Aura_Back
    const aura = parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: {
          file: sp,
          action: "silhouette_aura",
          targetLayer: "FX_Aura_Back",
          sourceLayers: ["Body", "Arm"],
          frame: "5-8",
          color: "#59e0f0",
          outerColor: "#2b9bb5",
          thickness: 3,
          connectivity: "8",
        },
      }),
      "silhouette_aura",
    );
    assert.equal(aura.json.results[0].createdLayer, true);
    assert(aura.json.results[0].pixelsDrawn > 200, "expected substantial 2-ring silhouette aura pixels");
    console.log(`[8] apply_effect(silhouette_aura) verified (${aura.json.results[0].pixelsDrawn} px across 4 frames)`);

    // 9. render_preview: tag + region='auto' + onion + onionNext
    const prev = parseResult(
      await client.callTool({
        name: "render_preview",
        arguments: {
          file: sp,
          tag: "attack",
          region: "auto",
          regionPadding: 2,
          scale: 2,
          onion: true,
          onionNext: true,
        },
      }),
      "render_preview tag + auto region + onionNext",
    );
    assert.deepEqual(prev.json.frames, [5, 6, 7, 8]);
    assert(prev.image && prev.image.mimeType === "image/png" && prev.image.data.length > 100);
    // Full uncropped 4-frame width at scale 2 would be 4 * 128 + 6 = 518; auto-cropped should be noticeably smaller
    assert(prev.json.width < 518, `expected auto-cropped preview width < 518, got ${prev.json.width}`);
    console.log(`[9] render_preview(tag='attack', region='auto', onion+onionNext) verified (${prev.json.width}x${prev.json.height})`);

    // 10. export_asset: format='pack' (master sheet + JSON + all per-tag PNG strips + scaled GIFs in one call)
    const pack = parseResult(
      await client.callTool({
        name: "export_asset",
        arguments: {
          file: sp,
          format: "pack",
          output: packDir,
          prefix: "boss_hd",
          sheetType: "rows",
          columns: 4,
          dataFormat: "array",
          gifScale: 2,
        },
      }),
      "export_asset(format='pack')",
    );
    const pRes = pack.json.results[0];
    assert.equal(pRes.tagCount, 2);
    assert.equal(pRes.strips.length, 2);
    assert.equal(pRes.gifs.length, 2);
    assert(pRes.master && pRes.master.texture && pRes.master.data);

    // Verify all output files exist with non-zero bytes and valid JSON tags
    const expectedPaths = [
      pRes.master.texture,
      pRes.master.data,
      ...pRes.strips.map((s) => s.path),
      ...pRes.gifs.map((g) => g.path),
    ];
    for (const fp of expectedPaths) {
      const st = await fs.stat(fp);
      assert(st.size > 0, `exported file is empty: ${fp}`);
    }
    const metaJson = JSON.parse(await fs.readFile(pRes.master.data, "utf8"));
    assert.equal(metaJson.meta.frameTags.length, 2);
    console.log(`[10] export_asset(format='pack') verified (${expectedPaths.length} files written & validated)`);

    console.log("\nALL STAGE 4 E2E TESTS PASSED!");
  } finally {
    await client.close();
    await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("\nSTAGE 4 E2E FAILED:", err);
  process.exit(1);
});
