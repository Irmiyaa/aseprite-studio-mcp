import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ExecResult, type PreviewOptions, type ReadSource, type RenderedPreview } from "./backend.js";
import { resolveUserPath } from "./config.js";
import type { HybridBackend } from "./hybrid-backend.js";
import type { Op } from "./runner.js";
import { registerProTools } from "./tools-pro.js";

const toLuaPath = (p: string) => p.replace(/\\/g, "/");

const FrameSpec = z.union([z.number().int().min(1), z.string(), z.array(z.number().int().min(1)).min(1)]);
const ColorSpec = z.union([z.string(), z.number().int().min(0).max(255)]);
const SourceEnum = z.enum(["auto", "staged", "disk", "live"]);

const PreviewRegionSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
});

const PreviewRegionOrAutoSchema = z.union([z.literal("auto"), PreviewRegionSchema]);

const PreviewOptSchema = z
  .union([
    z.boolean(),
    z.object({
      frame: z.number().int().min(1).optional(),
      frames: FrameSpec.optional(),
      tag: z.string().optional().describe("Optional animation tag name to preview directly."),
      scale: z.number().int().min(1).max(64).optional(),
      background: z.string().optional(),
      grid: z.boolean().optional(),
      layer: z.string().optional(),
      onion: z.boolean().optional(),
      onionNext: z.boolean().optional().describe("Overlay next frame silhouette in translucent green."),
      columns: z.number().int().min(1).optional(),
      maxSize: z.number().int().min(32).max(2048).optional(),
      region: PreviewRegionOrAutoSchema.optional().describe("Optional crop region { x, y, width, height } or 'auto' to crop to non-transparent bounds."),
      regionPadding: z.number().int().min(0).max(64).optional().describe("Padding in px when region='auto' (default 2)."),
    }),
  ])
  .optional()
  .describe("Return an inline PNG preview in the same Aseprite call (true or options object).");

function okJson(data: unknown, preview?: RenderedPreview): CallToolResult {
  const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(data, null, 2) }];
  if (preview) {
    content.push({ type: "image", data: preview.base64, mimeType: preview.mimeType });
  }
  return { content };
}

function okExec(res: ExecResult): CallToolResult {
  const { preview, ...rest } = res;
  const payload = preview
    ? { ...rest, previewMeta: { width: preview.width, height: preview.height, scale: preview.scale, frames: preview.frames } }
    : rest;
  return okJson(payload, preview);
}

function errResult(err: unknown): CallToolResult {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: `Error: ${msg}` }] };
}

async function wrap(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return errResult(err);
  }
}

async function sanitizeExportArgs(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const next = { ...args };
  if (op === "export_png" || op === "export_gif" || op === "export_spritesheet") {
    if (typeof next.output === "string") {
      const absOut = resolveUserPath(next.output);
      await fs.mkdir(path.dirname(absOut), { recursive: true });
      next.output = toLuaPath(absOut);
    }
    if (typeof next.data === "string" && next.data.length > 0) {
      const absData = resolveUserPath(next.data);
      await fs.mkdir(path.dirname(absData), { recursive: true });
      next.data = toLuaPath(absData);
    }
  } else if (op === "export_layers" || op === "export_pack") {
    if (typeof next.output === "string") {
      const absDir = resolveUserPath(next.output);
      await fs.mkdir(absDir, { recursive: true });
      next.output = toLuaPath(absDir);
    }
  } else if (op === "import_image" || op === "copy_layers_from") {
    if (typeof next.sourceFile === "string") {
      next.sourceFile = toLuaPath(resolveUserPath(next.sourceFile));
    }
  }
  return next;
}

export function registerTools(server: McpServer, backend: HybridBackend): void {
  // -------------------------------------------------------------------------
  // 1. Session, Live Bridge, Staging, Undo/Redo, Backups, Batch
  // -------------------------------------------------------------------------

  server.registerTool(
    "aseprite_status",
    {
      description:
        "Inspect server mode (auto/live/staged), Live WebSocket Bridge connection & open sprites in Aseprite GUI, Aseprite binary path, active staged sessions, undo/redo journal, and disk conflict status.",
      inputSchema: {
        file: z.string().optional().describe("Optional sprite file path for detailed staged session & journal status."),
      },
    },
    async ({ file }) => wrap(async () => okJson(await backend.status(file))),
  );

  server.registerTool(
    "aseprite_live",
    {
      description:
        "Control the real-time Aseprite Live WebSocket Bridge: switch server mode (auto/live/staged), inspect bridge connection, ping latency, or list/open/activate/save/close open sprites in Aseprite GUI. In Live mode, any tool also accepts '@active', '@index:N', or '@name:Sprite-0001' as 'file'.",
      inputSchema: {
        action: z
          .enum(["status", "set_mode", "ping", "list_sprites", "activate_sprite", "open_sprite", "save_sprite", "close_sprite"])
          .describe("Live Bridge action to perform."),
        mode: z.enum(["auto", "live", "staged"]).optional().describe("Target mode when action='set_mode'."),
        file: z
          .string()
          .optional()
          .describe("Sprite path or live target ('@active', '@index:1', '@name:...') for activate/open/save/close."),
        saveAs: z.string().optional().describe("Optional destination path when action='save_sprite'."),
        force: z.boolean().optional().describe("Allow closing a modified sprite without saving (action='close_sprite')."),
      },
    },
    async ({ action, mode, file, saveAs, force }) =>
      wrap(async () => {
        switch (action) {
          case "status": {
            const live = backend.bridge.getStatus();
            let openSprites;
            if (live.connected) {
              try {
                openSprites = (await backend.live.listSprites()).sprites;
              } catch {
                // ignore
              }
            }
            return okJson({
              requestedMode: backend.mode,
              effectiveMode: backend.effectiveMode,
              live,
              openSprites,
            });
          }
          case "set_mode": {
            if (!mode) throw new Error("'mode' (auto | live | staged) is required for action='set_mode'.");
            return okJson(await backend.setMode(mode));
          }
          case "ping":
            return okJson(await backend.live.ping());
          case "list_sprites":
            return okJson(await backend.live.listSprites());
          case "activate_sprite":
            if (!file) throw new Error("'file' (path, '@active', '@index:N', or '@name:...') is required.");
            return okJson(await backend.live.activateSprite(file));
          case "open_sprite":
            if (!file) throw new Error("'file' path on disk is required for action='open_sprite'.");
            return okJson(await backend.live.openSprite(file));
          case "save_sprite":
            return okJson(await backend.live.saveSprite(file || "@active", saveAs));
          case "close_sprite":
            return okJson(await backend.live.closeSprite(file || "@active", Boolean(force)));
        }
      }),
  );

  server.registerTool(
    "commit_changes",
    {
      description:
        "Persist changes to disk with automatic pre-save rollback backup. In Staged mode: commits staged copy atomically with external disk conflict detection. In Live mode: saves the open sprite in Aseprite to disk (accepts path or '@active').",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path (or '@active' in Live mode)."),
        force: z.boolean().optional().describe("Overwrite even if the file changed on disk since staging (still backs up first)."),
        keepSession: z.boolean().optional().describe("Staged mode: keep the staged session open at a clean checkpoint after committing."),
      },
    },
    async ({ file, force, keepSession }) =>
      wrap(async () => okJson(await backend.commit(file, { force, keepSession }))),
  );

  server.registerTool(
    "discard_changes",
    {
      description:
        "Discard uncommitted changes. In Staged mode: drops staged edits and journal without modifying disk. In Live mode: closes unsaved modifications and reloads the sprite cleanly from disk.",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path (or '@active' in Live mode)."),
      },
    },
    async ({ file }) => wrap(async () => okJson(await backend.discard(file))),
  );

  server.registerTool(
    "undo_redo",
    {
      description:
        "Undo or redo recent edits. In Staged mode: steps through the snapshot journal. In Live mode: invokes Aseprite's native Ctrl+Z / Ctrl+Y undo stack directly on the open sprite.",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path (or '@active' in Live mode)."),
        action: z.enum(["undo", "redo"]).describe("Direction to step."),
        steps: z.number().int().min(1).optional().describe("Number of steps to move (default 1)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, steps, preview }) =>
      wrap(async () => {
        const res = await backend.undoRedo(file, action, steps ?? 1, preview as boolean | PreviewOptions | undefined);
        const { preview: img, ...rest } = res;
        return okJson(rest, img);
      }),
  );

  server.registerTool(
    "manage_backups",
    {
      description: "List automatic pre-commit backups for a sprite or roll back the file on disk to a previous backup.",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path."),
        action: z.enum(["list", "rollback"]).describe("'list' to inspect backups, 'rollback' to restore one."),
        backupId: z.string().optional().describe("Backup ID to restore (for rollback; defaults to most recent backup)."),
      },
    },
    async ({ file, action, backupId }) =>
      wrap(async () => {
        if (action === "list") return okJson(await backend.listBackups(file));
        return okJson(await backend.rollback(file, backupId));
      }),
  );

  server.registerTool(
    "batch_ops",
    {
      description:
        "Run multiple Aseprite operations atomically in a single Aseprite invocation and single undoable journal step. Ideal for drawing sprites, adding layers/frames/tags, and previewing in one call.",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path."),
        label: z.string().optional().describe("Short description for the journal entry."),
        ops: z
          .array(
            z.object({
              op: z.string().describe("Operation name (e.g. add_layer, draw_pattern, draw_rect, add_outline, add_frame, add_tag)."),
              args: z.record(z.string(), z.unknown()).optional().describe("Operation arguments."),
            }),
          )
          .min(1)
          .describe("Ordered list of operations to run atomically."),
        autoCommit: z.boolean().optional().describe("Commit immediately to disk after succeeding."),
        timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Optional execution timeout override in ms (useful for heavy multi-frame batches)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, label, ops, autoCommit, timeoutMs, preview }) =>
      wrap(async () => {
        const prepared: Op[] = [];
        for (const step of ops) {
          if (step.op === "render_preview") {
            throw new Error("Do not put 'render_preview' inside batch_ops; set the top-level 'preview' parameter instead.");
          }
          prepared.push({ op: step.op, args: await sanitizeExportArgs(step.op, step.args ?? {}) });
        }
        const summary = label || `batch(${prepared.map((o) => o.op).slice(0, 4).join(", ")}${prepared.length > 4 ? ", ..." : ""})`;
        const res = await backend.mutate(file, prepared, {
          label: summary,
          autoCommit,
          timeoutMs,
          preview: preview as boolean | PreviewOptions | undefined,
        });
        return okExec(res);
      }),
  );

  // -------------------------------------------------------------------------
  // 2. Sprite Creation, Inspection, Preview, Transform
  // -------------------------------------------------------------------------

  server.registerTool(
    "create_sprite",
    {
      description:
        "Create a new .aseprite sprite in a staged session (call commit_changes to write to disk, or set autoCommit=true).",
      inputSchema: {
        file: z.string().describe("Target .aseprite file path."),
        width: z.number().int().min(1).max(4096),
        height: z.number().int().min(1).max(4096),
        colorMode: z.enum(["rgb", "indexed", "gray"]).optional().describe("Default: rgb."),
        palette: z
          .enum(["pico-8", "gameboy", "sweetie-16", "db16", "db32", "endesga-32", "grayscale-8"])
          .optional()
          .describe("Optional built-in palette preset."),
        layerName: z.string().optional().describe("Initial layer name."),
        background: ColorSpec.optional().describe("Optional fill color for frame 1 (default transparent)."),
        frames: z.number().int().min(1).max(256).optional().describe("Initial frame count (default 1)."),
        frameDuration: z.number().int().min(1).optional().describe("Default frame duration in ms."),
        overwrite: z.boolean().optional().describe("Allow replacing an existing file on disk (backed up on commit)."),
        autoCommit: z.boolean().optional().describe("Write immediately to disk."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, overwrite, autoCommit, preview, ...createArgs }) =>
      wrap(async () =>
        okExec(
          await backend.createSprite(file, createArgs, {
            overwrite,
            autoCommit,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  server.registerTool(
    "inspect_sprite",
    {
      description: "Get full metadata for a sprite: dimensions, color mode, layers, cels, frames, durations, tags, slices, and palette size.",
      inputSchema: {
        file: z.string().describe("Sprite file path."),
        source: SourceEnum.optional().describe("Read from 'staged' if present ('auto', default), only 'staged', or 'disk'."),
      },
    },
    async ({ file, source }) =>
      wrap(async () => okExec(await backend.read(file, [{ op: "get_sprite_info", args: {} }], source as ReadSource | undefined))),
  );

  server.registerTool(
    "render_preview",
    {
      description:
        "Render a crisp nearest-neighbor PNG preview of one or more frames directly as an image in the response (supports pixel grid, onion skin, single layer, and staged vs disk comparison).",
      inputSchema: {
        file: z.string().describe("Sprite file path."),
        frame: z.number().int().min(1).optional().describe("Single frame to render (default 1 when frames/tag omitted)."),
        frames: FrameSpec.optional().describe("Multiple frames: 'all', 'auto' (all if <=8 else 1), '1-4', or [1,2,3]."),
        tag: z.string().optional().describe("Optional animation tag name to preview all frames of that tag directly."),
        scale: z.number().int().min(1).max(64).optional().describe("Integer zoom factor (auto-fitted if omitted)."),
        background: z.string().optional().describe("'checker' (default), 'transparent', or hex color like '#222222'."),
        grid: z.boolean().optional().describe("Draw pixel grid overlay when scale >= 4."),
        layer: z.string().optional().describe("Render only a single layer or group (name or Group/Layer path)."),
        onion: z.boolean().optional().describe("Overlay previous frame silhouette in translucent red."),
        onionNext: z.boolean().optional().describe("Overlay next frame silhouette in translucent green."),
        columns: z.number().int().min(1).optional().describe("Grid columns when rendering multiple frames."),
        maxSize: z.number().int().min(32).max(2048).optional().describe("Target auto-scale max dimension in px (default 512)."),
        region: PreviewRegionOrAutoSchema.optional().describe("Optional crop region { x, y, width, height } or 'auto' to auto-crop to content bounds."),
        regionPadding: z.number().int().min(0).max(64).optional().describe("Padding in px when region='auto' (default 2)."),
        source: SourceEnum.optional().describe("'auto' (default), 'live', 'staged', or 'disk'."),
      },
    },
    async ({ file, ...opts }) =>
      wrap(async () => {
        const res = await backend.renderPreview(file, opts as PreviewOptions);
        return okJson(
          {
            file: res.file,
            source: res.source,
            width: res.preview.width,
            height: res.preview.height,
            scale: res.preview.scale,
            frames: res.preview.frames,
          },
          res.preview,
        );
      }),
  );

  server.registerTool(
    "get_pixels",
    {
      description: "Read pixels from a sprite region as an ASCII character grid + color legend (max 16,384 pixels).",
      inputSchema: {
        file: z.string(),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        width: z.number().int().min(1).optional(),
        height: z.number().int().min(1).optional(),
        layer: z.string().optional().describe("Optional layer name/path (composite of visible layers if omitted)."),
        frame: z.number().int().min(1).optional(),
        source: SourceEnum.optional(),
      },
    },
    async ({ file, source, ...args }) =>
      wrap(async () => okExec(await backend.read(file, [{ op: "get_pixels", args }], source as ReadSource | undefined))),
  );

  server.registerTool(
    "transform_sprite",
    {
      description: "Transform a sprite or cel: resize, crop, expand canvas, flip, rotate (90/180/270), or convert color mode.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["resize", "crop", "expand", "flip", "rotate", "set_color_mode"]),
        width: z.number().int().min(1).optional(),
        height: z.number().int().min(1).optional(),
        scale: z.number().positive().optional().describe("For resize: scale multiplier."),
        method: z.enum(["nearest", "bilinear", "rotsprite"]).optional().describe("For resize (default nearest)."),
        x: z.number().int().optional().describe("For crop."),
        y: z.number().int().optional().describe("For crop."),
        left: z.number().int().optional().describe("For expand."),
        top: z.number().int().optional().describe("For expand."),
        right: z.number().int().optional().describe("For expand."),
        bottom: z.number().int().optional().describe("For expand."),
        direction: z.enum(["horizontal", "vertical"]).optional().describe("For flip."),
        target: z.enum(["sprite", "layer", "cel"]).optional().describe("For flip (default sprite)."),
        layer: z.string().optional().describe("For flip when target is layer/cel."),
        frame: FrameSpec.optional().describe("For flip when target is layer/cel."),
        angle: z.union([z.literal(90), z.literal(180), z.literal(270)]).optional().describe("For rotate (clockwise degrees)."),
        mode: z.enum(["rgb", "indexed", "gray"]).optional().describe("For set_color_mode."),
        dithering: z.string().optional().describe("For set_color_mode to indexed (e.g. 'none', 'ordered', 'old')."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          resize: "resize_sprite",
          crop: "crop_sprite",
          expand: "expand_canvas",
          flip: "flip",
          rotate: "rotate_sprite",
          set_color_mode: "set_color_mode",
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
  // 3. Layers & Cels
  // -------------------------------------------------------------------------

  server.registerTool(
    "manage_layer",
    {
      description: "Add, delete, update, duplicate, merge down, or flatten layers and layer groups.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["add", "delete", "set", "duplicate", "merge_down", "flatten"]),
        layer: z.string().optional().describe("Target layer name or Group/Layer path (required for delete/set/duplicate/merge_down)."),
        name: z.string().optional().describe("New name (for add/set/duplicate)."),
        type: z.enum(["image", "group"]).optional().describe("For add (default image)."),
        group: z.string().optional().describe("Parent group path (for add)."),
        parent: z.string().optional().describe("New parent group path, or '' for root (for set)."),
        above: z.string().optional().describe("Place above this layer (for add)."),
        below: z.string().optional().describe("Place below this layer (for add)."),
        visible: z.boolean().optional().describe("For set."),
        locked: z.boolean().optional().describe("For set."),
        opacity: z.number().int().min(0).max(255).optional().describe("For add/set."),
        blendMode: z.string().optional().describe("Blend mode like 'normal', 'multiply', 'screen', 'overlay', 'addition' (for add/set)."),
        stackIndex: z.number().int().min(1).optional().describe("For set."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          add: "add_layer",
          delete: "delete_layer",
          set: "set_layer",
          duplicate: "duplicate_layer",
          merge_down: "merge_layer_down",
          flatten: "flatten_sprite",
        };
        const op = opMap[action];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: `${op}${args.name || args.layer ? `(${args.name || args.layer})` : ""}`,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  server.registerTool(
    "manage_cel",
    {
      description: "Clear, move (relative dx/dy or absolute x/y, plus opacity), or copy cels between frames and layers.",
      inputSchema: {
        file: z.string(),
        action: z.enum(["clear", "move", "copy"]),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        dx: z.number().int().optional().describe("Relative X offset (for move)."),
        dy: z.number().int().optional().describe("Relative Y offset (for move)."),
        x: z.number().int().optional().describe("Absolute X position (for move)."),
        y: z.number().int().optional().describe("Absolute Y position (for move)."),
        opacity: z.number().int().min(0).max(255).optional().describe("Cel opacity (for move)."),
        fromLayer: z.string().optional().describe("Source layer (for copy)."),
        toLayer: z.string().optional().describe("Destination layer (for copy)."),
        fromFrame: z.number().int().min(1).optional().describe("Source frame (for copy)."),
        toFrame: FrameSpec.optional().describe("Destination frame(s) (for copy)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = { clear: "clear_cel", move: "move_cel", copy: "copy_cel" };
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
  // 4. Frames & Animation Tags
  // -------------------------------------------------------------------------

  server.registerTool(
    "manage_frames",
    {
      description: "Add frames (copied or empty), delete frames, or set frame durations (ms).",
      inputSchema: {
        file: z.string(),
        action: z.enum(["add", "delete", "set_duration"]),
        count: z.number().int().min(1).max(256).optional().describe("Number of frames to add (default 1)."),
        after: z.number().int().min(1).optional().describe("Insert after this frame number (default end)."),
        copy: z.boolean().optional().describe("Copy previous frame contents when adding (default true)."),
        frame: FrameSpec.optional().describe("Frame(s) to delete."),
        frames: FrameSpec.optional().describe("Frame(s) for set_duration (default 'all')."),
        duration: z.number().int().min(1).optional().describe("Duration in milliseconds."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          add: "add_frame",
          delete: "delete_frame",
          set_duration: "set_frame_duration",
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

  server.registerTool(
    "manage_tags",
    {
      description: "Create, update, or delete animation tags (idle, walk, attack, etc.).",
      inputSchema: {
        file: z.string(),
        action: z.enum(["add", "set", "delete"]),
        name: z.string().describe("Tag name."),
        newName: z.string().optional().describe("New tag name (for set)."),
        from: z.number().int().min(1).optional().describe("Start frame (1-based)."),
        to: z.number().int().min(1).optional().describe("End frame (1-based)."),
        direction: z.enum(["forward", "reverse", "ping_pong", "ping_pong_reverse"]).optional(),
        color: z.string().optional().describe("Hex tag color."),
        repeats: z.number().int().min(0).optional().describe("Repeat count (0 = infinite)."),
      },
    },
    async ({ file, action, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = { add: "add_tag", set: "set_tag", delete: "delete_tag" };
        const op = opMap[action];
        return okExec(await backend.mutate(file, [{ op, args }], { label: `${op}(${args.name})` }));
      }),
  );

  // -------------------------------------------------------------------------
  // 5. Drawing & Pixel Art
  // -------------------------------------------------------------------------

  server.registerTool(
    "draw_pattern",
    {
      description:
        "Draw pixel art from ASCII rows + a single-character color legend. Characters matching skipChar (default '.') and spaces leave existing pixels unchanged.",
      inputSchema: {
        file: z.string(),
        rows: z.array(z.string()).min(1).describe("Array of equal-width ASCII strings representing pixel rows."),
        legend: z.record(z.string(), ColorSpec).describe("Map of single character -> hex color, 'transparent', or palette index."),
        x: z.number().int().optional().describe("Top-left X offset (default 0)."),
        y: z.number().int().optional().describe("Top-left Y offset (default 0)."),
        skipChar: z.string().length(1).optional().describe("Character to skip (default '.')."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, preview, ...args }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "draw_pattern", args }], {
            label: "draw_pattern",
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  server.registerTool(
    "draw_pixels",
    {
      description: "Plot individual pixels at exact (x, y) coordinates.",
      inputSchema: {
        file: z.string(),
        pixels: z
          .array(
            z.object({
              x: z.number().int(),
              y: z.number().int(),
              color: ColorSpec.optional(),
            }),
          )
          .min(1)
          .describe("Array of pixel objects { x, y, color? }."),
        color: ColorSpec.optional().describe("Default color when a pixel omits its own color."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, preview, ...args }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "draw_pixels", args }], {
            label: `draw_pixels(${args.pixels.length})`,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  server.registerTool(
    "draw_shapes",
    {
      description:
        "Draw pixel-perfect line/polyline, rectangle, ellipse, filled polygon, or shaded isometric 3D box.",
      inputSchema: {
        file: z.string(),
        shape: z.enum(["line", "rect", "ellipse", "polygon", "iso_box"]),
        color: ColorSpec.optional().describe("Primary color (required for line/rect/ellipse/polygon; fallback for iso_box)."),
        x: z.number().int().optional().describe("For rect/ellipse (top-left) or iso_box (top-center apex)."),
        y: z.number().int().optional().describe("For rect/ellipse (top-left) or iso_box (top-center apex)."),
        width: z.number().int().min(1).optional().describe("For rect/ellipse/iso_box."),
        height: z.number().int().min(1).optional().describe("For rect/ellipse/iso_box (vertical wall height for iso_box)."),
        topHeight: z.number().int().min(1).optional().describe("For iso_box: diamond half-height (default width/4)."),
        topColor: ColorSpec.optional().describe("For iso_box: top face color."),
        leftColor: ColorSpec.optional().describe("For iso_box: left face color."),
        rightColor: ColorSpec.optional().describe("For iso_box: right face color."),
        outlineColor: ColorSpec.optional().describe("Optional outline color for polygon / iso_box."),
        filled: z.boolean().optional().describe("Fill interior (default false for rect/ellipse, true for polygon)."),
        x1: z.number().int().optional().describe("For 2-point line."),
        y1: z.number().int().optional().describe("For 2-point line."),
        x2: z.number().int().optional().describe("For 2-point line."),
        y2: z.number().int().optional().describe("For 2-point line."),
        points: z
          .array(z.object({ x: z.number().int(), y: z.number().int() }))
          .min(2)
          .optional()
          .describe("For line polyline or polygon (>=3 vertices): array of { x, y } vertices."),
        closed: z.boolean().optional().describe("Connect last point back to first point (for line shape)."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, shape, preview, ...args }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          line: "draw_line",
          rect: "draw_rect",
          ellipse: "draw_ellipse",
          polygon: "draw_polygon",
          iso_box: "draw_iso_box",
        };
        const op = opMap[shape];
        return okExec(
          await backend.mutate(file, [{ op, args }], {
            label: op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  server.registerTool(
    "fill_area",
    {
      description: "Flood-fill an area (contiguous bucket fill or global color fill) with optional color tolerance.",
      inputSchema: {
        file: z.string(),
        x: z.number().int(),
        y: z.number().int(),
        color: ColorSpec,
        tolerance: z.number().int().min(0).max(255).optional(),
        contiguous: z.boolean().optional().describe("Default true."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, preview, ...args }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "fill_area", args }], {
            label: "fill_area",
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  server.registerTool(
    "replace_color",
    {
      description: "Swap one color for another across a single layer or all layers ('*') and chosen frames.",
      inputSchema: {
        file: z.string(),
        from: ColorSpec,
        to: ColorSpec,
        tolerance: z.number().int().min(0).max(255).optional(),
        layer: z.string().optional().describe("Layer name/path, or '*' / omitted for all editable layers."),
        frame: FrameSpec.optional().describe("Frame(s) (default 'all')."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, preview, ...args }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "replace_color", args }], {
            label: `replace_color(${args.from}->${args.to})`,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  server.registerTool(
    "add_outline",
    {
      description: "Add a crisp 1px pixel-art outline (outside or inside, 4-way or 8-way diagonal) around non-transparent pixels.",
      inputSchema: {
        file: z.string(),
        color: ColorSpec.optional().describe("Outline color (default '#000000')."),
        mode: z.enum(["outside", "inside"]).optional().describe("Default 'outside'."),
        diagonal: z.boolean().optional().describe("Include diagonal corners (8-way, default false)."),
        layer: z.string().optional(),
        frame: FrameSpec.optional(),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, preview, ...args }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "add_outline", args }], {
            label: "add_outline",
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  // -------------------------------------------------------------------------
  // 6. Palette
  // -------------------------------------------------------------------------

  server.registerTool(
    "manage_palette",
    {
      description:
        "Inspect/edit palette, load retro presets, generate hue-shifted shading ramps (generate_ramp), extract unique colors from pixels (extract), or quantize RGB pixels to a palette with optional ordered dithering (quantize).",
      inputSchema: {
        file: z.string(),
        action: z.enum(["get", "set", "add", "load_preset", "generate_ramp", "extract", "quantize"]),
        colors: z.array(z.string()).min(1).optional().describe("Hex colors (for set/add/quantize)."),
        keepTransparentSlot: z.boolean().optional().describe("Preserve slot 0 transparent in indexed mode (for set/extract, default true)."),
        name: z
          .enum(["pico-8", "gameboy", "sweetie-16", "db16", "db32", "endesga-32", "grayscale-8"])
          .optional()
          .describe("Preset name (for load_preset or quantize)."),
        remap: z.boolean().optional().describe("Snap existing RGB pixels to nearest preset colors (for load_preset)."),
        baseColor: z.string().optional().describe("For generate_ramp: midtone base hex color."),
        from: z.string().optional().describe("For generate_ramp: optional start hex color (pair with 'to')."),
        to: z.string().optional().describe("For generate_ramp: optional end hex color (pair with 'from')."),
        steps: z.number().int().min(2).max(32).optional().describe("For generate_ramp: number of colors (default 5)."),
        shadowShift: z.number().min(-180).max(180).optional().describe("For generate_ramp: hue shift toward shadows in degrees (default -25)."),
        highlightShift: z.number().min(-180).max(180).optional().describe("For generate_ramp: hue shift toward highlights in degrees (default +20)."),
        shadowLightness: z.number().min(0.02).max(0.95).optional().describe("For generate_ramp: darkest lightness 0..1."),
        highlightLightness: z.number().min(0.05).max(0.98).optional().describe("For generate_ramp: brightest lightness 0..1."),
        saturationBoost: z.number().min(-0.5).max(0.5).optional().describe("For generate_ramp: saturation shift in shadows (default 0.12)."),
        append: z.boolean().optional().describe("For generate_ramp: append generated ramp to sprite palette (default false)."),
        maxColors: z.number().int().min(1).max(256).optional().describe("For extract: max colors to return (default 64)."),
        apply: z.boolean().optional().describe("For extract: replace sprite palette with extracted colors (default false)."),
        dither: z.enum(["none", "checker", "bayer2x2", "bayer4x4", "bayer8x8"]).optional().describe("For quantize: ordered dithering (default 'none')."),
        strength: z.number().min(0).max(1).optional().describe("For quantize: dither strength 0..1 (default 0.35)."),
        layer: z.string().optional().describe("Optional layer filter (for extract/quantize)."),
        frame: FrameSpec.optional().describe("Optional frame filter (for extract/quantize, default 'all')."),
        source: SourceEnum.optional().describe("For read-only calls (get, generate_ramp without append, extract without apply)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, action, source, preview, ...args }) =>
      wrap(async () => {
        if (action === "get") {
          return okExec(await backend.read(file, [{ op: "get_palette", args: {} }], source as ReadSource | undefined));
        }
        if (action === "generate_ramp" && !args.append) {
          return okExec(await backend.read(file, [{ op: "generate_color_ramp", args }], source as ReadSource | undefined));
        }
        if (action === "extract" && !args.apply) {
          return okExec(await backend.read(file, [{ op: "extract_palette", args }], source as ReadSource | undefined));
        }
        const opMap: Record<string, string> = {
          set: "set_palette",
          add: "add_palette_colors",
          load_preset: "load_palette_preset",
          generate_ramp: "generate_color_ramp",
          extract: "extract_palette",
          quantize: "quantize_palette",
        };
        const op = opMap[action];
        const opArgs = action === "quantize" && args.name ? { ...args, preset: args.name } : args;
        return okExec(
          await backend.mutate(file, [{ op, args: opArgs }], {
            label: action === "load_preset" ? `palette(${args.name})` : op,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 7. Export
  // -------------------------------------------------------------------------

  server.registerTool(
    "export_asset",
    {
      description:
        "Export a sprite to PNG frame(s), animated GIF, Sprite Sheet (PNG + optional JSON data), separate per-layer PNGs (format='layers'), or a complete engine-ready batch pack of master sheet + JSON + all per-tag PNG strips & scaled GIFs in one call (format='pack').",
      inputSchema: {
        file: z.string().describe("Source .aseprite path or '@active' in Live mode."),
        format: z.enum(["png", "gif", "spritesheet", "layers", "pack"]),
        output: z.string().describe("Destination file path (.png/.gif) or directory path (for format='layers' or 'pack')."),
        scale: z.number().int().min(1).max(32).optional().describe("Integer nearest-neighbor scale factor (default 1)."),
        frame: FrameSpec.optional().describe("For png/layers: frame number, 'all', '1-4', or list."),
        layer: z.string().optional().describe("For png: export only this layer/group."),
        prefix: z.string().optional().describe("For layers/pack: optional filename prefix."),
        includeHidden: z.boolean().optional().describe("For layers: also export hidden layers (default false)."),
        tag: z.string().optional().describe("For gif/spritesheet: export only this animation tag."),
        tags: z.array(z.string()).min(1).optional().describe("For pack: optional subset of tag names to export (defaults to all tags)."),
        type: z.enum(["horizontal", "vertical", "rows", "columns", "packed"]).optional().describe("For spritesheet/pack master layout (default horizontal for spritesheet, rows for pack)."),
        sheetType: z.enum(["horizontal", "vertical", "rows", "columns", "packed"]).optional().describe("For pack: alias for master sheet layout (default rows)."),
        data: z.string().optional().describe("For spritesheet: optional JSON metadata output path."),
        dataFormat: z.enum(["hash", "array"]).optional().describe("For spritesheet/pack JSON format (default hash for spritesheet, array for pack)."),
        columns: z.number().int().min(1).optional().describe("For spritesheet/pack."),
        rows: z.number().int().min(1).optional().describe("For spritesheet/pack."),
        padding: z.number().int().min(0).optional().describe("For spritesheet/pack shape padding."),
        borderPadding: z.number().int().min(0).optional().describe("For spritesheet/pack border padding."),
        trim: z.boolean().optional().describe("For spritesheet/pack: trim transparent borders."),
        splitLayers: z.boolean().optional().describe("For spritesheet: split layers into separate cells."),
        includeMaster: z.boolean().optional().describe("For pack: export master spritesheet + JSON (default true)."),
        includeStrips: z.boolean().optional().describe("For pack: export per-tag 1x horizontal PNG strips (default true)."),
        includeGifs: z.boolean().optional().describe("For pack: export per-tag scaled animated GIFs (default true)."),
        masterScale: z.number().int().min(1).max(16).optional().describe("For pack: scale factor for master spritesheet (default 1)."),
        stripScale: z.number().int().min(1).max(16).optional().describe("For pack: scale factor for per-tag PNG strips (default 1)."),
        gifScale: z.number().int().min(1).max(16).optional().describe("For pack: scale factor for per-tag animated GIFs (default 3)."),
        timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Optional execution timeout override in ms (defaults to 120000 for format='pack')."),
        source: SourceEnum.optional().describe("'auto' (default), 'live', 'staged', or 'disk'."),
      },
    },
    async ({ file, format, source, timeoutMs, ...rawArgs }) =>
      wrap(async () => {
        const opMap: Record<string, string> = {
          png: "export_png",
          gif: "export_gif",
          spritesheet: "export_spritesheet",
          layers: "export_layers",
          pack: "export_pack",
        };
        const op = opMap[format];
        const args = await sanitizeExportArgs(op, rawArgs);
        const effectiveTimeout = timeoutMs ?? (format === "pack" ? 120_000 : undefined);
        return okExec(
          await backend.read(file, [{ op, args }], source as ReadSource | undefined, { timeoutMs: effectiveTimeout }),
        );
      }),
  );

  // -------------------------------------------------------------------------
  // 8. Lua Escape Hatch
  // -------------------------------------------------------------------------

  server.registerTool(
    "run_lua",
    {
      description:
        "Execute custom Aseprite Lua code against a sprite inside a staged snapshot or live app.transaction (safe & undoable). Globals `sprite`, `ops` (including ops.fillPoly, ops.drawCapsule, ops.silhouetteMask, ops.outlineMask), and `args` are available; return any JSON-serializable value.",
      inputSchema: {
        file: z.string(),
        code: z.string().describe("Lua code to run against `sprite`."),
        params: z.record(z.string(), z.unknown()).optional().describe("Optional table exposed as `args` in Lua."),
        label: z.string().optional().describe("Journal label for this script."),
        timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Optional execution timeout override in ms (default 30000 in Live mode; increase for heavy procedural animation batches)."),
        preview: PreviewOptSchema,
      },
    },
    async ({ file, code, params, label, timeoutMs, preview }) =>
      wrap(async () =>
        okExec(
          await backend.mutate(file, [{ op: "run_lua", args: { code, params } }], {
            label: label || "run_lua",
            timeoutMs,
            preview: preview as boolean | PreviewOptions | undefined,
          }),
        ),
      ),
  );

  registerProTools(server, backend, {
    FrameSpec,
    ColorSpec,
    SourceEnum,
    PreviewOptSchema,
    okExec,
    wrap,
  });
}
