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

## Daftar 25 MCP Tools

| Kategori | Tools | Kemampuan |
| :--- | :--- | :--- |
| **Live Bridge & Status** | `aseprite_live`, `aseprite_status` | Ganti mode (`auto`/`live`/`staged`), cek koneksi & latency (`ping`), lihat/buka/aktifkan/simpan/tutup tab di Aseprite GUI |
| **Keamanan, Undo & Batch** | `commit_changes`, `discard_changes`, `undo_redo`, `manage_backups`, `batch_ops` | Eksekusi multi-operasi atomik, commit dengan cek konflik disk (atau simpan live dengan backup), undo/redo (jurnal snapshot atau native `Ctrl+Z`), daftar & rollback backup |
| **Sprite & Inspeksi** | `create_sprite`, `inspect_sprite`, `render_preview`, `get_pixels`, `transform_sprite` | Buat sprite baru, metadata lengkap, preview PNG inline (zoom, grid, onion skin, single layer), baca peta piksel ASCII, resize/crop/expand/flip/rotate/color-mode |
| **Layer & Cel** | `manage_layer`, `manage_cel` | Tambah layer/group, rename, opacity, blend mode, visibility, lock, urutkan, duplikat, merge down, flatten, clear/move/copy cel |
| **Animasi** | `manage_frames`, `manage_tags` | Tambah/duplikat/hapus frame, durasi ms, animation tags (`forward`, `reverse`, `ping_pong`, `ping_pong_reverse`) |
| **Menggambar Pixel Art** | `draw_pattern`, `draw_pixels`, `draw_shapes`, `fill_area`, `replace_color`, `add_outline` | Grid ASCII + legend warna, piksel presisi, garis/poligon/kotak/elips, flood fill, tukar warna, outline 4-way/8-way (luar/dalam) |
| **Palet** | `manage_palette` | Lihat/ubah warna palet, preset retro (`pico-8`, `gameboy`, `sweetie-16`, `db16`, `db32`, `endesga-32`, `grayscale-8`) + opsi remap warna RGB |
| **Export** | `export_asset` | Export PNG (single / multi-frame), GIF animasi (penuh / per tag), dan spritesheet (PNG + JSON hash/array, trim, padding, split layers) |
| **Script Kustom** | `run_lua` | Jalankan script Lua Aseprite kustom secara aman dalam snapshot staged atau `app.transaction` di mode Live |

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
# Pengujian E2E Stage 1 (Mode Staged CLI, 13 skenario pada 25 tools)
npm run test:e2e

# Pengujian E2E Stage 2 (Ekstensi Lua Aseprite asli + WebSocket Live Bridge + HybridBackend)
npm run test:live
```

---

## Kontribusi & Lisensi

Kontribusi sangat diterima! Silakan baca [CONTRIBUTING.md](./CONTRIBUTING.md) sebelum membuat pull request.

Berlisensi [MIT License](./LICENSE) © 2026 Fadhil Muzaffar.
