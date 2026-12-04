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
  "3. Organize sprites into semantic layers (Shadow, Body, Head, Equipment, FX) so animation parts move independently.",
  "4. Combine multi-step edits into `batch_ops` with `preview: true` for speed and single-step undo (native Ctrl+Z in Live, snapshot journal in Staged).",
  "5. Inspect visually after each pass with `render_preview` (`region` to zoom into details, `onion: true` for motion, `grid: true` for alignment).",
  "6. Shade with one consistent light direction using `apply_effect` (`dither_gradient` with `maskToSolid: true`, `adjust_hsl`) and `add_outline` for silhouette readability.",
  "7. Animate with `animate_cels` (`propagate`, `tween_position` / `tween_opacity` with easing, `oscillate`, `duplicate_range` with `reverse: true`).",
  "8. QA before committing with `analyze_sprite` (`lint` for stray pixels/islands, `color_stats` for palette drift, `compare_frames`, `get_bounds`, `audit_animation`).",
  "9. Persist edits via `commit_changes` (automatically creates a rollback backup; checks disk conflicts in Staged mode).",
].join("\n");

async function main() {
  const server = new McpServer(
    {
      name: "aseprite-studio-mcp",
      version: "0.3.0",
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
  console.error(`[aseprite-studio-mcp] v0.3.0 running on stdio (mode=${backend.mode}, ${wsInfo})`);
}

main().catch((err) => {
  console.error("[aseprite-studio-mcp] fatal:", err);
  process.exit(1);
});
