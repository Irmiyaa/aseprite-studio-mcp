-- aseprite-studio-mcp: Live WebSocket Bridge Extension for Aseprite
-- Reuses lua/ops.lua so Live GUI mode and Staged CLI mode share 100% identical operations,
-- wrapped in app.transaction() for native single-step Ctrl+Z undo.

local EXT_VERSION = "0.3.0"
local PROTOCOL_VERSION = 1

local state = {
  plugin = nil,
  ops = nil,
  ws = nil,
  dlg = nil,
  bootTimer = nil,
  connecting = false,
  connected = false,
  requestCount = 0,
  lastAction = "Idle",
  lastError = "",
}

local isWindows = (app.os and app.os.windows) or (app.fs and app.fs.pathSeparator == "\\")

local function normPath(p)
  if not p then return "" end
  local s = tostring(p):gsub("\\", "/"):gsub("/+$", "")
  if isWindows then s = s:lower() end
  return s
end

local function attachProOps(M, dir)
  local proPath = app.fs.joinPath(dir, "ops_pro.lua")
  if app.fs.isFile(proPath) then
    dofile(proPath)(M)
  end
  return M
end

local function ensureOps()
  if state.ops then return state.ops end
  local pluginPath = state.plugin and state.plugin.path or ""
  if pluginPath ~= "" then
    local bundled = app.fs.joinPath(pluginPath, "ops.lua")
    if app.fs.isFile(bundled) then
      state.ops = attachProOps(dofile(bundled), pluginPath)
      return state.ops
    end
    local devDir = app.fs.joinPath(pluginPath, "..", "..", "lua")
    local devPath = app.fs.joinPath(devDir, "ops.lua")
    if app.fs.isFile(devPath) then
      state.ops = attachProOps(dofile(devPath), devDir)
      return state.ops
    end
  end
  local okReq, mod = pcall(require, "ops")
  if okReq and type(mod) == "table" then
    state.ops = mod
    return state.ops
  end
  error("Could not load ops.lua from extension directory (" .. tostring(pluginPath) .. ")", 0)
end

local function getPrefs()
  local p = state.plugin and state.plugin.preferences or {}
  if type(p.host) ~= "string" or p.host == "" then p.host = "127.0.0.1" end
  if type(p.port) ~= "number" or p.port <= 0 then p.port = 49210 end
  if type(p.token) ~= "string" then p.token = "" end
  if p.autoConnect == nil then p.autoConnect = true end
  return p
end

local function buildWsUrl()
  local p = getPrefs()
  local base = string.format("ws://%s:%d", p.host, math.floor(p.port))
  if p.token and p.token ~= "" then
    return base .. "?token=" .. p.token
  end
  return base
end

local function statusLabel()
  if state.connected then
    return "Connected (" .. buildWsUrl():gsub("%?token=.*$", "") .. ")"
  elseif state.connecting then
    return "Connecting / Waiting for MCP server..."
  else
    return "Disconnected"
  end
end

local function refreshDialog()
  local d = state.dlg
  if not d then return end
  pcall(function()
    d:modify { id = "status", text = statusLabel() }
    d:modify { id = "stats", text = string.format("%d requests | %s", state.requestCount, state.lastAction) }
    d:modify { id = "lastErr", text = state.lastError ~= "" and state.lastError or "-" }
    d:modify { id = "btnConnect", enabled = not (state.connected or state.connecting) }
    d:modify { id = "btnDisconnect", enabled = (state.connected or state.connecting) }
  end)
end

-- ---------------------------------------------------------------------------
-- Sprite resolution & metadata helpers
-- ---------------------------------------------------------------------------

local function spriteSummary(M, sp, idx)
  local active = app.sprite
  local modeName = (M and M.MODE_NAMES and M.MODE_NAMES[sp.colorMode]) or tostring(sp.colorMode)
  return {
    index = idx,
    filename = sp.filename or "",
    name = app.fs.fileName(sp.filename or ""),
    width = sp.width,
    height = sp.height,
    frames = #sp.frames,
    layers = #sp.layers,
    colorMode = modeName,
    isModified = sp.isModified == true,
    hasAssociatedFile = sp.hasAssociatedFile == true,
    isActive = (active ~= nil and active == sp),
  }
end

local function findOpenSprite(target)
  if target == nil or target == "" or target == "@active" then
    return app.sprite
  end

  local idxStr = tostring(target):match("^@index:(%d+)$")
  if idxStr then
    local idx = tonumber(idxStr)
    return app.sprites[idx]
  end

  local nameQuery = tostring(target):match("^@name:(.+)$")
  if nameQuery then
    local q = nameQuery:lower()
    for _, sp in ipairs(app.sprites) do
      local fn = app.fs.fileName(sp.filename or ""):lower()
      local title = app.fs.fileTitle(sp.filename or ""):lower()
      if fn == q or title == q then return sp end
    end
    return nil
  end

  local want = normPath(target)
  for _, sp in ipairs(app.sprites) do
    if normPath(sp.filename) == want then
      return sp
    end
  end
  return nil
end

local function resolveSprite(target, allowOpen)
  local sp = findOpenSprite(target)
  if sp then return sp end

  if target == nil or target == "" or target == "@active" then
    error("No active sprite open in Aseprite. Create or open a sprite first.", 0)
  end
  if tostring(target):sub(1, 1) == "@" then
    error("No open sprite matched target '" .. tostring(target) .. "'.", 0)
  end

  if allowOpen then
    if app.fs.isFile(target) then
      local opened = app.open(target)
      if opened then return opened end
      error("Aseprite failed to open file: " .. tostring(target), 0)
    end
    error("Sprite is not open in Aseprite and file was not found on disk: " .. tostring(target), 0)
  end

  error("Sprite is not open in Aseprite: " .. tostring(target), 0)
end

-- ---------------------------------------------------------------------------
-- RPC method handlers
-- ---------------------------------------------------------------------------

local rpcHandlers = {}

function rpcHandlers.ping()
  return {
    pong = true,
    asepriteVersion = tostring(app.version),
    apiVersion = app.apiVersion,
    extensionVersion = EXT_VERSION,
  }
end

function rpcHandlers.list_sprites()
  local M = ensureOps()
  local list = {}
  local activeIndex = nil
  local active = app.sprite
  for i, sp in ipairs(app.sprites) do
    local item = spriteSummary(M, sp, i)
    list[i] = item
    if active ~= nil and active == sp then
      activeIndex = i
    end
  end
  return {
    activeIndex = activeIndex,
    sprites = list,
  }
end

function rpcHandlers.activate_sprite(params)
  local M = ensureOps()
  local sp = resolveSprite(params.file, false)
  app.sprite = sp
  app.refresh()
  local idx = 1
  for i, s in ipairs(app.sprites) do
    if s == sp then idx = i break end
  end
  return { activated = spriteSummary(M, sp, idx) }
end

function rpcHandlers.open_sprite(params)
  local M = ensureOps()
  if not params.file or params.file == "" then error("file path is required", 0) end
  local sp = findOpenSprite(params.file)
  if not sp then
    if not app.fs.isFile(params.file) then
      error("File not found on disk: " .. tostring(params.file), 0)
    end
    sp = app.open(params.file)
    if not sp then error("Failed to open sprite: " .. tostring(params.file), 0) end
  end
  app.sprite = sp
  app.refresh()
  local idx = 1
  for i, s in ipairs(app.sprites) do
    if s == sp then idx = i break end
  end
  return { opened = spriteSummary(M, sp, idx) }
end

function rpcHandlers.save_sprite(params)
  local sp = resolveSprite(params.file, false)
  app.sprite = sp
  local targetPath = params.saveAs or sp.filename
  if not targetPath or targetPath == "" or (not params.saveAs and not sp.hasAssociatedFile and not tostring(targetPath):find("[/\\]")) then
    error("Sprite has no destination path on disk. Pass a file path or saveAs path.", 0)
  end
  sp:saveAs(targetPath)
  app.refresh()
  return {
    saved = sp.filename,
    isModified = sp.isModified == true,
    hasAssociatedFile = sp.hasAssociatedFile == true,
  }
end

function rpcHandlers.close_sprite(params)
  local sp = resolveSprite(params.file, false)
  local wasMod = sp.isModified == true
  if wasMod and not params.force then
    error("Sprite '" .. tostring(sp.filename) .. "' has unsaved modifications. Save it first or pass force=true.", 0)
  end
  local fn = sp.filename
  sp:close()
  app.refresh()
  return { closed = fn, wasModified = wasMod }
end

function rpcHandlers.reload_sprite(params)
  local sp = resolveSprite(params.file, false)
  local fn = sp.filename
  local wasMod = sp.isModified == true
  if not sp.hasAssociatedFile or not app.fs.isFile(fn) then
    error("Cannot discard/reload unsaved sprite '" .. tostring(fn) .. "' because it has no file on disk.", 0)
  end
  sp:close()
  local reopened = app.open(fn)
  if not reopened then
    error("Closed sprite but failed to reopen from disk: " .. tostring(fn), 0)
  end
  app.sprite = reopened
  app.refresh()
  return { reloaded = reopened.filename, hadModifications = wasMod }
end

function rpcHandlers.undo_redo(params)
  local M = ensureOps()
  local sp = resolveSprite(params.file, false)
  app.sprite = sp
  local action = params.action == "redo" and "redo" or "undo"
  local steps = math.max(1, math.floor(tonumber(params.steps) or 1))
  for _ = 1, steps do
    if action == "undo" then
      app.undo()
    else
      app.redo()
    end
  end
  app.refresh()

  local previewRes = nil
  if type(params.preview) == "table" then
    previewRes = M.handlers.render_preview(sp, params.preview, params)
  end

  return {
    filename = sp.filename,
    action = action,
    stepsRequested = steps,
    stepsApplied = steps,
    isModified = sp.isModified == true,
    preview = previewRes,
  }
end

function rpcHandlers.create(params)
  local M = ensureOps()
  if type(params.create) ~= "table" then
    error("create specification is required", 0)
  end

  if params.file and params.file ~= "" then
    local existing = findOpenSprite(params.file)
    if existing then
      if not params.overwrite then
        error("A sprite tab is already open for '" .. tostring(params.file) .. "'. Pass overwrite=true to replace it.", 0)
      end
      existing:close()
    end
  end

  local sprite = M.createSprite(params.create)
  app.sprite = sprite

  local saved = false
  if params.save and (params.savePath or params.file) then
    sprite:saveAs(params.savePath or params.file)
    saved = true
  elseif params.file and params.file ~= "" then
    sprite.filename = params.file
  end
  app.refresh()

  local previewRes = nil
  if type(params.preview) == "table" then
    previewRes = M.handlers.render_preview(sprite, params.preview, params)
  end

  return {
    mutated = true,
    saved = saved,
    filename = sprite.filename,
    width = sprite.width,
    height = sprite.height,
    frames = #sprite.frames,
    isModified = sprite.isModified == true,
    hasAssociatedFile = sprite.hasAssociatedFile == true,
    preview = previewRes,
  }
end

function rpcHandlers.exec(params)
  local M = ensureOps()
  local sprite = resolveSprite(params.file, true)
  app.sprite = sprite

  local ops = params.ops or {}
  local hasMutating = false
  if not params.readOnly then
    for _, step in ipairs(ops) do
      if M.mutating[step.op] then
        hasMutating = true
        break
      end
    end
  end

  local results = {}
  local mutated = false

  local function executeAllOps()
    for i, step in ipairs(ops) do
      local handler = M.handlers[step.op]
      if not handler then
        error(string.format("operation #%d: unknown operation '%s'", i, tostring(step.op)), 0)
      end
      M.warn = nil
      local okOp, res = pcall(handler, sprite, step.args or {}, params)
      if not okOp then
        error(string.format("operation #%d (%s) failed: %s", i, tostring(step.op), tostring(res)), 0)
      end
      if M.mutating[step.op] then mutated = true end
      if type(res) ~= "table" then res = { value = res } end
      if M.warn then res.warning = M.warn end
      results[i] = res
    end
  end

  if hasMutating then
    local label = (type(params.label) == "string" and params.label ~= "") and params.label or "MCP Edit"
    app.transaction(label, executeAllOps)
    app.refresh()
  else
    executeAllOps()
  end

  local saved = false
  if params.save and mutated then
    local dest = params.savePath or sprite.filename
    if dest and dest ~= "" then
      sprite:saveAs(dest)
      saved = true
      app.refresh()
    end
  end

  local previewRes = nil
  if type(params.preview) == "table" then
    previewRes = M.handlers.render_preview(sprite, params.preview, params)
  end

  return {
    results = results,
    mutated = mutated,
    saved = saved,
    filename = sprite.filename,
    width = sprite.width,
    height = sprite.height,
    frames = #sprite.frames,
    isModified = sprite.isModified == true,
    hasAssociatedFile = sprite.hasAssociatedFile == true,
    preview = previewRes,
  }
end

-- ---------------------------------------------------------------------------
-- WebSocket messaging & lifecycle
-- ---------------------------------------------------------------------------

local function sendJson(tbl)
  if not state.ws or not state.connected then return end
  local okEnc, text = pcall(json.encode, tbl)
  if okEnc and text then
    pcall(function() state.ws:sendText(text) end)
  else
    pcall(function()
      state.ws:sendText(json.encode({
        type = "res",
        id = tbl.id,
        ok = false,
        error = "Failed to encode JSON response: " .. tostring(text),
      }))
    end)
  end
end

local function handleTextMessage(raw)
  local M = ensureOps()
  local okDec, decoded = pcall(json.decode, raw)
  if not okDec then return end
  local msg = M.unwrapJson(decoded)
  if type(msg) ~= "table" then return end

  if msg.type == "welcome" then
    state.lastAction = "Connected to " .. tostring(msg.server or "MCP server")
    state.lastError = ""
    refreshDialog()
    return
  end

  if msg.type == "ping" then
    sendJson({ type = "pong" })
    return
  end

  if msg.type ~= "req" or type(msg.id) ~= "string" then
    return
  end

  local method = tostring(msg.method or "")
  local handler = rpcHandlers[method]
  state.requestCount = state.requestCount + 1
  local actionLabel = method
  if method == "exec" and type(msg.params) == "table" and type(msg.params.label) == "string" then
    actionLabel = msg.params.label
  end
  state.lastAction = actionLabel

  if not handler then
    state.lastError = "Unknown RPC method: " .. method
    refreshDialog()
    sendJson({ type = "res", id = msg.id, ok = false, error = state.lastError })
    return
  end

  local okRun, dataOrErr = xpcall(function()
    return handler(msg.params or {})
  end, function(e)
    return tostring(e)
  end)

  if okRun then
    state.lastError = ""
    refreshDialog()
    sendJson({ type = "res", id = msg.id, ok = true, data = dataOrErr })
  else
    state.lastError = tostring(dataOrErr)
    refreshDialog()
    sendJson({ type = "res", id = msg.id, ok = false, error = tostring(dataOrErr) })
  end
end

local function disconnectBridge()
  state.connecting = false
  state.connected = false
  if state.ws then
    local old = state.ws
    state.ws = nil
    pcall(function() old:close() end)
  end
  state.lastAction = "Disconnected"
  refreshDialog()
end

local function connectBridge()
  disconnectBridge()
  local url = buildWsUrl()
  state.connecting = true
  state.lastError = ""
  state.lastAction = "Connecting..."
  refreshDialog()

  local okWs, wsOrErr = pcall(function()
    return WebSocket {
      url = url,
      deflate = false,
      minreconnectwait = 1,
      maxreconnectwait = 5,
      onreceive = function(msgType, data, err)
        -- Never allow an unhandled error to escape onreceive (Aseprite calls ws->stop() on error)
        local okCb, cbErr = pcall(function()
          if msgType == WebSocketMessageType.OPEN then
            state.connected = true
            state.connecting = false
            state.lastError = ""
            state.lastAction = "Connected"
            refreshDialog()
            local p = getPrefs()
            sendJson({
              type = "hello",
              protocol = PROTOCOL_VERSION,
              token = p.token or "",
              asepriteVersion = tostring(app.version),
              apiVersion = app.apiVersion,
              extensionVersion = EXT_VERSION,
              platform = (app.os and app.os.name) or "unknown",
            })
          elseif msgType == WebSocketMessageType.TEXT then
            handleTextMessage(data)
          elseif msgType == WebSocketMessageType.CLOSE then
            state.connected = false
            state.connecting = (state.ws ~= nil)
            state.lastAction = "Reconnecting..."
            refreshDialog()
          elseif msgType == WebSocketMessageType.ERROR then
            state.connected = false
            local reason = (err and err ~= "") and err or tostring(data or "connection error")
            state.lastError = reason
            refreshDialog()
          end
        end)
        if not okCb then
          state.lastError = tostring(cbErr)
          refreshDialog()
        end
      end,
    }
  end)

  if not okWs or not wsOrErr then
    state.connecting = false
    state.connected = false
    state.lastError = tostring(wsOrErr)
    refreshDialog()
    return false
  end

  state.ws = wsOrErr
  state.ws:connect()
  return true
end

-- ---------------------------------------------------------------------------
-- Control Panel Dialog
-- ---------------------------------------------------------------------------

local function showBridgePanel()
  if state.dlg then
    pcall(function() state.dlg:close() end)
    state.dlg = nil
  end

  local p = getPrefs()
  local dlg = Dialog {
    title = "Aseprite Studio MCP — Live Bridge",
    onclose = function()
      state.dlg = nil
    end,
  }

  dlg
    :label { id = "status", label = "Status:", text = statusLabel() }
    :label { id = "stats", label = "Activity:", text = string.format("%d requests | %s", state.requestCount, state.lastAction) }
    :label { id = "lastErr", label = "Last Error:", text = state.lastError ~= "" and state.lastError or "-" }
    :separator { text = "Connection Settings" }
    :entry { id = "host", label = "Host:", text = p.host }
    :number { id = "port", label = "Port:", text = tostring(math.floor(p.port)), decimals = 0 }
    :entry { id = "token", label = "Token (opt):", text = p.token }
    :check {
      id = "autoConnect",
      label = "Startup:",
      text = "Auto-connect on launch",
      selected = p.autoConnect == true,
      onclick = function()
        p.autoConnect = dlg.data.autoConnect == true
      end,
    }
    :separator()
    :button {
      id = "btnConnect",
      text = "Connect",
      enabled = not (state.connected or state.connecting),
      onclick = function()
        p.host = (dlg.data.host and dlg.data.host ~= "") and dlg.data.host or "127.0.0.1"
        p.port = math.max(1, math.min(65535, math.floor(tonumber(dlg.data.port) or 49210)))
        p.token = dlg.data.token or ""
        p.autoConnect = dlg.data.autoConnect == true
        connectBridge()
      end,
    }
    :button {
      id = "btnDisconnect",
      text = "Disconnect",
      enabled = (state.connected or state.connecting),
      onclick = function()
        disconnectBridge()
      end,
    }
    :button {
      id = "btnClose",
      text = "Hide Panel",
      onclick = function()
        dlg:close()
      end,
    }

  state.dlg = dlg
  dlg:show { wait = false }
end

-- ---------------------------------------------------------------------------
-- Extension entrypoints
-- ---------------------------------------------------------------------------

function init(plugin)
  -- Critical: do NOT open WebSockets or dialogs when Aseprite runs in --batch CLI mode
  if not app.isUIAvailable then
    return
  end

  state.plugin = plugin
  local p = getPrefs()
  pcall(ensureOps)

  plugin:newCommand {
    id = "AsepriteStudioMCPPanel",
    title = "Aseprite Studio MCP: Live Bridge Panel...",
    group = "file_scripts",
    onclick = function()
      showBridgePanel()
    end,
  }

  plugin:newCommand {
    id = "AsepriteStudioMCPToggle",
    title = "Aseprite Studio MCP: Live Bridge Connected",
    group = "file_scripts",
    onchecked = function()
      return state.connected or state.connecting
    end,
    onclick = function()
      if state.connected or state.connecting then
        disconnectBridge()
      else
        connectBridge()
      end
    end,
  }

  if p.autoConnect then
    state.bootTimer = Timer {
      interval = 0.6,
      ontick = function()
        if state.bootTimer then
          state.bootTimer:stop()
          state.bootTimer = nil
        end
        if not state.ws then
          connectBridge()
        end
      end,
    }
    state.bootTimer:start()
  end
end

function exit(plugin)
  if state.bootTimer then
    pcall(function() state.bootTimer:stop() end)
    state.bootTimer = nil
  end
  disconnectBridge()
  if state.dlg then
    pcall(function() state.dlg:close() end)
    state.dlg = nil
  end
  state.plugin = nil
end

-- Returned when loaded via dofile() in automated tests (ignored by Aseprite's extension loader)
return {
  state = state,
  rpcHandlers = rpcHandlers,
  handleTextMessage = handleTextMessage,
  ensureOps = ensureOps,
  init = init,
  exit = exit,
}
