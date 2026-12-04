/**
 * Stage 3 Pro Pixel-Art Tooling E2E Test Suite.
 * Exercises all 8 new tools (apply_effect, edit_region, draw_text, animate_cels,
 * analyze_sprite, manage_slices, manage_tilemap, import_asset) plus enhanced
 * manage_palette, draw_shapes (polygon + iso_box), render_preview (region),
 * export_asset (layers), MCP server instructions, and universal JSON schema check.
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
  const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "aseprite-studio-s3-"));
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
      ASEPRITE_MCP_WS_ENABLED: "0",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "stage3-e2e", version: "1.0.0" });
  await client.connect(transport);

  try {
    // 1. Server instructions + 33 tools + strict JSON schema check
    const instructions = client.getInstructions();
    assert(instructions && instructions.includes("generate_ramp"), "expected MCP server instructions");
    const { tools } = await client.listTools();
    assert.equal(tools.length, 33, `expected 33 tools, got ${tools.length}`);
    for (const tool of tools) {
      const s = JSON.stringify(tool.inputSchema);
      assert(!s.includes("prefixItems"), `${tool.name} has prefixItems`);
      assert(!s.includes('"items":['), `${tool.name} has tuple array items`);
      assert(!s.includes("additionalItems"), `${tool.name} has additionalItems`);
    }
    console.log(`[1] 33 tools registered, universal JSON schemas clean, MCP instructions present`);

    const sp = path.join(workDir, "studio.aseprite");
    parseResult(
      await client.callTool({ name: "create_sprite", arguments: { file: sp, width: 32, height: 32, layerName: "Art" } }),
      "create",
    );

    // 2. Pro Palette: generate_ramp (read-only + append), extract, quantize with bayer dithering
    const ramp = parseResult(
      await client.callTool({
        name: "manage_palette",
        arguments: { file: sp, action: "generate_ramp", baseColor: "#44aa55", steps: 5, shadowShift: -25, highlightShift: 20, append: true },
      }),
      "generate_ramp",
    );
    assert.equal(ramp.json.results[0].ramp.length, 5);
    assert.equal(ramp.json.results[0].appended, true);
    const rampColors = ramp.json.results[0].ramp;

    // 3. Effects: dither_gradient (bayer4x4), dither_pattern, gradient_rect, adjust_hsl, brightness_contrast, invert, convolution
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "gradient_rect", color1: "#2244aa", color2: "#ffcc44", direction: "diagonal", x: 0, y: 0, width: 16, height: 16 },
      }),
      "gradient_rect",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "dither_gradient", color1: rampColors[0], color2: rampColors[4], matrix: "bayer4x4", direction: "vertical", x: 16, y: 0, width: 16, height: 16 },
      }),
      "dither_gradient",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "dither_pattern", color1: "#111111", color2: "#eeeeee", matrix: "bayer2x2", ratio: 0.5, x: 0, y: 16, width: 8, height: 8 },
      }),
      "dither_pattern",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "adjust_hsl", hue: 15, saturation: 10, lightness: 5, x: 0, y: 0, width: 8, height: 8 },
      }),
      "adjust_hsl",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "brightness_contrast", brightness: 5, contrast: 10, x: 0, y: 0, width: 8, height: 8 },
      }),
      "brightness_contrast",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "invert", x: 0, y: 0, width: 4, height: 4 },
      }),
      "invert",
    );
    parseResult(
      await client.callTool({
        name: "apply_effect",
        arguments: { file: sp, action: "convolution", preset: "sharpen", x: 0, y: 0, width: 16, height: 16 },
      }),
      "convolution",
    );
    const extracted = parseResult(
      await client.callTool({ name: "manage_palette", arguments: { file: sp, action: "extract", maxColors: 16 } }),
      "extract",
    );
    assert(extracted.json.results[0].colors.length >= 2);
    const quantized = parseResult(
      await client.callTool({ name: "manage_palette", arguments: { file: sp, action: "quantize", name: "pico-8", dither: "bayer4x4" } }),
      "quantize",
    );
    assert(quantized.json.results[0].quantizedPixels > 0);
    console.log(`[2] Effects & Pro Palette OK (ramp=${rampColors.join(",")}, quantized=${quantized.json.results[0].quantizedPixels}px)`);

    // 4. draw_shapes polygon & iso_box + render_preview region zoom
    parseResult(await client.callTool({ name: "manage_layer", arguments: { file: sp, action: "add", name: "Shapes" } }), "add shapes layer");
    const poly = parseResult(
      await client.callTool({
        name: "draw_shapes",
        arguments: {
          file: sp, layer: "Shapes", shape: "polygon", color: "#ff004d", outlineColor: "#1d2b53", filled: true,
          points: [{ x: 2, y: 2 }, { x: 12, y: 4 }, { x: 8, y: 14 }],
        },
      }),
      "polygon",
    );
    assert(poly.json.results[0].changed > 10);
    const iso = parseResult(
      await client.callTool({
        name: "draw_shapes",
        arguments: {
          file: sp, layer: "Shapes", shape: "iso_box", x: 22, y: 12, width: 12, height: 8,
          topColor: "#fff1e8", leftColor: "#29adff", rightColor: "#1d2b53", outlineColor: "#000000",
        },
      }),
      "iso_box",
    );
    assert(iso.json.results[0].changed > 20);
    const zoom = parseResult(
      await client.callTool({
        name: "render_preview",
        arguments: { file: sp, scale: 4, region: { x: 16, y: 10, width: 14, height: 18 } },
      }),
      "region preview",
    );
    assert.equal(zoom.json.width, 14 * 4);
    assert.equal(zoom.json.height, 18 * 4);
    assert(zoom.image && zoom.image.mimeType === "image/png");
    console.log(`[3] Polygon, iso_box & render_preview region zoom (${zoom.json.width}x${zoom.json.height}) OK`);

    // 5. draw_text (measure + draw with shadow & outline)
    const measured = parseResult(
      await client.callTool({ name: "draw_text", arguments: { file: sp, action: "measure", text: "HP\n99", scale: 1 } }),
      "measure_text",
    );
    assert.equal(measured.json.results[0].width, 11); // 2*5 + 1 spacing
    assert.equal(measured.json.results[0].height, 16); // 2*7 + 2 lineSpacing
    parseResult(await client.callTool({ name: "manage_layer", arguments: { file: sp, action: "add", name: "UI" } }), "add UI layer");
    const txt = parseResult(
      await client.callTool({
        name: "draw_text",
        arguments: { file: sp, layer: "UI", text: "HI!", x: 2, y: 20, color: "#ffec27", shadowColor: "#1d2b53", outlineColor: "#000000" },
      }),
      "draw_text",
    );
    assert(txt.json.results[0].changed > 15);
    console.log(`[4] draw_text measure (${measured.json.results[0].width}x${measured.json.results[0].height}) & render OK`);

    // 6. edit_region (copy, move, erase, erase_color)
    const regCopy = parseResult(
      await client.callTool({
        name: "edit_region",
        arguments: { file: sp, action: "copy", fromLayer: "Shapes", toLayer: "UI", x: 2, y: 2, width: 6, height: 6, toX: 20, toY: 2 },
      }),
      "copy_region",
    );
    assert(regCopy.json.results[0].copied > 0);
    parseResult(
      await client.callTool({ name: "edit_region", arguments: { file: sp, action: "move", layer: "UI", x: 20, y: 2, width: 6, height: 6, dx: 2, dy: 1 } }),
      "move_region",
    );
    parseResult(
      await client.callTool({ name: "edit_region", arguments: { file: sp, action: "erase", layer: "UI", x: 22, y: 3, width: 6, height: 6 } }),
      "erase_region",
    );
    const erasedCol = parseResult(
      await client.callTool({ name: "edit_region", arguments: { file: sp, action: "erase_color", layer: "UI", color: "#ffec27" } }),
      "erase_color",
    );
    assert(erasedCol.json.results[0].replaced > 0);
    console.log(`[5] edit_region (copy/move/erase/erase_color=${erasedCol.json.results[0].replaced}px) OK`);

    // 7. animate_cels (add frames, propagate, tween_position eased, tween_opacity, oscillate, duplicate_range reverse, ensure_layers)
    const animSp = path.join(workDir, "anim.aseprite");
    parseResult(
      await client.callTool({ name: "create_sprite", arguments: { file: animSp, width: 24, height: 24, frames: 4, layerName: "Ball" } }),
      "anim create",
    );
    parseResult(
      await client.callTool({ name: "draw_shapes", arguments: { file: animSp, layer: "Ball", frame: 1, shape: "ellipse", x: 2, y: 10, width: 6, height: 6, color: "#00e436", filled: true } }),
      "anim ball",
    );
    parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "propagate", layer: "Ball", fromFrame: 1, toFrames: "2-4" } }),
      "propagate",
    );
    const twPos = parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "tween_position", layer: "Ball", from: 1, to: 4, dx: 12, dy: -4, easing: "ease_out" } }),
      "tween_position",
    );
    assert.equal(twPos.json.results[0].updated[0].x, 2);
    assert.equal(twPos.json.results[0].updated[3].x, 14);
    const twOp = parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "tween_opacity", layer: "Ball", from: 1, to: 4, startOpacity: 255, endOpacity: 100, easing: "linear" } }),
      "tween_opacity",
    );
    assert.equal(twOp.json.results[0].updated[3].opacity, 100);
    parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "oscillate", layer: "Ball", from: 1, to: 4, ampY: 2, cycles: 1 } }),
      "oscillate",
    );
    const dupRange = parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "duplicate_range", from: 1, to: 3, reverse: true } }),
      "duplicate_range",
    );
    assert.equal(dupRange.json.results[0].frameCount, 7);
    parseResult(await client.callTool({ name: "manage_layer", arguments: { file: animSp, action: "add", name: "Shadow" } }), "add shadow");
    const ensured = parseResult(
      await client.callTool({ name: "animate_cels", arguments: { file: animSp, action: "ensure_layers", layer: "Shadow" } }),
      "ensure_layers",
    );
    assert.equal(ensured.json.results[0].createdCels, 7);
    console.log(`[6] animate_cels (propagate, tween_position, tween_opacity, oscillate, duplicate_range rev, ensure_layers) OK`);

    // 8. analyze_sprite (compare_frames, get_bounds, lint, color_stats, audit_animation)
    // Add a lone stray pixel & near-duplicate color to test lint & color_stats
    parseResult(
      await client.callTool({
        name: "draw_pixels",
        arguments: { file: animSp, layer: "Ball", frame: 1, pixels: [{ x: 23, y: 23, color: "#00e034" }] },
      }),
      "stray pixel",
    );
    const cmp = parseResult(
      await client.callTool({ name: "analyze_sprite", arguments: { file: animSp, action: "compare_frames", frameA: 1, frameB: 4 } }),
      "compare_frames",
    );
    assert.equal(cmp.json.results[0].identical, false);
    assert(cmp.json.results[0].changedPixels > 0);
    const bnd = parseResult(
      await client.callTool({ name: "analyze_sprite", arguments: { file: animSp, action: "get_bounds", layer: "Ball" } }),
      "get_bounds",
    );
    assert.equal(bnd.json.results[0].bounds.length, 7);
    assert(bnd.json.results[0].unionBounds.width > 6);
    const lint = parseResult(
      await client.callTool({ name: "analyze_sprite", arguments: { file: animSp, action: "lint", frame: 1 } }),
      "lint",
    );
    assert.equal(lint.json.results[0].clean, false);
    assert.equal(lint.json.results[0].lonePixelCount, 1);
    assert(lint.json.results[0].emptyCels.length >= 1);
    const stats = parseResult(
      await client.callTool({ name: "analyze_sprite", arguments: { file: animSp, action: "color_stats", frame: 1, nearThreshold: 16 } }),
      "color_stats",
    );
    assert.equal(stats.json.results[0].uniqueColors, 2);
    assert(stats.json.results[0].nearDuplicates.length >= 1);
    const audit = parseResult(
      await client.callTool({ name: "analyze_sprite", arguments: { file: animSp, action: "audit_animation" } }),
      "audit_animation",
    );
    assert.equal(audit.json.results[0].frameCount, 7);
    console.log(`[7] analyze_sprite (compare=${cmp.json.results[0].changedPixels}px, lone=${lint.json.results[0].lonePixelCount}, nearDups=${stats.json.results[0].nearDuplicates.length}) OK`);

    // 9. manage_slices (add 9-patch + pivot, list, set, delete)
    const slAdd = parseResult(
      await client.callTool({
        name: "manage_slices",
        arguments: {
          file: sp, action: "add", name: "Button", x: 0, y: 0, width: 16, height: 16,
          center: { x: 4, y: 4, width: 8, height: 8 }, pivot: { x: 8, y: 8 }, color: "#00ff00", data: "ui-btn",
        },
      }),
      "slice add",
    );
    assert.equal(slAdd.json.results[0].center.width, 8);
    assert.equal(slAdd.json.results[0].pivot.x, 8);
    const slList = parseResult(await client.callTool({ name: "manage_slices", arguments: { file: sp, action: "list" } }), "slice list");
    assert.equal(slList.json.results[0].count, 1);
    parseResult(await client.callTool({ name: "manage_slices", arguments: { file: sp, action: "set", name: "Button", newName: "Panel", clearPivot: true } }), "slice set");
    parseResult(await client.callTool({ name: "manage_slices", arguments: { file: sp, action: "delete", name: "Panel" } }), "slice del");
    console.log(`[8] manage_slices (9-patch center, pivot, list, set, delete) OK`);

    // 10. manage_tilemap (create_layer, add_tile, draw_tile, set_tiles with flipX, get_tile, info)
    const tmFile = path.join(workDir, "map.aseprite");
    parseResult(await client.callTool({ name: "create_sprite", arguments: { file: tmFile, width: 32, height: 32 } }), "tm create");
    const tmLayer = parseResult(
      await client.callTool({ name: "manage_tilemap", arguments: { file: tmFile, action: "create_layer", name: "Ground", tileWidth: 8, tileHeight: 8 } }),
      "tm layer",
    );
    assert.equal(tmLayer.json.results[0].tileWidth, 8);
    parseResult(
      await client.callTool({
        name: "manage_tilemap",
        arguments: {
          file: tmFile, action: "draw_tile", layer: "Ground", tileIndex: 1,
          legend: { G: "#008751", L: "#00e436" },
          rows: ["LLLLLLLL", "GGGGGGGG", "GGGGGGGG", "GGGGGGGG", "GGGGGGGG", "GGGGGGGG", "GGGGGGGG", "GGGGGGGG"],
        },
      }),
      "tm draw_tile",
    );
    parseResult(
      await client.callTool({
        name: "manage_tilemap",
        arguments: {
          file: tmFile, action: "set_tiles", layer: "Ground",
          tiles: [{ col: 0, row: 0, tile: 1 }, { col: 1, row: 0, tile: 1, flipX: true }],
        },
      }),
      "tm set_tiles",
    );
    const gotTile = parseResult(
      await client.callTool({ name: "manage_tilemap", arguments: { file: tmFile, action: "get_tile", layer: "Ground", col: 1, row: 0 } }),
      "tm get_tile",
    );
    assert.equal(gotTile.json.results[0].tile, 1);
    assert.equal(gotTile.json.results[0].flipX, true);
    const tmInfo = parseResult(
      await client.callTool({ name: "manage_tilemap", arguments: { file: tmFile, action: "info", layer: "Ground" } }),
      "tm info",
    );
    assert.equal(tmInfo.json.results[0].tileCount, 2); // empty 0 + tile 1
    console.log(`[9] manage_tilemap (create, draw_tile, set_tiles+flipX, get_tile, info) OK`);

    // 11. export_asset (format="layers") & import_asset (image + copy_layers)
    const layersOutDir = path.join(workDir, "exported-layers");
    const expLayers = parseResult(
      await client.callTool({ name: "export_asset", arguments: { file: sp, format: "layers", output: layersOutDir, prefix: "ly_" } }),
      "export_layers",
    );
    assert.equal(expLayers.json.results[0].exported, 3);
    const firstExportedPng = expLayers.json.results[0].files[0].file;

    parseResult(await client.callTool({ name: "commit_changes", arguments: { file: sp } }), "commit sp");
    const dstSp = path.join(workDir, "combined.aseprite");
    parseResult(await client.callTool({ name: "create_sprite", arguments: { file: dstSp, width: 32, height: 32 } }), "create dst");
    const impImg = parseResult(
      await client.callTool({ name: "import_asset", arguments: { file: dstSp, action: "image", sourceFile: firstExportedPng, name: "ImportedPNG" } }),
      "import_image",
    );
    assert.equal(impImg.json.results[0].layer, "ImportedPNG");
    const impLayers = parseResult(
      await client.callTool({ name: "import_asset", arguments: { file: dstSp, action: "copy_layers", sourceFile: sp, layers: ["Shapes"], prefix: "Ref_" } }),
      "copy_layers",
    );
    assert.equal(impLayers.json.results[0].copied[0].name, "Ref_Shapes");
    console.log(`[10] export_asset(layers) & import_asset(image + copy_layers) OK`);

    console.log("\nALL STAGE 3 PRO PIXEL-ART E2E TESTS PASSED!");
  } finally {
    await client.close();
    await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("\nSTAGE 3 E2E FAILED:", err);
  process.exit(1);
});
