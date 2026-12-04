import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ExecResult, PreviewOptions, ReadSource } from "./backend.js";
import { resolveUserPath } from "./config.js";
import type { HybridBackend } from "./hybrid-backend.js";

const toLuaPath = (p: string) => p.replace(/\\/g, "/");

export interface SharedToolSchemas {
  FrameSpec: z.ZodTypeAny;
  ColorSpec: z.ZodTypeAny;
  SourceEnum: z.ZodTypeAny;
  PreviewOptSchema: z.ZodTypeAny;
  okExec: (res: ExecResult) => CallToolResult;
  wrap: (fn: () => Promise<CallToolResult>) => Promise<CallToolResult>;
}

const DitherMatrixEnum = z.enum(["checker", "bayer2x2", "bayer4x4", "bayer8x8"]);
const GradientDirEnum = z.enum(["horizontal", "vertical", "diagonal", "diagonal_rev", "radial"]);
const EasingEnum = z.enum([
  "linear",
  "ease_in",
  "ease_out",
  "ease_in_out",
  "cubic_in",
  "cubic_out",
  "cubic_in_out",
  "back",
  "bounce",
  "elastic",
]);

/**
 * Registers the 8 Stage 3 pro pixel-art MCP tools (effects/dithering, region editing,
 * built-in pixel text, animation tweening/oscillation, visual analysis/lint, slices,
 * tilemaps, and image/layer import). All schemas stay free of JSON Schema tuple arrays.
 */
export function registerProTools(server: McpServer, backend: HybridBackend, shared: SharedToolSchemas): void {
  const { FrameSpec, ColorSpec, SourceEnum, PreviewOptSchema, okExec, wrap } = shared;

  // -------------------------------------------------------------------------
  // 9. Effects & Ordered Dithering
  // -------------------------------------------------------------------------

  server.registerTool(
    "apply_effect",
    {
      description:
        "Apply pixel-art shading & color effects: HSL adjustment, brightness/contrast, color invert, ordered Bayer dithering gradient/pattern, smooth/banded gradient rect, or 3x3 convolution filter.",
      inputSchema: {
        file: z.string().describe("Target .aseprite path or '@active' in Live mode."),
        action: z.enum([
          "adjust_hsl",
          "brightness_contrast",
          "invert",
          "dither_gradient",
          "dither_pattern",
          "gradient_rect",
          "convolution",
        ]),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        x: z.number().int().optional().describe("Optional region X (default 0)."),
        y: z.number().int().optional().describe("Optional region Y (default 0)."),
        width: z.number().int().min(1).optional().describe("Optional region width (default remaining canvas)."),
        height: z.number().int().min(1).optional().describe("Optional region height (default remaining canvas)."),
        hue: z.number().min(-180).max(180).optional().describe("For adjust_hsl: hue shift in degrees."),
        saturation: z.number().min(-100).max(100).optional().describe("For adjust_hsl: saturation delta (-100..100)."),
        lightness: z.number().min(-100).max(100).optional().describe("For adjust_hsl: lightness delta (-100..100)."),
        brightness: z.number().min(-100).max(100).optional().describe("For brightness_contrast (-100..100)."),
        contrast: z.number().min(-100).max(100).optional().describe("For brightness_contrast (-100..100)."),
        color1: ColorSpec.optional().describe("Start/primary color for dither_gradient, dither_pattern, gradient_rect."),
        color2: ColorSpec.optional().describe("End/secondary color for dither_gradient, dither_pattern, gradient_rect."),
        direction: GradientDirEnum.optional().describe("Gradient direction (default 'vertical')."),
        matrix: DitherMatrixEnum.optional().describe("Ordered dithering matrix (default 'bayer4x4')."),
        ratio: z.number().min(0).max(1).optional().describe("For dither_pattern: mix ratio of color2 (0..1, default 0.5)."),
        steps: z.number().int().min(2).max(64).optional().describe("For gradient_rect: optional posterize band count."),
        maskToSolid: z.boolean().optional().describe("Only affect existing non-transparent silhouette pixels (default false)."),
        preset: z.enum(["sharpen", "blur", "gaussian", "emboss", "edge"]).optional().describe("For convolution."),
        kernel: z.array(z.number()).min(9).max(9).optional().describe("For convolution: custom 9-number 3x3 kernel."),
        divisor: z.number().optional().describe("For convolution: optional divisor override."),
        bias: z.number().optional().describe("For convolution: optional additive bias."),
        preserveAlpha: z.boolean().optional().describe("For convolution: keep original pixel alpha (default true)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          adjust_hsl: "adjust_hsl",
          brightness_contrast: "brightness_contrast",
          invert: "invert_colors",
          dither_gradient: "dither_gradient",
          dither_pattern: "dither_pattern",
          gradient_rect: "gradient_rect",
          convolution: "apply_convolution",
        };
        const op = opMap[action];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 10. Region Editing
  // -------------------------------------------------------------------------

  server.registerTool(
    "edit_region",
    {
      description: "Move, copy, or erase rectangular pixel regions, or erase all pixels matching a color.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["move", "copy", "erase", "erase_color"]),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        width: z.number().int().min(1).optional(),
        height: z.number().int().min(1).optional(),
        dx: z.number().int().optional().describe("Relative X delta (for move/copy)."),
        dy: z.number().int().optional().describe("Relative Y delta (for move/copy)."),
        toX: z.number().int().optional().describe("Absolute destination X (for move/copy)."),
        toY: z.number().int().optional().describe("Absolute destination Y (for move/copy)."),
        layer: z.string().optional().describe("Target layer ('*' allowed for erase_color)."),
        frame: FrameSpec.optional(),
        fromLayer: z.string().optional().describe("Source layer (for copy)."),
        toLayer: z.string().optional().describe("Destination layer (for copy)."),
        fromFrame: z.number().int().min(1).optional().describe("Source frame (for copy)."),
        toFrame: FrameSpec.optional().describe("Destination frame(s) (for copy)."),
        overwrite: z.boolean().optional().describe("For copy: also overwrite destination with transparent pixels."),
        color: ColorSpec.optional().describe("For erase_color: color to erase."),
        tolerance: z.number().int().min(0).max(255).optional().describe("For erase_color: channel tolerance."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          move: "move_region",
          copy: "copy_region",
          erase: "erase_region",
          erase_color: "erase_color",
        };
        const op = opMap[action];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 11. Built-in 5x7 Crisp Pixel Bitmap Text
  // -------------------------------------------------------------------------

  server.registerTool(
    "draw_text",
    {
      description:
        "Draw or measure crisp pixel-art text using a built-in cross-platform 5x7 ASCII bitmap font (no external font files needed; supports drop shadow & 1px outline).",
      inputSchema: {
        file: z.string(),
        action: z.enum(["draw", "measure"]).optional().describe("Default 'draw'."),
        text: z.string().min(1).describe("Text string (supports '\\n' multi-line)."),
        x: z.number().int().optional().describe("Top-left X coordinate (default 0)."),
        y: z.number().int().optional().describe("Top-left Y coordinate (default 0)."),
        color: ColorSpec.optional().describe("Text color (default '#ffffff')."),
        shadowColor: ColorSpec.optional().describe("Optional drop-shadow color offset by (+scale, +scale)."),
        outlineColor: ColorSpec.optional().describe("Optional 4-way 1px outline color."),
        scale: z.number().int().min(1).max(16).optional().describe("Integer pixel scale (default 1)."),
        spacing: z.number().int().min(0).max(16).optional().describe("Character spacing in unscaled px (default 1)."),
        lineSpacing: z.number().int().min(0).max(16).optional().describe("Line spacing in unscaled px (default 2)."),
        align: z.enum(["left", "center", "right"]).optional().describe("Multi-line alignment (default 'left')."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        source: SourceEnum.optional().describe("For action='measure'."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action = "draw", source, preview, ...args }) =>
      wrap(async () => {
        if (action === "measure") {
          return okExec(await backend.read(file, [{ op: "measure_text", args }], source as ReadSource | undefined));
        }
        return okExec(
          await backend.mutate(file, [{ op: "draw_text", args }], {
            label: `draw_text("${args.text.slice(0, 16)}")`,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 12. Advanced Animation (Propagate, Tween, Oscillate, Duplicate Range)
  // -------------------------------------------------------------------------

  server.registerTool(
    "animate_cels",
    {
      description:
        "High-level animation tools: propagate cels across frames, duplicate (and optionally reverse) a frame range, batch offset cels, tween cel position or opacity with easing, oscillate/bob cels for idle loops, or ensure missing cels exist.",
      inputSchema: {
        file: z.string(),
        action: z.enum([
          "propagate",
          "duplicate_range",
          "offset",
          "tween_position",
          "tween_opacity",
          "oscillate",
          "ensure_layers",
        ]),
        layer: z.string().optional().describe("Layer name/path (or '*' for propagate/offset/ensure_layers)."),
        layers: z.array(z.string()).min(1).optional().describe("Optional list of layers (for propagate/offset/ensure_layers)."),
        fromFrame: z.number().int().min(1).optional().describe("Source frame (for propagate)."),
        toFrames: FrameSpec.optional().describe("Destination frame(s) (for propagate, default 'all')."),
        skipExisting: z.boolean().optional().describe("For propagate: do not overwrite existing cels."),
        from: z.number().int().min(1).optional().describe("Start frame (for duplicate_range/tween/oscillate)."),
        to: z.number().int().min(1).optional().describe("End frame (for duplicate_range/tween/oscillate)."),
        after: z.number().int().min(1).optional().describe("For duplicate_range: insert after this frame (default end)."),
        reverse: z.boolean().optional().describe("For duplicate_range: reverse order to bake ping-pong loops."),
        frames: FrameSpec.optional().describe("Target frame(s) (for offset/ensure_layers, default 'all')."),
        dx: z.number().int().optional().describe("X offset (for offset or relative tween_position)."),
        dy: z.number().int().optional().describe("Y offset (for offset or relative tween_position)."),
        startX: z.number().int().optional().describe("For tween_position (defaults to start cel X)."),
        startY: z.number().int().optional().describe("For tween_position (defaults to start cel Y)."),
        endX: z.number().int().optional().describe("For tween_position."),
        endY: z.number().int().optional().describe("For tween_position."),
        startOpacity: z.number().int().min(0).max(255).optional().describe("For tween_opacity (defaults to start cel opacity)."),
        endOpacity: z.number().int().min(0).max(255).optional().describe("For tween_opacity."),
        easing: EasingEnum.optional().describe("Easing curve for tween_position / tween_opacity (default 'linear')."),
        ampX: z.number().optional().describe("For oscillate: horizontal amplitude in px."),
        ampY: z.number().optional().describe("For oscillate: vertical amplitude in px."),
        cycles: z.number().positive().optional().describe("For oscillate: number of wave cycles across range (default 1)."),
        phase: z.number().optional().describe("For oscillate: initial phase offset 0..1 (default 0)."),
        wave: z.enum(["sine", "triangle"]).optional().describe("For oscillate: waveform (default 'sine')."),
        autoCopy: z.boolean().optional().describe("For tween/oscillate: copy start cel to empty frames automatically (default true)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          propagate: "propagate_cels",
          duplicate_range: "duplicate_frame_range",
          offset: "offset_cels",
          tween_position: "tween_cel_position",
          tween_opacity: "tween_cel_opacity",
          oscillate: "oscillate_cels",
          ensure_layers: "ensure_layers",
        };
        const op = opMap[action];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 13. Visual Analysis & Quality Linting
  // -------------------------------------------------------------------------

  server.registerTool(
    "analyze_sprite",
    {
      description:
        "Inspect & critique pixel art quality: diff two frames (compare_frames), measure drawn bounding boxes & ground line (get_bounds), detect orphan/lone pixels & detached islands & empty cels (lint), compute color histogram & near-duplicate palette drift (color_stats), or audit animation layer coverage & tag overlaps (audit_animation).",
      inputSchema: {
        file: z.string(),
        action: z.enum(["compare_frames", "get_bounds", "lint", "color_stats", "audit_animation"]),
        frameA: z.number().int().min(1).optional().describe("First frame (for compare_frames)."),
        frameB: z.number().int().min(1).optional().describe("Second frame (for compare_frames)."),
        frame: z.number().int().min(1).optional().describe("Frame to inspect (for lint/color_stats, default 1)."),
        frames: FrameSpec.optional().describe("Frame(s) for get_bounds (default 'all')."),
        layer: z.string().optional().describe("Optional layer/group name or path to isolate."),
        x: z.number().int().optional().describe("Optional region X (for compare_frames)."),
        y: z.number().int().optional().describe("Optional region Y (for compare_frames)."),
        width: z.number().int().min(1).optional().describe("Optional region width (for compare_frames)."),
        height: z.number().int().min(1).optional().describe("Optional region height (for compare_frames)."),
        islandThreshold: z.number().int().min(1).optional().describe("For lint: max pixel count flagged as small detached island (default 4)."),
        nearThreshold: z.number().int().min(1).max(255).optional().describe("For color_stats: max channel diff flagged as near-duplicate (default 16)."),
        maxReport: z.number().int().min(1).max(512).optional().describe("For lint: max reported coordinates per category (default 64)."),
        source: SourceEnum.optional(),
      },
    },
    async ({ file, action, source, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          compare_frames: "compare_frames",
          get_bounds: "get_bounds",
          lint: "lint_sprite",
          color_stats: "color_stats",
          audit_animation: "audit_animation",
        };
        return okExec(await backend.read(file, [{ op: opMap[action], args }], source as ReadSource | undefined));
      }),
  );

  // -------------------------------------------------------------------------
  // 14. Slices & 9-Patch
  // -------------------------------------------------------------------------

  const RectObj = z.object({
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().min(1),
    height: z.number().int().min(1),
  });

  server.registerTool(
    "manage_slices",
    {
      description: "List, create, update, or delete named sprite slices with optional 9-patch center rect and pivot point.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["list", "add", "set", "delete"]),
        name: z.string().optional().describe("Slice name (required for add/set/delete)."),
        newName: z.string().optional().describe("New slice name (for set)."),
        x: z.number().int().optional().describe("Slice bounds X."),
        y: z.number().int().optional().describe("Slice bounds Y."),
        width: z.number().int().min(1).optional().describe("Slice bounds width."),
        height: z.number().int().min(1).optional().describe("Slice bounds height."),
        center: RectObj.optional().describe("Optional 9-patch center rectangle (relative to slice bounds)."),
        pivot: z.object({ x: z.number().int(), y: z.number().int() }).optional().describe("Optional pivot point (relative to slice bounds)."),
        clearCenter: z.boolean().optional().describe("For set: remove 9-patch center."),
        clearPivot: z.boolean().optional().describe("For set: remove pivot."),
        color: z.string().optional().describe("Optional hex slice overlay color."),
        data: z.string().optional().describe("Optional user data string."),
        source: SourceEnum.optional().describe("For action='list'."),
      },
    },
    async ({ file, action, source, ...args }) =>
      wrap(async () => {
        if (action === "list") {
          return okExec(await backend.read(file, [{ op: "list_slices", args: {} }], source as ReadSource | undefined));
        }
        const opMap: Record<string, string> = { add: "add_slice", set: "set_slice", delete: "delete_slice" };
        return okExec(await backend.mutate(file, [{ op: opMap[action], args }], { label: `${opMap[action]}(${args.name ?? ""})` }));
      }),
  );

  // -------------------------------------------------------------------------
  // 15. Tilemaps & Tilesets
  // -------------------------------------------------------------------------

  server.registerTool(
    "manage_tilemap",
    {
      description:
        "Create and edit Aseprite tilemap layers & tilesets: create_layer, inspect info, add_tile slots, draw_tile artwork (ASCII rows+legend or pixels), set_tiles on grid (with optional flipX/flipY/flipD), or get_tile.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["info", "create_layer", "add_tile", "draw_tile", "set_tiles", "get_tile"]),
        layer: z.string().optional().describe("Tilemap layer name/path."),
        name: z.string().optional().describe("New tilemap layer name (for create_layer)."),
        tileWidth: z.number().int().min(1).max(512).optional().describe("Tile width in px (for create_layer, default 16)."),
        tileHeight: z.number().int().min(1).max(512).optional().describe("Tile height in px (for create_layer, default 16)."),
        count: z.number().int().min(1).max(256).optional().describe("Number of empty tiles to append (for add_tile, default 1)."),
        tileIndex: z.number().int().min(1).optional().describe("1-based tile index to draw into (0 is empty tile; auto-expands tileset)."),
        rows: z.array(z.string()).min(1).optional().describe("For draw_tile: ASCII pixel rows."),
        legend: z.record(z.string(), ColorSpec).optional().describe("For draw_tile: single-char color legend."),
        skipChar: z.string().length(1).optional().describe("For draw_tile: skip char (default '.')."),
        pixels: z
          .array(z.object({ x: z.number().int(), y: z.number().int(), color: ColorSpec.optional() }))
          .min(1)
          .optional()
          .describe("For draw_tile: individual pixel list."),
        color: ColorSpec.optional().describe("For draw_tile: default pixel color."),
        x: z.number().int().optional().describe("For draw_tile: X offset within tile."),
        y: z.number().int().optional().describe("For draw_tile: Y offset within tile."),
        tiles: z
          .array(
            z.object({
              col: z.number().int().min(0),
              row: z.number().int().min(0),
              tile: z.number().int().min(0),
              flipX: z.boolean().optional(),
              flipY: z.boolean().optional(),
              flipD: z.boolean().optional(),
            }),
          )
          .min(1)
          .optional()
          .describe("For set_tiles: list of tile placements with optional flip flags."),
        grid: z.array(z.array(z.number().int().min(0))).min(1).optional().describe("For set_tiles: 2D array of tile indices [row][col]."),
        col: z.number().int().min(0).optional().describe("Tile column (for get_tile, or top-left offset for set_tiles grid)."),
        row: z.number().int().min(0).optional().describe("Tile row (for get_tile, or top-left offset for set_tiles grid)."),
        frame: z.number().int().min(1).optional().describe("1-based frame number (default 1)."),
        source: SourceEnum.optional().describe("For read actions ('info', 'get_tile')."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, source, preview, ...args }) =>
      wrap(async () => {
        if (action === "info" || action === "get_tile") {
          const op = action === "info" ? "get_tilemap_info" : "get_tile";
          return okExec(await backend.read(file, [{ op, args }], source as ReadSource | undefined));
        }
        const opMap: Record<string, string> = {
          create_layer: "create_tilemap_layer",
          add_tile: "add_tile",
          draw_tile: "draw_tile",
          set_tiles: "set_tiles",
        };
        const op = opMap[action];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 16. Import Images & Copy Layers Across Sprites
  // -------------------------------------------------------------------------

  server.registerTool(
    "import_asset",
    {
      description:
        "Import an external image file (PNG/GIF/BMP) onto a new or existing layer, or copy named image layers from another .aseprite file into this sprite.",
      inputSchema: {
        file: z.string().describe("Destination .aseprite path or '@active' in Live mode."),
        action: z.enum(["image", "copy_layers"]),
        sourceFile: z.string().describe("Source image path (action='image') or source .aseprite path (action='copy_layers')."),
        layer: z.string().optional().describe("For image: destination layer name (created if missing)."),
        name: z.string().optional().describe("For image: new layer name when 'layer' is omitted."),
        frame: z.number().int().min(1).optional().describe("For image: target frame (default 1)."),
        x: z.number().int().optional().describe("For image: placement X offset (default 0)."),
        y: z.number().int().optional().describe("For image: placement Y offset (default 0)."),
        resizeCanvas: z.boolean().optional().describe("For image: expand canvas if imported image exceeds bounds."),
        layers: z.array(z.string()).min(1).optional().describe("For copy_layers: layer names/paths to copy (all image layers if omitted)."),
        prefix: z.string().optional().describe("For copy_layers: optional name prefix for copied layers."),
        expandFrames: z.boolean().optional().describe("For copy_layers: add frames if source sprite has more frames."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, sourceFile, preview, ...args }) =>
      wrap(async () => {
        const absSource = resolveUserPath(sourceFile);
        const op = action === "image" ? "import_image" : "copy_layers_from";
        return okExec(
          await backend.mutate(file, [{ op, args: { ...args, sourceFile: toLuaPath(absSource) } }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );
}
