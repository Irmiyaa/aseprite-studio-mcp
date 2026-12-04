-- aseprite-studio-mcp: batch runner (staged mode).
-- Invoked as: aseprite -b --script-param lib=<dir> --script-param req=<json> --script-param res=<json> --script batch.lua
-- Executes a list of operations on one sprite and saves only if every operation succeeded.

local params = app.params

local function readFile(p)
  local f = assert(io.open(p, "rb"))
  local s = f:read("a")
  f:close()
  return s
end

local function writeFile(p, s)
  local f = assert(io.open(p, "wb"))
  f:write(s)
  f:close()
end

local response = { ok = true, results = {} }

local ok, err = xpcall(function()
  local M = dofile(params.lib .. "/ops.lua")
  local proPath = params.lib .. "/ops_pro.lua"
  if app.fs.isFile(proPath) then dofile(proPath)(M) end
  local req = M.unwrapJson(json.decode(readFile(params.req)))

  local sprite
  if req.create then
    sprite = M.createSprite(req.create)
  else
    sprite = app.open(req.file)
    if not sprite then error("could not open file: " .. tostring(req.file), 0) end
  end
  app.sprite = sprite

  local mutated = req.create ~= nil
  for i, step in ipairs(req.ops or {}) do
    local handler = M.handlers[step.op]
    if not handler then error(string.format("operation #%d: unknown operation '%s'", i, tostring(step.op)), 0) end
    M.warn = nil
    local okOp, result = pcall(handler, sprite, step.args or {}, req)
    if not okOp then
      error(string.format("operation #%d (%s) failed: %s", i, step.op, tostring(result)), 0)
    end
    if M.mutating[step.op] then mutated = true end
    if type(result) ~= "table" then result = { value = result } end
    if M.warn then result.warning = M.warn end
    response.results[i] = result
  end

  if req.save and mutated then
    sprite:saveAs(req.savePath or req.file)
  end
  response.mutated = mutated
  response.width = sprite.width
  response.height = sprite.height
  response.frames = #sprite.frames
end, function(e)
  local msg = tostring(e)
  if not msg:find("operation #") then msg = msg .. "\n" .. debug.traceback() end
  return msg
end)

if not ok then
  response = { ok = false, error = tostring(err) }
end

local encoded, encErr = pcall(json.encode, response)
if encoded then
  writeFile(params.res, encErr)
else
  writeFile(params.res, json.encode({ ok = false, error = "could not encode result: " .. tostring(encErr) }))
end
