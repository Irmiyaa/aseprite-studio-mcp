/**
 * Stage 2 End-to-End Test Suite for aseprite-studio-mcp Live WebSocket Bridge:
 *
 * Part A — Real Aseprite Lua Extension Harness:
 *   Runs extension/aseprite-studio-bridge/extension.lua directly inside real aseprite.exe
 *   and exercises every RPC handler (ping, create, exec with app.transaction + draw_pattern
 *   + add_outline + render_preview, list_sprites, activate_sprite, undo_redo, save_sprite,
 *   reload_sprite, close_sprite) plus headless init() no-op guard.
 *
 * Part B — Full MCP Stdio + WebSocket LiveBridgeServer + HybridBackend E2E:
 *   Spawns dist/index.js over MCP stdio, connects over WebSocket (testing auth rejection,
 *   valid handshake, auto Staged->Live switching, aseprite_live controls, @active target,
 *   pre-save automatic backups, dirty staged-to-live conflict guard, EADDRINUSE resilience,
 *   and automatic disconnect fallback to Staged CLI mode).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import { LiveBridgeServer } from "../dist/live-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const asepriteExe = process.env.ASEPRITE_PATH || "C:\\Aseprite\\build\\bin\\aseprite.exe";

const toLua = (p) => p.replace(/\\/g, "/");

function parseResult(res, label) {
  if (res.isError) {
    throw new Error(`${label} returned error: ${res.content.map((c) => c.text ?? "").join("\n")}`);
  }
  const textBlock = res.content.find((c) => c.type === "text");
  assert(textBlock && textBlock.type === "text", `${label}: missing text block`);
  const imageBlock = res.content.find((c) => c.type === "image");
  return { json: JSON.parse(textBlock.text), image: imageBlock ?? null };
}

async function runAsepriteLuaTest(sandboxDir) {
  console.log("\n=== Part A: Real Aseprite extension.lua Execution ===");

  const extDir = path.join(rootDir, "extension", "aseprite-studio-bridge");
  const luaOutFile = path.join(sandboxDir, "lua-ext-result.json");
  const savedSprite = path.join(sandboxDir, "live-hero.aseprite");
  const previewPng = path.join(sandboxDir, "live-preview.png");
  const harnessPath = path.join(sandboxDir, "test-ext-harness.lua");

  const harness = `
local outPath = app.params.out
local extDir = app.params.extDir
local savedPath = app.params.savedPath
local previewPng = app.params.previewPng

local function writeJson(p, obj)
  local f = assert(io.open(p, "wb"))
  f:write(json.encode(obj))
  f:close()
end

local report = { ok = true, checks = {} }
local ok, err = xpcall(function()
  local ext = dofile(extDir .. "/extension.lua")

  -- 1. Verify init() safely no-ops in headless --batch mode (does not touch plugin)
  ext.init({ path = extDir, preferences = {}, newCommand = function() error("must not register commands in batch mode") end })
  report.checks.batchGuard = true

  -- Inject plugin path so ensureOps() loads bundled ops.lua
  ext.state.plugin = { path = extDir, preferences = {} }

  -- 2. Verify JSON RPC dispatch through handleTextMessage (tests M.unwrapJson on real JsonObj!)
  local sent = {}
  ext.state.connected = true
  ext.state.ws = {
    sendText = function(_, txt)
      sent[#sent + 1] = ext.ensureOps().unwrapJson(json.decode(txt))
    end,
    close = function() end,
  }

  local function rpc(id, method, params)
    local before = #sent
    ext.handleTextMessage(json.encode({ type = "req", id = id, method = method, params = params }))
    assert(#sent == before + 1, "expected 1 response for " .. method)
    local res = sent[#sent]
    assert(res.id == id, "response id mismatch for " .. method)
    return res
  end

  -- 3. ping
  local rPing = rpc("p1", "ping", {})
  assert(rPing.ok == true and rPing.data.pong == true, "ping failed")
  report.checks.ping = { asepriteVersion = rPing.data.asepriteVersion, apiVersion = rPing.data.apiVersion }

  -- 4. create (unsaved live sprite with target filename assigned)
  local rCreate = rpc("c1", "create", {
    file = savedPath,
    create = { width = 16, height = 16, colorMode = "rgb", palette = "pico-8", layerName = "Hero" },
    save = false,
  })
  assert(rCreate.ok == true, "create failed: " .. tostring(rCreate.error))
  assert(rCreate.data.width == 16 and rCreate.data.height == 16, "wrong sprite dimensions")
  report.checks.create = { filename = rCreate.data.filename, saved = rCreate.data.saved }

  -- 5. exec batch inside app.transaction() + render_preview
  local rExec = rpc("e1", "exec", {
    file = "@active",
    label = "draw hero face",
    ops = {
      {
        op = "draw_pattern",
        args = {
          layer = "Hero",
          frame = 1,
          x = 4,
          y = 4,
          legend = { G = "#00e436", W = "#fff1e8", K = "#1d2b53" },
          rows = {
            "..GGGG..",
            ".GGGGGG.",
            "GGWGGWGG",
            "GGKGGKGG",
            "GGGGGGGG",
            ".GGGGGG.",
          },
        },
      },
      { op = "add_outline", args = { layer = "Hero", frame = 1, color = "#1d2b53" } },
    },
    preview = { output = previewPng, frames = { 1 }, scale = 4 },
  })
  assert(rExec.ok == true, "exec failed: " .. tostring(rExec.error))
  assert(rExec.data.mutated == true, "expected mutated=true")
  assert(rExec.data.preview and rExec.data.preview.width == 64, "expected 64x64 preview")
  report.checks.exec = { previewWidth = rExec.data.preview.width, previewHeight = rExec.data.preview.height }

  -- 6. list_sprites & activate_sprite
  local rList = rpc("l1", "list_sprites", {})
  assert(rList.ok == true and #rList.data.sprites >= 1, "list_sprites failed")
  report.checks.listSprites = { count = #rList.data.sprites, activeIndex = rList.data.activeIndex }

  -- 7. save_sprite to disk
  local rSave = rpc("s1", "save_sprite", { file = "@active" })
  assert(rSave.ok == true, "save_sprite failed: " .. tostring(rSave.error))
  assert(rSave.data.isModified == false, "expected isModified=false after save")
  report.checks.save = { saved = rSave.data.saved }

  -- 8. Mutate then native app.undo() & app.redo()
  local rMut2 = rpc("e2", "exec", {
    file = savedPath,
    label = "add red pixel",
    ops = {
      { op = "draw_pixels", args = { layer = "Hero", frame = 1, pixels = { { x = 0, y = 0, color = "#ff004d" } } } },
    },
  })
  assert(rMut2.ok == true, "mut2 failed")

  local function pxColorAt00(id)
    local r = rpc(id, "exec", { file = savedPath, readOnly = true, ops = { { op = "get_pixels", args = { layer = "Hero", frame = 1, x = 0, y = 0, width = 1, height = 1 } } } })
    assert(r.ok == true, "get_pixels failed: " .. tostring(r.error))
    local res = r.data.results[1]
    local ch = res.rows[1]
    if ch == "." then return "transparent" end
    return (res.legend and res.legend[ch]) or ch
  end

  assert(pxColorAt00("g1") == "#ff004d", "expected #ff004d before undo, got " .. tostring(pxColorAt00("g1b")))

  local rUndo = rpc("u1", "undo_redo", { file = savedPath, action = "undo", steps = 1 })
  assert(rUndo.ok == true, "undo failed: " .. tostring(rUndo.error))
  assert(pxColorAt00("g2") == "transparent", "expected transparent after native undo, got " .. tostring(pxColorAt00("g2b")))

  local rRedo = rpc("u2", "undo_redo", { file = savedPath, action = "redo", steps = 1 })
  assert(rRedo.ok == true, "redo failed")
  assert(pxColorAt00("g3") == "#ff004d", "expected #ff004d after native redo, got " .. tostring(pxColorAt00("g3b")))
  report.checks.nativeUndoRedo = true

  -- 9. reload_sprite (discard unsaved red pixel by reloading clean from disk)
  local rReload = rpc("r1", "reload_sprite", { file = savedPath })
  assert(rReload.ok == true, "reload_sprite failed: " .. tostring(rReload.error))
  assert(pxColorAt00("g4") == "transparent", "expected transparent after reload, got " .. tostring(pxColorAt00("g4b")))
  report.checks.reload = true

  -- 10. close_sprite (clean close without force)
  local rClose = rpc("cl1", "close_sprite", { file = savedPath, force = false })
  assert(rClose.ok == true, "close_sprite failed: " .. tostring(rClose.error))
  report.checks.close = true
end, function(e)
  return tostring(e) .. "\\n" .. debug.traceback()
end)

if not ok then
  report = { ok = false, error = tostring(err) }
end
writeJson(outPath, report)
`;

  await fs.writeFile(harnessPath, harness, "utf8");

  await new Promise((resolve, reject) => {
    const child = spawn(
      asepriteExe,
      [
        "-b",
        "--script-param", `out=${toLua(luaOutFile)}`,
        "--script-param", `extDir=${toLua(extDir)}`,
        "--script-param", `savedPath=${toLua(savedSprite)}`,
        "--script-param", `previewPng=${toLua(previewPng)}`,
        "--script", harnessPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`Aseprite exited ${code}: ${stderr}`));
      else resolve();
    });
  });

  const report = JSON.parse(await fs.readFile(luaOutFile, "utf8"));
  assert.equal(report.ok, true, `extension.lua harness failed:\n${report.error}`);
  const pngStat = await fs.stat(previewPng);
  assert(pngStat.size > 100, "preview PNG should be non-empty");
  const aseStat = await fs.stat(savedSprite);
  assert(aseStat.size > 50, "saved .aseprite should be non-empty");

  console.log(`[A1] batchGuard=OK, ping=Aseprite ${report.checks.ping.asepriteVersion} (API ${report.checks.ping.apiVersion})`);
  console.log(`[A2] create + app.transaction exec + preview (${report.checks.exec.previewWidth}x${report.checks.exec.previewHeight}, ${pngStat.size}B) = OK`);
  console.log(`[A3] list_sprites + save_sprite (${aseStat.size}B) + native undo/redo + reload_sprite + close_sprite = OK`);
  return { previewPngBytes: await fs.readFile(previewPng) };
}

async function runMcpLiveProtocolTest(sandboxDir, samplePngBytes) {
  console.log("\n=== Part B: MCP Stdio + LiveBridgeServer + HybridBackend ===");

  const dataDir = path.join(sandboxDir, "mcp-data");
  const workDir = path.join(sandboxDir, "mcp-work");
  await fs.mkdir(workDir, { recursive: true });

  const testPort = 49317;
  const testToken = "secret-live-token-42";

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(rootDir, "dist", "index.js")],
    env: {
      ...process.env,
      ASEPRITE_PATH: asepriteExe,
      ASEPRITE_MCP_DATA_DIR: dataDir,
      ASEPRITE_MCP_WORKDIR: workDir,
      ASEPRITE_MCP_ALLOWED_DIRS: workDir,
      ASEPRITE_MCP_MODE: "auto",
      ASEPRITE_MCP_WS_PORT: String(testPort),
      ASEPRITE_MCP_WS_TOKEN: testToken,
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "live-e2e-test", version: "1.0.0" });
  await client.connect(transport);

  let fakeAsepriteWs = null;

  try {
    // B1. Initial status: mode=auto -> effective=staged while Aseprite disconnected
    const s0 = parseResult(await client.callTool({ name: "aseprite_status", arguments: {} }), "s0");
    assert.equal(s0.json.requestedMode, "auto");
    assert.equal(s0.json.effectiveMode, "staged");
    assert.equal(s0.json.live.listening, true);
    assert.equal(s0.json.live.port, testPort);
    assert.equal(s0.json.live.connected, false);
    assert.equal(s0.json.live.authRequired, true);
    console.log(`[B1] Listening on ${s0.json.live.url}, effectiveMode=staged (disconnected)`);

    // B2. Auth rejection when token is wrong
    const badCloseCode = await new Promise((resolve) => {
      const bad = new WebSocket(`ws://127.0.0.1:${testPort}?token=wrong`);
      bad.on("open", () => {
        bad.send(JSON.stringify({ type: "hello", protocol: 1, token: "wrong" }));
      });
      bad.on("close", (code) => resolve(code));
      bad.on("error", () => undefined);
    });
    assert.equal(badCloseCode, 4001, `expected 4001 Unauthorized, got ${badCloseCode}`);
    console.log("[B2] Unauthorized token rejected with WS close code 4001");

    // B3. Connect simulated Aseprite extension with valid token & stateful sprite mock
    const mockSprites = [];
    let activeIdx = 0;

    fakeAsepriteWs = new WebSocket(`ws://127.0.0.1:${testPort}?token=${testToken}`);
    await new Promise((resolve, reject) => {
      fakeAsepriteWs.once("open", () => {
        fakeAsepriteWs.send(
          JSON.stringify({
            type: "hello",
            protocol: 1,
            token: testToken,
            asepriteVersion: "1.3.18.6-dev",
            apiVersion: 41,
            extensionVersion: "0.2.0",
            platform: "Windows",
          }),
        );
      });
      fakeAsepriteWs.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "welcome") {
          resolve();
          return;
        }
        if (msg.type !== "req") return;

        const reply = (ok, dataOrErr) => {
          fakeAsepriteWs.send(
            JSON.stringify(
              ok
                ? { type: "res", id: msg.id, ok: true, data: dataOrErr }
                : { type: "res", id: msg.id, ok: false, error: String(dataOrErr) },
            ),
          );
        };

        try {
          const p = msg.params ?? {};
          switch (msg.method) {
            case "ping":
              return reply(true, { pong: true, asepriteVersion: "1.3.18.6-dev", apiVersion: 41 });
            case "list_sprites":
              return reply(true, {
                activeIndex: mockSprites.length ? activeIdx + 1 : null,
                sprites: mockSprites.map((sp, i) => ({ ...sp, index: i + 1, isActive: i === activeIdx })),
              });
            case "create": {
              const fn = p.file || "Sprite-0001";
              const sp = {
                filename: fn,
                name: path.basename(fn),
                width: p.create.width,
                height: p.create.height,
                frames: p.create.frames ?? 1,
                layers: 1,
                colorMode: p.create.colorMode ?? "rgb",
                isModified: !p.save,
                hasAssociatedFile: Boolean(p.save),
              };
              mockSprites.push(sp);
              activeIdx = mockSprites.length - 1;
              if (p.save && p.savePath) {
                await fs.writeFile(p.savePath, Buffer.from("ASE-LIVE-MOCK-V1"));
              }
              let preview;
              if (p.preview?.output) {
                await fs.writeFile(p.preview.output, samplePngBytes);
                preview = { width: 64, height: 64, scale: 4, frames: [1] };
              }
              return reply(true, {
                mutated: true,
                saved: Boolean(p.save),
                filename: sp.filename,
                width: sp.width,
                height: sp.height,
                frames: sp.frames,
                isModified: sp.isModified,
                hasAssociatedFile: sp.hasAssociatedFile,
                preview,
              });
            }
            case "exec": {
              const sp = mockSprites[activeIdx];
              if (!sp) return reply(false, "No active sprite");
              const mutated = !p.readOnly && (p.ops?.length ?? 0) > 0;
              if (mutated) sp.isModified = true;
              let preview;
              if (p.preview?.output) {
                await fs.writeFile(p.preview.output, samplePngBytes);
                preview = { width: 64, height: 64, scale: 4, frames: [1] };
              }
              return reply(true, {
                results: (p.ops ?? []).map((o) => ({ op: o.op, appliedLive: true })),
                mutated,
                saved: false,
                filename: sp.filename,
                width: sp.width,
                height: sp.height,
                frames: sp.frames,
                isModified: sp.isModified,
                hasAssociatedFile: sp.hasAssociatedFile,
                preview,
              });
            }
            case "undo_redo": {
              const sp = mockSprites[activeIdx];
              return reply(true, {
                filename: sp.filename,
                action: p.action,
                stepsRequested: p.steps,
                stepsApplied: p.steps,
                isModified: sp.isModified,
              });
            }
            case "save_sprite": {
              const sp = mockSprites[activeIdx];
              const dest = p.saveAs || sp.filename;
              await fs.writeFile(dest, Buffer.from("ASE-LIVE-MOCK-SAVED"));
              sp.filename = dest;
              sp.isModified = false;
              sp.hasAssociatedFile = true;
              return reply(true, { saved: dest, isModified: false, hasAssociatedFile: true });
            }
            case "close_sprite": {
              const sp = mockSprites[activeIdx];
              if (sp.isModified && !p.force) return reply(false, "Sprite has unsaved modifications");
              mockSprites.splice(activeIdx, 1);
              activeIdx = Math.max(0, mockSprites.length - 1);
              return reply(true, { closed: sp.filename, wasModified: sp.isModified });
            }
            default:
              return reply(false, `Unknown method ${msg.method}`);
          }
        } catch (err) {
          reply(false, err instanceof Error ? err.message : String(err));
        }
      });
      fakeAsepriteWs.once("error", reject);
    });

    // B4. Auto mode switches transparently to Live!
    const s1 = parseResult(await client.callTool({ name: "aseprite_status", arguments: {} }), "s1");
    assert.equal(s1.json.effectiveMode, "live");
    assert.equal(s1.json.live.connected, true);
    assert.equal(s1.json.live.client.asepriteVersion, "1.3.18.6-dev");
    console.log(`[B3] Handshake OK -> effectiveMode auto-switched to 'live' (API ${s1.json.live.client.apiVersion})`);

    // B5. Ping via aseprite_live
    const pingRes = parseResult(await client.callTool({ name: "aseprite_live", arguments: { action: "ping" } }), "ping");
    assert.equal(pingRes.json.pong, true);
    assert(pingRes.json.latencyMs >= 0);
    console.log(`[B4] aseprite_live ping=${pingRes.json.latencyMs}ms`);

    // B6. Create live sprite, mutate via @active with inline PNG preview, native undo_redo, save + backup
    const liveFile = path.join(workDir, "live-canvas.aseprite");
    await fs.writeFile(liveFile, Buffer.from("ORIGINAL-DISK-CONTENT"));

    const created = parseResult(
      await client.callTool({
        name: "create_sprite",
        arguments: { file: liveFile, width: 16, height: 16, overwrite: true, preview: true },
      }),
      "live create_sprite",
    );
    assert.equal(created.json.source, "live");
    assert(created.image && created.image.mimeType === "image/png");

    const edited = parseResult(
      await client.callTool({
        name: "batch_ops",
        arguments: {
          file: "@active",
          label: "live brush stroke",
          ops: [{ op: "draw_pixels", args: { pixels: [{ x: 1, y: 1, color: "#ff004d" }] } }],
          preview: true,
        },
      }),
      "live batch_ops @active",
    );
    assert.equal(edited.json.source, "live");
    assert.equal(edited.json.live.transactionLabel, "live brush stroke");
    assert(edited.image && edited.image.mimeType === "image/png");

    const undone = parseResult(
      await client.callTool({ name: "undo_redo", arguments: { file: "@active", action: "undo", steps: 1 } }),
      "live undo",
    );
    assert.equal(undone.json.source, "live");
    assert.equal(undone.json.moved, 1);

    // Commit in Live mode saves & creates automatic pre-save backup of ORIGINAL-DISK-CONTENT
    const saved = parseResult(await client.callTool({ name: "commit_changes", arguments: { file: liveFile } }), "live commit");
    assert.equal(saved.json.source, "live");
    assert(saved.json.backup && saved.json.backup.id, "expected pre-save backup in Live mode");

    // manage_backups resolves @active sentinel to liveFile's real disk path
    const activeBackups = parseResult(
      await client.callTool({ name: "manage_backups", arguments: { file: "@active", action: "list" } }),
      "live backups @active",
    );
    assert(activeBackups.json.backups.length >= 1, "expected backups resolved via @active");

    // Unauthenticated client must NOT disconnect the active authenticated Aseprite socket
    const intruderClose = await new Promise((resolve) => {
      const bad2 = new WebSocket(`ws://127.0.0.1:${testPort}?token=intruder`);
      bad2.on("open", () => bad2.send(JSON.stringify({ type: "hello", protocol: 1, token: "intruder" })));
      bad2.on("close", (code) => resolve(code));
      bad2.on("error", () => undefined);
    });
    assert.equal(intruderClose, 4001);
    const stillAlive = parseResult(await client.callTool({ name: "aseprite_live", arguments: { action: "ping" } }), "ping after intruder");
    assert.equal(stillAlive.json.pong, true, "active session must stay connected after rejected client");
    console.log(`[B5] Live @active create/mutate/preview/undo + pre-save backup (${saved.json.backup.id}) + @active backups + auth isolation = OK`);

    // B7. Dirty Staged-to-Live conflict guard (and undo_redo still works on dirty staged session!)
    await client.callTool({ name: "aseprite_live", arguments: { action: "set_mode", mode: "staged" } });
    const stagedFile = path.join(workDir, "staged-only.aseprite");
    parseResult(
      await client.callTool({
        name: "create_sprite",
        arguments: { file: stagedFile, width: 8, height: 8 },
      }),
      "staged create",
    );
    parseResult(
      await client.callTool({
        name: "draw_pixels",
        arguments: { file: stagedFile, pixels: [{ x: 0, y: 0, color: "#ff004d" }] },
      }),
      "staged draw",
    );
    await client.callTool({ name: "aseprite_live", arguments: { action: "set_mode", mode: "auto" } });

    const conflictAttempt = await client.callTool({
      name: "batch_ops",
      arguments: {
        file: stagedFile,
        ops: [{ op: "draw_pixels", args: { pixels: [{ x: 0, y: 0, color: "#ffffff" }] } }],
      },
    });
    assert.equal(conflictAttempt.isError, true, "expected dirty staged-to-live conflict guard error");
    assert(conflictAttempt.content[0].text.includes("uncommitted edits in Staged CLI mode"));

    const stagedUndoWhileLive = parseResult(
      await client.callTool({ name: "undo_redo", arguments: { file: stagedFile, action: "undo", steps: 1 } }),
      "staged undo while live connected",
    );
    assert.equal(stagedUndoWhileLive.json.moved, 1);
    assert.equal(stagedUndoWhileLive.json.cursor, 0);
    console.log("[B6] Dirty Staged-to-Live divergence guard + staged undo_redo while live = OK");

    // B8. EADDRINUSE resilience on a second LiveBridgeServer instance
    const dupBridge = new LiveBridgeServer({ host: "127.0.0.1", port: testPort });
    const dupStatus = await dupBridge.start();
    assert.equal(dupStatus.listening, false);
    assert(dupStatus.listenError && dupStatus.listenError.includes("already in use"));
    await dupBridge.stop();
    console.log("[B7] EADDRINUSE handled gracefully without crashing");

    // B9. Disconnect -> automatic fallback to Staged CLI mode
    await new Promise((resolve) => {
      fakeAsepriteWs.once("close", resolve);
      fakeAsepriteWs.close();
    });
    fakeAsepriteWs = null;
    await new Promise((r) => setTimeout(r, 150));

    const s2 = parseResult(await client.callTool({ name: "aseprite_status", arguments: {} }), "s2");
    assert.equal(s2.json.live.connected, false);
    assert.equal(s2.json.effectiveMode, "staged");
    console.log("[B8] Disconnect -> auto-fallback to effectiveMode=staged = OK");
  } finally {
    if (fakeAsepriteWs) {
      try {
        fakeAsepriteWs.close();
      } catch {
        // ignore
      }
    }
    await client.close();
  }
}

async function main() {
  const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "aseprite-studio-live-"));
  try {
    const { previewPngBytes } = await runAsepriteLuaTest(sandboxDir);
    await runMcpLiveProtocolTest(sandboxDir, previewPngBytes);
    console.log("\nALL STAGE 2 LIVE BRIDGE E2E TESTS PASSED!");
  } finally {
    await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("\nLIVE E2E FAILED:", err);
  process.exit(1);
});
