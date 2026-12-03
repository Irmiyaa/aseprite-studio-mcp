# Contributing to Aseprite Studio MCP

Thanks for your interest in contributing to **Aseprite Studio MCP**! Issues and pull requests are welcome in both **English** and **Bahasa Indonesia**.

---

## Development Setup

### Prerequisites
- **Node.js 20+** (ESM)
- **Aseprite 1.3+** (with Lua `WebSocket` & `json` support)
- **Git**

```bash
git clone https://github.com/Irmiyaa/aseprite-studio-mcp.git
cd aseprite-studio-mcp
npm install
npm run build
```

> **Windows PowerShell note:** If `npm.ps1` is blocked by execution policy, use `npm.cmd` (or run `node node_modules/typescript/bin/tsc`).

---

## Architecture Guidelines

1. **Single Lua Engine (`lua/ops.lua`):**
   - All sprite operations (layers, cels, frames, tags, drawing, palettes, previews, exports) **must** live in `lua/ops.lua`.
   - Do not duplicate operation logic in `lua/batch.lua` or `extension/aseprite-studio-bridge/extension.lua`.
   - When packaging or installing the extension, `scripts/install-extension.mjs` automatically copies `lua/ops.lua` into the bundle.

2. **Shared Backend Contract (`src/backend.ts`):**
   - All MCP tools in `src/tools.ts` communicate through `HybridBackend` (`src/hybrid-backend.ts`), so every new tool automatically works in both **Staged CLI** and **Live Bridge** modes.
   - Register tools with `server.registerTool(...)` from `@modelcontextprotocol/sdk` (do not use deprecated `server.tool(...)`) using flat **Zod** input shapes.

3. **Aseprite Lua Safety & Native Undo:**
   - Mark any sprite-modifying operation with `mutating = true` in `lua/ops.lua` so Staged mode snapshots it and Live mode wraps it in `app.transaction(label, fn)`.
   - Always pass `json.decode(...)` output through `ops.unwrapJson(...)` — Aseprite's C++ `json.decode` returns `JsonObj` userdata rather than plain Lua tables.
   - Never remove `if not app.isUIAvailable then return end` at the top of `init(plugin)` in `extension.lua`, so headless `--batch` invocations never open WebSockets or UI dialogs.
   - Always wrap WebSocket `onreceive` callbacks in `pcall`, because uncaught Lua errors cause Aseprite C++ to call `ws->stop()`.

---

## Adding a New MCP Tool

1. Add the operation handler in `lua/ops.lua` using `def("op_name", isMutating, function(sprite, args, ctx) ... end)` and return a plain JSON-serializable Lua table.
2. Register the tool in `src/tools.ts` with Zod validation, routing to `backend.read(...)` or `backend.mutate(...)`.
3. Build and run both end-to-end test suites:
   ```bash
   npm run build
   npm run test:e2e
   npm run test:live
   ```
4. If you modified `lua/ops.lua` or `extension/aseprite-studio-bridge/extension.lua`, test extension packaging/installation:
   ```bash
   npm run pack:extension
   # or install directly into your local Aseprite extensions folder:
   npm run install:extension
   ```
5. Add test coverage in `scripts/test-e2e.mjs` (and `scripts/test-live.mjs` for Live Bridge features) and update `README.md` / `README.id.md`.

---

## Pull Request Checklist

- Branch off `main` using a descriptive branch name (e.g., `feat/ordered-dithering`, `fix/live-reconnect`).
- Ensure `tsc --noEmit`, `npm run test:e2e`, and `npm run test:live` all pass cleanly.
- Do not commit local secrets, personal paths, build artifacts (`dist/`), or personal AI editor/agent notes.
- Include a concise summary of changes (and preview images if adding visual/pixel-art tooling).
