#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HybridBackend } from "./hybrid-backend.js";
import { registerTools } from "./tools.js";

const SERVER_INSTRUCTIONS = [
  "Aseprite Studio MCP — dual-mode pixel-art server (Live WebSocket GUI Bridge + Safe Staged CLI).",
  "Core workflow:",
  "1. Check `aseprite_status` if unsure whether Live mode is active. In Live mode, `file` also accepts '@active', '@index:N', or '@name:Sprite-0001'.",
  "2. Plan palettes first with `manage_palette` (`generate_ramp` for hue-shifted cool shadows / warm highlights, or `load_preset` for retro palettes).",
  "3. Organize sprites into semantic layers (`Shadow`, `FX_Aura_Back`, `Back_Limbs`, `Body`, `Head`, `Front_Limbs`, `FX_Attack`) so parts articulate independently and back VFX never obscure eyes/faces.",
  "4. Combine multi-step edits into `batch_ops` (or `run_lua` with `ops.fillPoly`, `ops.drawCapsule`, `ops.silhouetteMask`, `ops.outlineMask`, and optional `timeoutMs`) for speed and single-step undo.",
  "5. Inspect visually after each pass with `render_preview` (`tag` for animation strips, `region: 'auto'` to auto-crop, `onion: true` + `onionNext: true` to inspect motion arcs, `grid: true` for alignment).",
  "6. Shade with one consistent light direction using `apply_effect` (`dither_gradient`, `adjust_hsl`, `silhouette_aura` for boss/charge glow, `hit_flash` for impact frames) and `add_outline`.",
  "7. Animate organically with `animate_cels` (`tween_rotation`, `squash_stretch`, `wave_deform` for tails/capes/wings, `smear_trail`, `tween_position`/`opacity`, `oscillate` with phase lag — avoid stiff uniform bobbing).",
  "8. QA before committing with `analyze_sprite` (`lint`, `color_stats`, `compare_frames`, `get_bounds`, `audit_animation`).",
  "9. Export engine-ready bundles in one call via `export_asset(format='pack')` (master sheet + JSON + all per-tag PNG strips & scaled GIFs) and persist via `commit_changes`.",
].join("\n");

async function main() {
  const server = new McpServer(
    {
      name: "aseprite-studio-mcp",
      version: "0.4.0",
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  const backend = new HybridBackend();
  await backend.init();
  registerTools(server, backend);

  const shutdown = async () => {
    await backend.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const live = backend.bridge.getStatus();
  const wsInfo = live.listening ? `live-bridge=${live.url}` : `live-bridge=off`;
  console.error(`[aseprite-studio-mcp] v0.4.0 running on stdio (mode=${backend.mode}, ${wsInfo})`);
}

main().catch((err) => {
  console.error("[aseprite-studio-mcp] fatal:", err);
  process.exit(1);
});
