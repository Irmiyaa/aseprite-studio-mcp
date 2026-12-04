# Contributing to Aseprite Studio MCP

**English** | [Bahasa Indonesia](#berkontribusi-ke-aseprite-studio-mcp)

Thank you for considering contributing to Aseprite Studio MCP. This guide explains how to report issues, set up your local environment, follow the project's dual-mode architecture, and submit pull requests.

## Code of Conduct

Keep discussions, issue reports, and code reviews respectful and constructive. Issues and pull requests are welcome in either English or Bahasa Indonesia.

## How Can I Contribute?

### Reporting Bugs

Before opening a new issue, check whether someone else already reported the same bug. When filing a report, include:

- Your operating system, Node.js version, and Aseprite version.
- Whether the problem happened in Staged CLI mode, Live WebSocket Bridge mode, or auto fallback.
- Clear step-by-step reproduction instructions, including the tool name and JSON arguments you passed.
- Any error messages, `aseprite_status` output, or preview PNG screenshots if the bug affects rendering or pixel output.

### Suggesting Enhancements

Search existing issues first to see if a similar feature is already planned. When proposing a new feature or MCP tool, describe the pixel-art or animation workflow it solves, the inputs and outputs you expect, and how it should behave in both Staged CLI mode and Live Bridge mode.

### Pull Requests

1. Fork the repository on GitHub and clone your fork locally.
2. Create a new branch from `main` for your feature or fix (for example, `git checkout -b feature/ordered-dithering`).
3. Make your changes following the architecture rules below.
4. Rebuild (`npm run build`) and run both end-to-end test suites (`npm run test:e2e` and `npm run test:live`).
5. Commit your changes with clear commit messages and do not include build outputs, temporary test files, or personal local paths.
6. Push the branch to your fork and open a pull request describing what changed and how you tested it.

## Development Process

### Setting Up the Development Environment

You will need Node.js 20 or newer, Git, and Aseprite 1.3 or newer with Lua `WebSocket` and `json` support.

```bash
git clone https://github.com/Irmiyaa/aseprite-studio-mcp.git
cd aseprite-studio-mcp
npm install
npm run build
```

On Windows PowerShell where `npm.ps1` is restricted by execution policy, run `npm.cmd install` and `npm.cmd run build` (or run TypeScript directly with `node node_modules/typescript/bin/tsc`).

If you are working on the Live Bridge extension, sync `lua/ops.lua` into the extension bundle and install or pack it with:

```bash
# Package .aseprite-extension archive into dist/
npm run pack:extension

# Or sync, package, and install directly into your Aseprite extensions directory
npm run install:extension
```

### Project Structure

```text
aseprite-studio-mcp/
├── src/
│   ├── index.ts                          # Stdio MCP server entrypoint
│   ├── config.ts                         # Aseprite binary detection, env config, path guard
│   ├── backend.ts                        # AsepriteBackend contract and StagedBackend
│   ├── staging.ts                        # Staged sessions, undo/redo journal, conflict checks, backups
│   ├── runner.ts                         # Serialized headless Aseprite CLI runner
│   ├── live-bridge.ts                    # Local WebSocket RPC server, token auth, FIFO queue
│   ├── live-backend.ts                   # LiveBackend (GUI execution, @active targets, pre-save backups)
│   ├── hybrid-backend.ts                 # Auto/live/staged router and dirty-session guard
│   └── tools.ts                          # 25 MCP tool registrations and Zod schemas
├── lua/
│   ├── ops.lua                           # Shared sprite operation engine for both modes
│   └── batch.lua                         # Headless --batch runner for Staged mode
├── extension/
│   └── aseprite-studio-bridge/
│       ├── package.json                  # Aseprite extension manifest
│       └── extension.lua                 # Live WebSocket client, UI panel, app.transaction wrapper
├── scripts/
│   ├── install-extension.mjs             # Copies ops.lua, packs .aseprite-extension, installs to Aseprite
│   ├── test-e2e.mjs                      # Stage 1 E2E suite (Staged CLI)
│   └── test-live.mjs                     # Stage 2 E2E suite (extension.lua + WebSocket + HybridBackend)
├── examples/knight/                      # Reference 32x32 animated knight built via the MCP server
├── README.md                             # Main documentation (English)
├── README.id.md                          # Indonesian documentation
├── CONTRIBUTING.md                       # Contribution guide
├── LICENSE                               # MIT License
├── mcp-config.example.json               # Sample MCP client configuration
├── package.json                          # Dependencies and npm scripts
└── tsconfig.json                         # TypeScript configuration
```

### Code Style and Architecture Rules

Use strict TypeScript types across `src/`, keep helper functions focused, and add concise docstrings on exported classes and functions. Register tools with `server.registerTool(...)` from `@modelcontextprotocol/sdk` rather than the deprecated `server.tool(...)` helper, and validate parameters using flat Zod schemas.

Keep all sprite manipulation logic in `lua/ops.lua`. Both headless Staged CLI runs (`lua/batch.lua`) and Live GUI transactions (`extension/aseprite-studio-bridge/extension.lua`) execute the same handlers from `lua/ops.lua`, so do not duplicate pixel or layer operations inside `batch.lua`, `extension.lua`, or TypeScript.

Respect Aseprite Lua constraints when editing Lua code:
- Pass decoded JSON payloads through `M.unwrapJson(...)`, because Aseprite's C++ `json.decode` returns `JsonObj` userdata instead of plain Lua tables and has an `ipairs` issue on arrays.
- Coerce optional array fields on the TypeScript side with `Array.isArray(x) ? x : []`, because Aseprite's `json.encode({})` serializes an empty Lua table as `{}`.
- Keep `if not app.isUIAvailable then return end` at the top of `init(plugin)` in `extension.lua` so headless `--batch` jobs never open WebSockets or UI dialogs.
- Wrap `WebSocket` `onreceive` handlers in `pcall`, because uncaught Lua errors inside `onreceive` cause Aseprite to stop the socket.

### Debugging

1. Call the `aseprite_status` tool (or `aseprite_live` with `action: "status"` and `action: "ping"`) to inspect the active mode, Aseprite executable path, staged sessions, and WebSocket connection state.
2. Point `ASEPRITE_PATH` to a specific Aseprite binary if automatic detection picks the wrong installation.
3. Use `ASEPRITE_MCP_MODE=staged` when isolating CLI issues, or open File, Scripts, Aseprite Studio MCP: Live Bridge Panel in Aseprite to watch Live Bridge activity and last error messages.
4. You can also attach the MCP Inspector directly after building:
   ```bash
   npx @modelcontextprotocol/inspector node dist/index.js
   ```

### Adding New Tools

Adding a tool takes two pieces: an operation handler in `lua/ops.lua` and its MCP tool wrapper in `src/tools.ts`.

1. Register the Lua operation in `lua/ops.lua` using `def(name, mutating, fn)`. Set `mutating` to `true` if the operation modifies the sprite so Staged mode records a snapshot and Live mode wraps the batch in `app.transaction(label, fn)`. Return a plain JSON-serializable table rather than Aseprite userdata objects.

```lua
-- In lua/ops.lua
def("tint_layer", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer or 1)
  if layer.isGroup then fail("cannot tint a group layer directly") end
  local frame = M.frameNumber(sprite, args.frame)
  local img = M.workImage(sprite, layer, frame)
  -- Modify pixels on img, then persist back to the cel:
  M.commitImage(sprite, layer, frame, img)
  return { layer = layerPath(layer), frame = frame }
end)
```

2. Register the MCP tool in `src/tools.ts` and route reads through `backend.read(...)` or edits through `backend.mutate(...)` so both Staged and Live modes work through `HybridBackend`.

```typescript
// In src/tools.ts inside registerTools(server, backend)
server.registerTool(
  "tint_layer",
  {
    description: "Apply a color tint to a layer in a specific frame.",
    inputSchema: {
      file: z.string().describe("Target .aseprite path or '@active' in Live mode."),
      layer: z.string().optional().describe("Layer name or path."),
      frame: z.number().int().min(1).optional().describe("1-based frame number."),
      preview: PreviewOptSchema,
    },
  },
  async ({ file, layer, frame, preview }) =>
    wrap(async () =>
      okExec(
        await backend.mutate(file, [{ op: "tint_layer", args: { layer, frame } }], {
          label: "tint_layer",
          preview: preview as boolean | PreviewOptions | undefined,
        }),
      ),
    ),
);
```

3. Run `npm run build`, add test cases in `scripts/test-e2e.mjs` (and `scripts/test-live.mjs` if relevant to Live mode), sync the extension with `npm run pack:extension` or `npm run install:extension` if `lua/ops.lua` changed, and update the tool list in `README.md` and `README.id.md`.

### Cross-Platform Compatibility

- Use Node.js `path.join` and `path.resolve` for filesystem paths, and only convert backslashes with `toLuaPath(...)` right before sending paths to Lua scripts.
- Respect `resolveUserPath(...)` so `ASEPRITE_MCP_ALLOWED_DIRS` workspace restrictions are enforced consistently.
- Never hardcode personal user directories or machine-specific paths in source code, scripts, or examples. Remember that `ASEPRITE_PATH` differs across Windows, macOS, and Linux.

## Testing

Run both end-to-end test suites before opening a pull request. Both suites invoke your local `aseprite` executable (`ASEPRITE_PATH` can override the path).

```bash
npm run build
npm run test:e2e
npm run test:live
```

The `test:e2e` suite verifies all Staged CLI workflows (creation, batching, previews, undo/redo, disk conflict blocking, backups/rollback, exports, and path guards). The `test:live` suite verifies `extension.lua` directly inside Aseprite (headless guard, `app.transaction`, native `app.undo`/`app.redo`, reload, close) and the full `LiveBridgeServer` + `HybridBackend` protocol.

## Documentation

Keep `README.md`, `README.id.md`, `mcp-config.example.json`, and `CONTRIBUTING.md` updated whenever you add tools, change environment variables, or adjust extension installation steps. Update screenshots or example files in `examples/` if you change preview rendering or sprite generation examples.

## Questions?

If something in the codebase or architecture is unclear before you start working on a larger change, open a GitHub issue to discuss the approach first.

# Berkontribusi ke Aseprite Studio MCP

[English](#contributing-to-aseprite-studio-mcp) | **Bahasa Indonesia**

Panduan ini berisi aturan dan alur kerja untuk berkontribusi di Aseprite Studio MCP, mulai dari lapor bug, menyiapkan lingkungan pengembangan lokal, sampai mengirim pull request.

## Kode Etik

Jaga diskusi di issue maupun review pull request tetap sopan dan fokus ke solusi teknis. Kamu bebas menulis issue atau pull request dalam bahasa Indonesia maupun bahasa Inggris.

## Cara Berkontribusi

### Melaporkan Bug

Cek dulu tab Issues agar tidak melaporkan bug yang sama dua kali. Saat membuat laporan bug, sertakan detail berikut:

- Sistem operasi, versi Node.js, dan versi Aseprite yang kamu pakai.
- Mode yang berjalan saat error terjadi (Staged CLI, Live WebSocket Bridge, atau `auto`).
- Langkah untuk mengulang error secara berurutan, termasuk nama tool dan argumen JSON yang dikirim.
- Pesan error, hasil `aseprite_status`, atau gambar preview PNG kalau masalahnya menyangkut hasil gambar atau export.

### Mengusulkan Fitur Baru

Periksa daftar issue yang sudah ada sebelum membuka usulan baru. Jelaskan alur kerja pixel art atau animasi yang ingin dibantu, parameter input dan output yang diharapkan, serta bagaimana fitur tersebut bekerja di mode Staged CLI maupun Live Bridge.

### Mengirim Pull Request

1. Fork repository ini ke akun GitHub kamu, lalu clone ke komputer lokal.
2. Buat branch baru dari `main` dengan nama yang jelas, misalnya `git checkout -b feature/ordered-dithering`.
3. Kerjakan perubahan sesuai aturan arsitektur proyek.
4. Build ulang (`npm run build`) dan pastikan kedua pengujian end-to-end (`npm run test:e2e` dan `npm run test:live`) lulus.
5. Commit perubahan dengan pesan yang jelas. Pastikan file hasil build (`dist/`), file sementara, dan path pribadi tidak ikut ter-commit.
6. Push branch ke fork kamu, lalu buka Pull Request sambil menjelaskan apa yang diubah dan hasil pengujiannya.

## Alur Pengembangan

### Menyiapkan Lingkungan Lokal

Siapkan Node.js versi 20 ke atas, Git, dan Aseprite versi 1.3 atau lebih baru yang mendukung scripting Lua `WebSocket` dan `json`.

```bash
git clone https://github.com/Irmiyaa/aseprite-studio-mcp.git
cd aseprite-studio-mcp
npm install
npm run build
```

Di Windows PowerShell yang membatasi `npm.ps1`, pakai `npm.cmd install` dan `npm.cmd run build` (atau kompilasi langsung memakai `node node_modules/typescript/bin/tsc`).

Jika kamu menyunting ekstensi Live Bridge atau `lua/ops.lua`, sinkronkan salinan `ops.lua` ke folder ekstensi lalu paketkan atau pasang ulang:

```bash
# Membuat arsip .aseprite-extension di dist/
npm run pack:extension

# Atau sinkronkan, paketkan, dan langsung pasang ke folder extensions Aseprite
npm run install:extension
```

### Struktur Proyek

```text
aseprite-studio-mcp/
├── src/
│   ├── index.ts                          # Entrypoint server MCP stdio
│   ├── config.ts                         # Deteksi binary Aseprite, env config, penjaga path
│   ├── backend.ts                        # Kontrak AsepriteBackend dan StagedBackend
│   ├── staging.ts                        # Sesi staged, jurnal undo/redo, cek konflik, backup
│   ├── runner.ts                         # Eksekutor headless Aseprite CLI berantrean
│   ├── live-bridge.ts                    # Server WebSocket RPC lokal, auth token, antrean FIFO
│   ├── live-backend.ts                   # LiveBackend (eksekusi GUI, target @active, backup pra-simpan)
│   ├── hybrid-backend.ts                 # Router auto/live/staged dan pencegah konflik sesi staged
│   └── tools.ts                          # Registrasi 25 MCP tools dan skema validasi Zod
├── lua/
│   ├── ops.lua                           # Engine operasi sprite bersama untuk kedua mode
│   └── batch.lua                         # Runner --batch headless untuk mode Staged
├── extension/
│   └── aseprite-studio-bridge/
│       ├── package.json                  # Manifest ekstensi Aseprite
│       └── extension.lua                 # Klien WebSocket live, panel UI, pembungkus app.transaction
├── scripts/
│   ├── install-extension.mjs             # Menyalin ops.lua, mengemas .aseprite-extension, dan memasangnya
│   ├── test-e2e.mjs                      # Pengujian E2E Stage 1 (Staged CLI)
│   └── test-live.mjs                     # Pengujian E2E Stage 2 (extension.lua + WebSocket + HybridBackend)
├── examples/knight/                      # Contoh knight animasi 32x32 yang dibuat lewat server MCP
├── README.md                             # Dokumentasi utama (Inggris)
├── README.id.md                          # Dokumentasi bahasa Indonesia
├── CONTRIBUTING.md                       # Panduan kontribusi
├── LICENSE                               # Lisensi MIT
├── mcp-config.example.json               # Contoh konfigurasi MCP client
├── package.json                          # Dependensi dan script npm
└── tsconfig.json                         # Konfigurasi TypeScript
```

### Gaya Kode dan Aturan Arsitektur

Pakai TypeScript dengan tipe yang ketat di folder `src/`, pecah fungsi pembantu supaya tetap ringkas, dan beri docstring singkat pada class atau fungsi yang diekspor. Daftarkan tool baru dengan `server.registerTool(...)` dari `@modelcontextprotocol/sdk` (bukan `server.tool(...)` yang sudah usang) dan validasi input memakai skema Zod datar.

Simpan semua logika pengolahan sprite di `lua/ops.lua`. Baik runner headless (`lua/batch.lua`) maupun ekstensi live GUI (`extension/aseprite-studio-bridge/extension.lua`) memanggil handler yang sama dari `lua/ops.lua`, jadi jangan menggandakan logika gambar atau layer di `batch.lua`, `extension.lua`, atau kode TypeScript.

Perhatikan juga beberapa batasan Lua di Aseprite saat mengubah script Lua:
- Lewatkan hasil `json.decode(...)` ke `M.unwrapJson(...)` karena `json.decode` C++ milik Aseprite mengembalikan `JsonObj` userdata, bukan Lua table biasa, dan `ipairs`-nya bermasalah pada array.
- Pastikan field array di TypeScript dinormalisasi dengan `Array.isArray(x) ? x : []`, sebab `json.encode({})` di Aseprite mengubah table kosong menjadi objek JSON `{}`.
- Pertahankan baris `if not app.isUIAvailable then return end` di bagian awal `init(plugin)` pada `extension.lua` supaya pemanggilan `--batch` tidak pernah membuka koneksi WebSocket atau jendela dialog.
- Selalu bungkus isi callback `onreceive` milik `WebSocket` dengan `pcall`, karena error Lua yang tidak tertangkap di sana membuat Aseprite langsung memutus socket lewat `ws->stop()`.

### Debugging

1. Panggil tool `aseprite_status` (atau `aseprite_live` dengan `action: "status"` dan `action: "ping"`) untuk mengecek mode aktif, lokasi executable Aseprite, daftar sesi staged, dan status koneksi WebSocket.
2. Atur variabel environment `ASEPRITE_PATH` jika deteksi otomatis memilih lokasi Aseprite yang keliru.
3. Pakai `ASEPRITE_MCP_MODE=staged` bila ingin menguji mode CLI saja, atau buka menu File, Scripts, Aseprite Studio MCP: Live Bridge Panel di Aseprite untuk memantau status koneksi dan error terakhir pada mode Live.
4. Setelah menjalankan build, server juga bisa diperiksa secara interaktif dengan MCP Inspector:
   ```bash
   npx @modelcontextprotocol/inspector node dist/index.js
   ```

### Menambah MCP Tool Baru

Menambah tool baru terdiri dari dua bagian: menulis handler operasi di `lua/ops.lua` dan mendaftarkan tool MCP-nya di `src/tools.ts`.

1. Daftarkan operasi Lua di `lua/ops.lua` memakai `def(name, mutating, fn)`. Isi `mutating` dengan `true` kalau operasi mengubah sprite agar mode Staged merekam snapshot jurnal dan mode Live membungkus batch di dalam `app.transaction(label, fn)`. Kembalikan Lua table biasa yang aman di-encode ke JSON, bukan objek userdata Aseprite.

```lua
-- Di lua/ops.lua
def("tint_layer", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer or 1)
  if layer.isGroup then fail("cannot tint a group layer directly") end
  local frame = M.frameNumber(sprite, args.frame)
  local img = M.workImage(sprite, layer, frame)
  -- Ubah piksel pada img, lalu simpan kembali ke cel:
  M.commitImage(sprite, layer, frame, img)
  return { layer = layerPath(layer), frame = frame }
end)
```

2. Daftarkan tool di `src/tools.ts`, lalu arahkan pembacaan data ke `backend.read(...)` atau perubahan sprite ke `backend.mutate(...)` supaya langsung jalan di mode Staged maupun Live melalui `HybridBackend`.

```typescript
// Di src/tools.ts di dalam registerTools(server, backend)
server.registerTool(
  "tint_layer",
  {
    description: "Apply a color tint to a layer in a specific frame.",
    inputSchema: {
      file: z.string().describe("Target .aseprite path or '@active' in Live mode."),
      layer: z.string().optional().describe("Layer name or path."),
      frame: z.number().int().min(1).optional().describe("1-based frame number."),
      preview: PreviewOptSchema,
    },
  },
  async ({ file, layer, frame, preview }) =>
    wrap(async () =>
      okExec(
        await backend.mutate(file, [{ op: "tint_layer", args: { layer, frame } }], {
          label: "tint_layer",
          preview: preview as boolean | PreviewOptions | undefined,
        }),
      ),
    ),
);
```

3. Jalankan `npm run build`, tambahkan skenario uji di `scripts/test-e2e.mjs` (serta `scripts/test-live.mjs` kalau menyentuh mode Live), jalankan `npm run pack:extension` atau `npm run install:extension` jika mengubah `lua/ops.lua`, lalu perbarui daftar tool di `README.md` dan `README.id.md`.

### Kompatibilitas Lintas OS

- Gunakan `path.join` dan `path.resolve` dari Node.js untuk mengolah path file, lalu ubah backslash hanya saat mengirim argumen ke Lua melalui `toLuaPath(...)`.
- Gunakan `resolveUserPath(...)` agar pembatasan folder melalui `ASEPRITE_MCP_ALLOWED_DIRS` berlaku konsisten di semua tool.
- Jangan menanamkan nama pengguna lokal atau path khusus komputer sendiri ke dalam kode sumber, script uji, maupun file contoh. Lokasi bawaan `ASEPRITE_PATH` berbeda di Windows, macOS, dan Linux.

## Pengujian

Jalankan kedua pengujian end-to-end sebelum membuka pull request. Kedua pengujian memanggil executable `aseprite` di mesin lokal (ubah dengan `ASEPRITE_PATH` jika perlu).

```bash
npm run build
npm run test:e2e
npm run test:live
```

Pengujian `test:e2e` memeriksa alur Staged CLI (pembuatan sprite, batch, preview, undo/redo, blokir konflik disk, backup/rollback, export, dan pembatasan folder). Pengujian `test:live` menguji `extension.lua` langsung di dalam Aseprite (penjagaan mode headless, `app.transaction`, native `app.undo`/`app.redo`, reload, dan close) beserta protokol WebSocket `LiveBridgeServer` dan `HybridBackend`.

## Dokumentasi

Perbarui `README.md`, `README.id.md`, `mcp-config.example.json`, dan `CONTRIBUTING.md` setiap kali menambah tool baru, mengubah variabel environment, atau mengubah langkah pemasangan ekstensi. Perbarui juga gambar contoh di `examples/` bila perubahan memengaruhi hasil render preview.

## Punya Pertanyaan?

Kalau ada bagian arsitektur atau kode yang masih membingungkan sebelum mengerjakan perubahan besar, buka saja issue baru di GitHub untuk berdiskusi lebih dulu.
