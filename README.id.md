# Aseprite Studio MCP

[English](./README.md) | **Bahasa Indonesia**

Server **[Model Context Protocol (MCP)](https://modelcontextprotocol.io)** dua mode (**Live GUI Bridge** + **Safe Staged CLI**) agar asisten AI bisa menggambar, membuat animasi, memeriksa, dan mengekspor pixel art di **Aseprite** — baik secara **langsung (real-time) di kanvas Aseprite** maupun **aman secara headless** lengkap dengan jurnal undo/redo, deteksi konflik disk, dan backup otomatis.

![Preview spritesheet Knight 32x32 yang dibuat dengan Aseprite Studio MCP](./examples/knight/preview-all-frames.png)

> *Karakter Knight 8 layer, 12 frame (`idle`, `walk`, `attack`) di atas dibuat dan diekspor sepenuhnya menggunakan `aseprite-studio-mcp` — lihat [`examples/knight/`](./examples/knight/).*

---

## Kenapa Aseprite Studio MCP?

Kebanyakan MCP server Aseprite memaksa kamu memilih antara **edit live** (wajib buka Aseprite) atau **CLI headless** (rawan menimpa file tanpa undo). **Aseprite Studio MCP menggabungkan keduanya** dalam satu server dengan satu engine Lua bersama (`lua/ops.lua`):

| Fitur | Mode Live Bridge (Aseprite Terbuka) | Mode Staged CLI (Fallback Headless) |
| :--- | :--- | :--- |
| **Cara kerja** | Ekstensi WebSocket di dalam Aseprite GUI (`~1–20 ms`) | Headless `aseprite --batch` di salinan sementara |
| **Terlihat real-time?** | Ya — setiap goresan langsung muncul di kanvas | Mengembalikan gambar preview PNG langsung di chat |
| **Undo / Redo** | Native Aseprite `Ctrl+Z` / `Ctrl+Y` (`app.transaction`) | Jurnal snapshot multi-step (`undo_redo`) |
| **Keamanan file** | Backup otomatis sebelum simpan + rollback | File asli aman sampai `commit_changes` + cek konflik disk + backup/rollback |
| **Target tab aktif?** | Ya (`@active`, `@index:1`, `@name:Sprite-0001`) | Bisa mengedit path `.aseprite` mana pun di disk |

Secara default (`ASEPRITE_MCP_MODE=auto`), server **otomatis beralih ke Mode Live** saat Aseprite tersambung, dan **otomatis turun ke Mode Staged CLI** saat Aseprite ditutup.

---

## Mulai Cepat (5 Menit)

### Prasyarat
- **Node.js 20+**
- **Aseprite 1.3+** (mendukung Lua scripting `WebSocket` & `json`)

### 1. Clone & Build
```bash
git clone https://github.com/Irmiyaa/aseprite-studio-mcp.git
cd aseprite-studio-mcp
npm install
npm run build
```

> **Catatan Windows PowerShell:** Jika `npm` diblokir oleh *execution policy*, gunakan `npm.cmd` (misalnya `npm.cmd install` dan `npm.cmd run build`).

### 2. Pasang Ekstensi Live Bridge di Aseprite *(Opsional — untuk Mode Live Real-Time)*
```bash
npm run install:extension
```
Perintah ini otomatis menyalin ekstensi ke folder extensions user Aseprite sekaligus membuat paket `.aseprite-extension` di `dist/aseprite-studio-bridge.aseprite-extension`.

Lalu di **Aseprite**:
1. Restart Aseprite.
2. Buka menu **File → Scripts → Aseprite Studio MCP: Live Bridge Panel...** (atau klik **Live Bridge Connected** untuk toggle 1-klik).
3. Saat popup izin script muncul pertama kali, klik **"Give full trust to this script"** agar otomatis tersambung setiap kali Aseprite dibuka.

*(Langkah 2 boleh dilewati jika kamu hanya butuh Mode Staged CLI tanpa membuka GUI Aseprite.)*

### 3. Daftarkan ke MCP Client Kamu
Tambahkan konfigurasi dari [`mcp-config.example.json`](./mcp-config.example.json) ke MCP client (**Antigravity**, **Claude Desktop**, **Cursor**, **Windsurf**, **VS Code**, dll.):

```json
{
  "mcpServers": {
    "aseprite-studio": {
      "command": "node",
      "args": [
        "/absolute/path/to/aseprite-studio-mcp/dist/index.js"
      ],
      "env": {
        "ASEPRITE_PATH": "/path/to/aseprite",
        "ASEPRITE_MCP_MODE": "auto",
        "ASEPRITE_MCP_WS_PORT": "49210"
      }
    }
  }
}
```

> **Tips:** Ganti `/absolute/path/to/aseprite-studio-mcp/dist/index.js` dengan path asli hasil clone kamu. `ASEPRITE_PATH` opsional jika Aseprite terinstal di lokasi standar (Program Files, Steam, `/Applications/Aseprite.app`, atau ada di `PATH`).

---

## Contoh Prompt untuk Dicoba

Setelah tersambung, kamu bisa langsung menyuruh AI dengan bahasa biasa:
- *"Cek `aseprite_status` apakah Live Bridge sudah tersambung."*
- *"Buatkan sprite slime RPG 32x32 pakai palet PICO-8, animasi lompat 4 frame, kasih outline gelap, dan tampilkan preview-nya."*
- *"Tambahkan pedang bercahaya di layer baru pada tab `@active` di Aseprite saya."*
- *"Export `knight.aseprite` jadi spritesheet PNG horizontal + JSON dan GIF terpisah untuk tiap tag."*
- *"Undo perubahan terakhir dan kembalikan ke backup sebelumnya."*

---

## Daftar 33 MCP Tools (90 Operasi Lua)

Tool sengaja dikelompokkan berdasarkan domain dengan parameter `action` agar pemakaian token AI tetap hemat dan akurat, sambil menyediakan **90 operasi Lua bersama** untuk mode Staged CLI maupun Live GUI (dilengkapi `instructions` alur kerja pixel art bawaan server MCP serta skill agent `pixel-art-animation` yang dibundel di `skills/`).

| Kategori | Tools | Kemampuan |
| :--- | :--- | :--- |
| **Live Bridge & Status** | `aseprite_live`, `aseprite_status` | Ganti mode (`auto`/`live`/`staged`), cek koneksi & latency (`ping`), lihat/buka/aktifkan/simpan/tutup tab di Aseprite GUI |
| **Keamanan, Undo & Batch** | `commit_changes`, `discard_changes`, `undo_redo`, `manage_backups`, `batch_ops` | Eksekusi multi-operasi atomik (dengan `timeoutMs` opsional), commit dengan cek konflik disk (atau simpan live dengan backup), undo/redo (jurnal snapshot atau native `Ctrl+Z`), daftar & rollback backup |
| **Sprite & Inspeksi** | `create_sprite`, `inspect_sprite`, `render_preview`, `get_pixels`, `transform_sprite` | Buat sprite baru, metadata lengkap, preview PNG inline (zoom, **`tag`**, **`region: "auto"`** atau crop manual, grid, **`onion` + `onionNext`**, single layer), peta piksel ASCII, resize/crop/expand/flip/rotate/color-mode |
| **Layer & Cel** | `manage_layer`, `manage_cel` | Tambah layer/group, rename, opacity, blend mode, visibility, lock, urutkan, duplikat, merge down, flatten, clear/move/copy cel |
| **Animasi** | `manage_frames`, `manage_tags`, `animate_cels` | Tambah/hapus frame, durasi ms, animation tags, plus **propagate cel, duplikat/balik rentang frame, offset batch, tween posisi/opacity/`tween_rotation` berporos sendi, `squash_stretch`, `wave_deform` (ekor/jubah/sayap), `smear_trail`, osilasi idle, ensure missing cels** |
| **Gambar & Teks** | `draw_pattern`, `draw_pixels`, `draw_shapes`, `draw_text`, `fill_area`, `replace_color`, `add_outline`, `edit_region` | Grid ASCII, piksel presisi, garis/kotak/elips/**poligon terisi/kotak isometrik 3D**, **font bitmap piksel 5×7 bawaan** (dengan shadow/outline & measure), flood fill, tukar warna, outline, **move/copy/erase region & erase color** |
| **Efek & Shading** | `apply_effect` | **Atur HSL, brightness/contrast, invert, ordered Bayer dithering (`checker`, `2x2`, `4x4`, `8x8`), gradien (`maskToSolid`), konvolusi 3×3, `hit_flash` impact, dan `silhouette_aura` glowing multi-layer 1-pass** |
| **Palet** | `manage_palette` | Lihat/ubah palet, preset retro (`pico-8`, `gameboy`, `sweetie-16`, `db16`, `db32`, `endesga-32`, `grayscale-8`), **`generate_ramp` hue-shifting, `extract` warna dari piksel, dan `quantize` dengan dithering opsional** |
| **Analisis Visual & QA** | `analyze_sprite` | **`compare_frames` diff, `get_bounds` per frame, `lint` (piksel nyasar, island terpisah, cel kosong), `color_stats` (histogram + deteksi warna hampir kembar), `audit_animation`** |
| **Slices & Tilemaps** | `manage_slices`, `manage_tilemap` | Slice bernama dengan **9-patch `center` & `pivot`**, plus **layer tilemap, tileset, gambar tile, penempatan grid dengan `flipX`/`flipY`/`flipD`, baca tile** |
| **Export & Import** | `export_asset`, `import_asset` | Export PNG, GIF (penuh/tag), spritesheet (PNG+JSON), PNG terpisah per layer (`format='layers'`), **paket engine lengkap 1-call (`format='pack'`: master sheet + JSON + semua strip PNG & GIF per tag)**; **import gambar eksternal atau salin layer antar `.aseprite`** |
| **Script Kustom** | `run_lua` | Jalankan script Lua Aseprite kustom secara aman dalam snapshot staged atau `app.transaction` di mode Live (tersedia helper `ops.fillPoly`, `ops.drawCapsule`, `ops.silhouetteMask`, `ops.outlineMask`, serta `timeoutMs`) |

### Target Khusus di Mode Live (parameter `file`)
Saat Live Bridge tersambung, semua tool menerima:
- Path file biasa (mis. `sprites/hero.aseprite`) — langsung mengedit tab yang sudah terbuka atau membukanya otomatis di Aseprite.
- `"@active"` — menargetkan tab yang sedang aktif di Aseprite (termasuk sprite baru yang belum pernah disimpan).
- `"@index:1"` — menargetkan tab urutan ke-1.
- `"@name:Sprite-0001"` — menargetkan tab berdasarkan nama file/judulnya.

---

## Variabel Environment

| Variabel | Default | Fungsi |
| :--- | :--- | :--- |
| `ASEPRITE_PATH` | Auto-detect | Lokasi executable Aseprite |
| `ASEPRITE_MCP_MODE` | `auto` | `auto` (Live jika tersambung, else Staged), `live`, atau `staged` |
| `ASEPRITE_MCP_WS_ENABLED` | `true` *(kecuali `staged`)* | Aktif/nonaktifkan server WebSocket Live Bridge |
| `ASEPRITE_MCP_WS_HOST` | `127.0.0.1` | Host bind server WebSocket |
| `ASEPRITE_MCP_WS_PORT` | `49210` | Port WebSocket Live Bridge (`0` untuk port acak OS) |
| `ASEPRITE_MCP_WS_TOKEN` | *(kosong)* | Token autentikasi opsional antara ekstensi & server |
| `ASEPRITE_MCP_LIVE_TIMEOUT_MS` | `30000` | Timeout per RPC Live Bridge (ms) |
| `ASEPRITE_MCP_DATA_DIR` | `~/.aseprite-studio-mcp` | Penyimpanan sesi staged, snapshot undo, dan backup |
| `ASEPRITE_MCP_WORKDIR` | `process.cwd()` | Direktori dasar untuk path relatif |
| `ASEPRITE_MCP_ALLOWED_DIRS` | *(kosong = bebas)* | Folder yang diizinkan (`;` di Windows, `:` di macOS/Linux) |
| `ASEPRITE_MCP_AUTOCOMMIT` | `false` | Otomatis simpan/commit setiap edit (tetap membuat backup) |
| `ASEPRITE_MCP_HISTORY_LIMIT` | `50` | Batas snapshot undo/redo per sesi staged |
| `ASEPRITE_MCP_BACKUP_LIMIT` | `20` | Batas backup rollback per file |
| `ASEPRITE_MCP_TIMEOUT_MS` | `120000` | Timeout eksekusi CLI headless (ms) |

---

## Troubleshooting

- **Status Live Bridge terus "Connecting...":** Pastikan MCP client sudah menjalankan `aseprite-studio-mcp` dan port sama (`49210`). Cek `aseprite_status` untuk memastikan `live.listening: true`.
- **Popup izin script di Aseprite:** Klik **"Give full trust to this script"** sekali agar Aseprite mengizinkan WebSocket dan penulisan file PNG preview sementara tanpa memblokir perintah berikutnya.
- **Error konflik saat pindah dari Staged ke Live:** Jalankan `commit_changes` atau `discard_changes` terlebih dahulu pada file tersebut agar perubahan staged dan kanvas live tidak saling bentrok.

---

## Menjalankan Pengujian

```bash
# Pengujian E2E Stage 1 (Mode Staged CLI, 14 skenario pada 33 tools + audit schema)
npm run test:e2e

# Pengujian E2E Stage 2 (Ekstensi Lua Aseprite asli + WebSocket Live Bridge + HybridBackend)
npm run test:live

# Pengujian E2E Stage 3 (Efek, dithering, ramp, teks, tweening, analisis, slices, tilemaps, import)
npm run test:stage3

# Pengujian E2E Stage 4 (Gerak organik, hit_flash, silhouette_aura, preview tag/auto, batch export pack)
npm run test:stage4

# Pasang skill animasi pixel-art bawaan ke global (~/.gemini/config/skills/)
npm run install:skill

# Jalankan semua 4 suite pengujian
npm run test:all
```

---

## Kontribusi & Lisensi

Kontribusi sangat diterima! Silakan baca [CONTRIBUTING.md](./CONTRIBUTING.md) sebelum membuat pull request.

Berlisensi [MIT License](./LICENSE) © 2026 Fadhil Muzaffar.
