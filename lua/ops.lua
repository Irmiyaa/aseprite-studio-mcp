-- aseprite-studio-mcp: shared operation library.
-- Every operation is a function(sprite, args, ctx) -> result table.
-- This file is used by the batch runner (staged mode) and is designed so the
-- live bridge extension (phase 2) can reuse it unchanged.

local M = {}
local H = {}
M.handlers = H
M.mutating = {}   -- op name -> true when it modifies the sprite

local pc = app.pixelColor

-- ---------------------------------------------------------------------------
-- Generic helpers
-- ---------------------------------------------------------------------------

local function fail(fmt, ...)
  error(string.format(fmt, ...), 0)
end
M.fail = fail

local function int(v, name, default)
  if v == nil then
    if default ~= nil then return default end
    fail("missing required argument '%s'", name)
  end
  local n = tonumber(v)
  if not n then fail("argument '%s' must be a number", name) end
  return math.floor(n + 0.0)
end

local function clamp(v, lo, hi)
  if v < lo then return lo end
  if v > hi then return hi end
  return v
end

local function def(name, mutating, fn)
  H[name] = fn
  if mutating then M.mutating[name] = true end
end
M.def = def
M.int = int
M.clamp = clamp

-- Converts Aseprite's C++ JsonObj userdata (from json.decode) into native Lua tables
-- so type(x) == "table", pairs(), ipairs(), and #x behave uniformly everywhere.
function M.unwrapJson(v)
  if type(v) ~= "userdata" then return v end
  local mt = getmetatable(v)
  if not mt or mt.__getters or not mt.__pairs or not mt.__len then return v end
  local s = tostring(v)
  if s:sub(1, 1) == "[" then
    local t = {}
    for i = 1, #v do t[i] = M.unwrapJson(v[i]) end
    return t
  elseif s:sub(1, 1) == "{" then
    local t = {}
    for k, val in pairs(v) do t[k] = M.unwrapJson(val) end
    return t
  end
  return v
end

-- ---------------------------------------------------------------------------
-- Colors
-- ---------------------------------------------------------------------------

local NAMED = {
  black = "000000", white = "ffffff", red = "ff0000", green = "00ff00",
  blue = "0000ff", yellow = "ffff00", cyan = "00ffff", magenta = "ff00ff",
  gray = "808080", grey = "808080", orange = "ff8000", purple = "800080",
}

-- Returns { r, g, b, a } or { index = n } or { transparent = true, ... }
function M.parseColor(spec)
  if spec == nil then fail("a color is required") end
  if type(spec) == "number" then return { index = math.floor(spec) } end
  if type(spec) == "table" then
    return { r = spec.r or 0, g = spec.g or 0, b = spec.b or 0, a = spec.a or 255 }
  end
  local s = tostring(spec):lower():gsub("%s", "")
  if s == "transparent" or s == "none" or s == "clear" then
    return { r = 0, g = 0, b = 0, a = 0, transparent = true }
  end
  if NAMED[s] then s = NAMED[s] end
  local hadHash = s:sub(1, 1) == "#"
  if hadHash then s = s:sub(2) end
  if not hadHash and s:match("^%d+$") and #s <= 3 and tonumber(s) < 256 then
    -- bare numeric strings like "5" are palette indexes
    return { index = tonumber(s) }
  end
  if not s:match("^[0-9a-f]+$") then fail("invalid color '%s' (use #rrggbb, #rrggbbaa, 'transparent' or a palette index)", tostring(spec)) end
  if #s == 3 or #s == 4 then
    local t = {}
    for i = 1, #s do local c = s:sub(i, i); t[i] = tonumber(c .. c, 16) end
    return { r = t[1], g = t[2], b = t[3], a = t[4] or 255 }
  end
  if #s == 6 or #s == 8 then
    return {
      r = tonumber(s:sub(1, 2), 16), g = tonumber(s:sub(3, 4), 16),
      b = tonumber(s:sub(5, 6), 16), a = #s == 8 and tonumber(s:sub(7, 8), 16) or 255,
    }
  end
  fail("invalid color '%s' (use #rrggbb, #rrggbbaa, 'transparent' or a palette index)", tostring(spec))
end

local function hex2(n) return string.format("%02x", clamp(math.floor(n + 0.5), 0, 255)) end

function M.hex(r, g, b, a)
  if a == nil or a >= 255 then return "#" .. hex2(r) .. hex2(g) .. hex2(b) end
  if a <= 0 then return "transparent" end
  return "#" .. hex2(r) .. hex2(g) .. hex2(b) .. hex2(a)
end

function M.palette(sprite, frame)
  return sprite.palettes[1]
end

function M.nearestIndex(sprite, c)
  local pal = M.palette(sprite)
  local skipTrans = sprite.colorMode == ColorMode.INDEXED
  local best, bestD = 0, math.huge
  for i = 0, #pal - 1 do
    if not skipTrans or i ~= sprite.transparentColor then
      local col = pal:getColor(i)
      local dr, dg, db = col.red - c.r, col.green - c.g, col.blue - c.b
      local d = dr * dr * 3 + dg * dg * 4 + db * db * 2
      if d < bestD then best, bestD = i, d end
      if d == 0 then break end
    end
  end
  return best
end

-- Converts a color spec into a raw pixel value for the sprite's color mode.
function M.pixelValue(sprite, spec)
  local c = M.parseColor(spec)
  local mode = sprite.colorMode
  if mode == ColorMode.INDEXED then
    if c.index then
      local pal = M.palette(sprite)
      if c.index < 0 or c.index >= #pal then fail("palette index %d out of range (0-%d)", c.index, #pal - 1) end
      return c.index
    end
    if c.transparent or c.a == 0 then return sprite.transparentColor end
    return M.nearestIndex(sprite, c)
  end
  if c.index then
    local pal = M.palette(sprite)
    if c.index < 0 or c.index >= #pal then fail("palette index %d out of range (0-%d)", c.index, #pal - 1) end
    local col = pal:getColor(c.index)
    c = { r = col.red, g = col.green, b = col.blue, a = col.alpha }
  end
  if mode == ColorMode.GRAY then
    local v = math.floor(0.299 * c.r + 0.587 * c.g + 0.114 * c.b + 0.5)
    return pc.graya(v, c.a)
  end
  return pc.rgba(c.r, c.g, c.b, c.a)
end

-- Returns r, g, b, a for a raw pixel value.
function M.pixelRGBA(sprite, v, colorMode)
  local mode = colorMode or sprite.colorMode
  if mode == ColorMode.INDEXED then
    if v == sprite.transparentColor then return 0, 0, 0, 0 end
    local pal = M.palette(sprite)
    if v < 0 or v >= #pal then return 0, 0, 0, 0 end
    local col = pal:getColor(v)
    return col.red, col.green, col.blue, col.alpha
  elseif mode == ColorMode.GRAY then
    local g = pc.grayaV(v)
    return g, g, g, pc.grayaA(v)
  end
  return pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v), pc.rgbaA(v)
end

function M.pixelHex(sprite, v, colorMode)
  local r, g, b, a = M.pixelRGBA(sprite, v, colorMode)
  return M.hex(r, g, b, a)
end

function M.toColor(spec)
  local c = M.parseColor(spec)
  if c.index then fail("a hex color is required here, not a palette index") end
  return Color { r = c.r, g = c.g, b = c.b, a = c.a }
end

-- ---------------------------------------------------------------------------
-- Layers / frames / cels
-- ---------------------------------------------------------------------------

-- True when o is a Layer object (layer.parent returns the Sprite for top-level layers).
local function isLayerObj(o)
  if o == nil then return false end
  local mt = getmetatable(o)
  return type(mt) == "table" and type(mt.__getters) == "table" and mt.__getters.isGroup ~= nil
end
M.isLayerObj = isLayerObj

local function layerPath(layer)
  local parts = { layer.name }
  local p = layer.parent
  while isLayerObj(p) do
    table.insert(parts, 1, p.name)
    p = p.parent
  end
  return table.concat(parts, "/")
end
M.layerPath = layerPath

local function eachLayer(layers, fn)
  for _, l in ipairs(layers) do
    fn(l)
    if l.isGroup then eachLayer(l.layers, fn) end
  end
end
M.eachLayer = eachLayer

function M.layerNames(sprite)
  local names = {}
  eachLayer(sprite.layers, function(l) names[#names + 1] = "'" .. layerPath(l) .. "'" end)
  return table.concat(names, ", ")
end

local function topImageLayer(layers)
  for i = #layers, 1, -1 do
    local l = layers[i]
    if l.isGroup then
      local r = topImageLayer(l.layers)
      if r then return r end
    else
      return l
    end
  end
end

function M.findLayer(sprite, ref)
  if ref == nil or ref == "" then
    local l = topImageLayer(sprite.layers)
    if not l then fail("sprite has no layers; create one with add_layer") end
    return l
  end
  if type(ref) == "number" then
    local l = sprite.layers[ref]
    if not l then fail("layer index %d out of range (1-%d)", ref, #sprite.layers) end
    return l
  end
  ref = tostring(ref)
  local found
  eachLayer(sprite.layers, function(l)
    if not found and (layerPath(l) == ref) then found = l end
  end)
  if not found then
    eachLayer(sprite.layers, function(l)
      if not found and l.name == ref then found = l end
    end)
  end
  if not found then fail("layer '%s' not found. Available layers: %s", ref, M.layerNames(sprite)) end
  return found
end

function M.frameNumber(sprite, f, default)
  if f == nil then f = default or 1 end
  f = int(f, "frame")
  if f < 1 or f > #sprite.frames then
    fail("frame %d out of range (1-%d)", f, #sprite.frames)
  end
  return f
end

-- Parses "all", a number, a list, or "a-b" into a list of frame numbers.
function M.frameList(sprite, spec, default)
  local n = #sprite.frames
  if spec == nil then spec = default end
  if spec == nil then return { 1 } end
  local out = {}
  if spec == "all" then
    for i = 1, n do out[#out + 1] = i end
  elseif type(spec) == "number" then
    out[1] = M.frameNumber(sprite, spec)
  elseif type(spec) == "table" then
    for _, f in ipairs(spec) do out[#out + 1] = M.frameNumber(sprite, f) end
  elseif type(spec) == "string" then
    local a, b = spec:match("^(%d+)%s*%-%s*(%d+)$")
    if a then
      for i = M.frameNumber(sprite, tonumber(a)), M.frameNumber(sprite, tonumber(b)) do out[#out + 1] = i end
    else
      out[1] = M.frameNumber(sprite, tonumber(spec))
    end
  end
  return out
end

local function checkDrawable(layer)
  if layer.isGroup then fail("layer '%s' is a group; choose an image layer", layer.name) end
  if layer.isTilemap then fail("layer '%s' is a tilemap; drawing tools only support image layers (use run_lua)", layer.name) end
  if not layer.isEditable then fail("layer '%s' is locked; unlock it with set_layer {locked=false}", layer.name) end
end

-- Returns a full-canvas working copy of the cel image (canvas coordinates).
function M.workImage(sprite, layer, frame)
  local img = Image(sprite.spec)
  img:clear()
  local cel = layer:cel(frame)
  if cel then img:putImage(cel.image, cel.position) end
  return img, cel
end

-- Writes a full-canvas working image back into the cel (trimmed).
function M.commitImage(sprite, layer, frame, img)
  local cel = layer:cel(frame)
  if layer.isBackground then
    if cel then
      cel.image = img
      cel.position = Point(0, 0)
    else
      sprite:newCel(layer, frame, img, Point(0, 0))
    end
    return
  end
  local b = img:shrinkBounds()
  if b.isEmpty then
    if cel then sprite:deleteCel(cel) end
    return
  end
  local trimmed = Image(img, b)
  if cel then
    cel.image = trimmed
    cel.position = Point(b.x, b.y)
  else
    sprite:newCel(layer, frame, trimmed, Point(b.x, b.y))
  end
end

-- Runs fn(img, ctx) on each target frame of a drawable layer.
function M.editLayer(sprite, args, fn)
  local layer = M.findLayer(sprite, args.layer)
  checkDrawable(layer)
  local frames = M.frameList(sprite, args.frame, 1)
  local total = 0
  for _, f in ipairs(frames) do
    local img = M.workImage(sprite, layer, f)
    local changed = fn(img, f, layer)
    total = total + (tonumber(changed) or 0)
    M.commitImage(sprite, layer, f, img)
  end
  return { layer = layerPath(layer), frames = frames, changed = total }
end

-- ---------------------------------------------------------------------------
-- Raster primitives (on full-canvas images)
-- ---------------------------------------------------------------------------

local function put(img, x, y, v)
  if x >= 0 and y >= 0 and x < img.width and y < img.height then
    img:drawPixel(x, y, v)
    return 1
  end
  return 0
end

local function line(img, x0, y0, x1, y1, v)
  local n = 0
  local dx, dy = math.abs(x1 - x0), -math.abs(y1 - y0)
  local sx, sy = x0 < x1 and 1 or -1, y0 < y1 and 1 or -1
  local err = dx + dy
  while true do
    n = n + put(img, x0, y0, v)
    if x0 == x1 and y0 == y1 then break end
    local e2 = 2 * err
    if e2 >= dy then err = err + dy; x0 = x0 + sx end
    if e2 <= dx then err = err + dx; y0 = y0 + sy end
  end
  return n
end
M.line = line

local function insideEllipse(px, py, cx, cy, rx, ry)
  local dx = (px + 0.5 - cx) / rx
  local dy = (py + 0.5 - cy) / ry
  return dx * dx + dy * dy <= 1.0
end

local function ellipse(img, x, y, w, h, v, filled)
  local n = 0
  local rx, ry = w / 2, h / 2
  local cx, cy = x + rx, y + ry
  for py = y, y + h - 1 do
    for px = x, x + w - 1 do
      if insideEllipse(px, py, cx, cy, rx, ry) then
        local edge = filled
        if not filled then
          edge = not insideEllipse(px - 1, py, cx, cy, rx, ry) or not insideEllipse(px + 1, py, cx, cy, rx, ry)
            or not insideEllipse(px, py - 1, cx, cy, rx, ry) or not insideEllipse(px, py + 1, cx, cy, rx, ry)
        end
        if edge then n = n + put(img, px, py, v) end
      end
    end
  end
  return n
end

local function rgbaDist(sprite, a, b)
  if a == b then return 0 end
  local r1, g1, b1, a1 = M.pixelRGBA(sprite, a)
  local r2, g2, b2, a2 = M.pixelRGBA(sprite, b)
  if a1 == 0 and a2 == 0 then return 0 end
  return math.max(math.abs(r1 - r2), math.abs(g1 - g2), math.abs(b1 - b2), math.abs(a1 - a2))
end

local function floodFill(sprite, img, x, y, v, tolerance, contiguous)
  if x < 0 or y < 0 or x >= img.width or y >= img.height then fail("fill point (%d,%d) is outside the canvas", x, y) end
  local target = img:getPixel(x, y)
  if target == v then return 0 end
  local function match(p)
    if tolerance <= 0 then return p == target end
    return rgbaDist(sprite, p, target) <= tolerance
  end
  local n = 0
  if not contiguous then
    for py = 0, img.height - 1 do
      for px = 0, img.width - 1 do
        if match(img:getPixel(px, py)) then img:drawPixel(px, py, v); n = n + 1 end
      end
    end
    return n
  end
  local w, h = img.width, img.height
  local seen = {}
  local stack = { x, y }
  while #stack > 0 do
    local sy = table.remove(stack)
    local sx = table.remove(stack)
    local key = sy * w + sx
    if not seen[key] then
      seen[key] = true
      if match(img:getPixel(sx, sy)) then
        img:drawPixel(sx, sy, v)
        n = n + 1
        if sx > 0 then stack[#stack + 1] = sx - 1; stack[#stack + 1] = sy end
        if sx < w - 1 then stack[#stack + 1] = sx + 1; stack[#stack + 1] = sy end
        if sy > 0 then stack[#stack + 1] = sx; stack[#stack + 1] = sy - 1 end
        if sy < h - 1 then stack[#stack + 1] = sx; stack[#stack + 1] = sy + 1 end
      end
    end
  end
  return n
end

local function isTransparent(sprite, img, v)
  if img.colorMode == ColorMode.INDEXED then return v == sprite.transparentColor end
  if img.colorMode == ColorMode.GRAY then return pc.grayaA(v) == 0 end
  return pc.rgbaA(v) == 0
end
M.isTransparent = isTransparent

-- ---------------------------------------------------------------------------
-- Rendering
-- ---------------------------------------------------------------------------

-- Renders a frame (composite of visible layers, or a single layer) to RGB.
function M.renderRGB(sprite, frame, onlyLayer)
  local restore = {}
  if onlyLayer then
    local keep = {}   -- the chosen layer and its ancestors (by layer id)
    local p = onlyLayer
    while isLayerObj(p) do keep[p.id] = true; p = p.parent end
    local onlyId = onlyLayer.id
    eachLayer(sprite.layers, function(l)
      local wanted = keep[l.id]
      if not wanted then
        -- descendants of the chosen group keep their own visibility
        local q = l.parent
        while isLayerObj(q) do
          if q.id == onlyId then wanted = true break end
          q = q.parent
        end
        if wanted then return end
      end
      if not wanted and l.isVisible then restore[#restore + 1] = l; l.isVisible = false end
      if keep[l.id] and not l.isVisible then restore[#restore + 1] = l; l.isVisible = true end
    end)
  end
  local img = Image(sprite.width, sprite.height, ColorMode.RGB)
  img:clear(0)
  local okDraw, errDraw = pcall(function()
    img:drawSprite(sprite, frame, Point(0, 0))
  end)
  for _, l in ipairs(restore) do l.isVisible = not l.isVisible end
  if not okDraw then error(errDraw, 0) end
  return img
end

local function blendOver(dst, x, y, r, g, b, a)
  local v = dst:getPixel(x, y)
  local dr, dg, db = pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v)
  local t = a / 255
  dst:drawPixel(x, y, pc.rgba(
    math.floor(dr + (r - dr) * t + 0.5),
    math.floor(dg + (g - dg) * t + 0.5),
    math.floor(db + (b - db) * t + 0.5), 255))
end

-- Builds a scaled, background-filled preview image with optional pixel grid.
function M.previewImage(sprite, frames, opts)
  opts = opts or {}
  local count = #frames
  if count == 0 then fail("at least one frame is required for render_preview") end
  local onlyLayer = opts.layer and M.findLayer(sprite, opts.layer) or nil

  local rx, ry, W, H = 0, 0, sprite.width, sprite.height
  if opts.region == "auto" or (type(opts.region) == "table" and opts.region.auto) then
    local pad = (type(opts.region) == "table" and opts.region.padding) or opts.regionPadding or 2
    pad = clamp(math.floor(tonumber(pad) or 2), 0, 64)
    local minX, minY, maxX, maxY = sprite.width, sprite.height, -1, -1
    for _, f in ipairs(frames) do
      local img = M.renderRGB(sprite, f, onlyLayer)
      for y = 0, img.height - 1 do
        for x = 0, img.width - 1 do
          if pc.rgbaA(img:getPixel(x, y)) > 0 then
            if x < minX then minX = x end
            if y < minY then minY = y end
            if x > maxX then maxX = x end
            if y > maxY then maxY = y end
          end
        end
      end
    end
    if maxX >= minX and maxY >= minY then
      rx = math.max(0, minX - pad)
      ry = math.max(0, minY - pad)
      local x2 = math.min(sprite.width - 1, maxX + pad)
      local y2 = math.min(sprite.height - 1, maxY + pad)
      W = math.max(1, x2 - rx + 1)
      H = math.max(1, y2 - ry + 1)
    end
  elseif type(opts.region) == "table" then
    rx = int(opts.region.x, "region.x", 0)
    ry = int(opts.region.y, "region.y", 0)
    W = int(opts.region.width, "region.width", sprite.width - rx)
    H = int(opts.region.height, "region.height", sprite.height - ry)
    if W < 1 or H < 1 then fail("preview region width and height must be positive (got %dx%d)", W, H) end
  end
  local cols = count
  if opts.columns and opts.columns > 0 then cols = math.min(count, opts.columns) end
  local rows = math.ceil(count / cols)
  local scale = opts.scale
  if not scale or scale <= 0 then
    local target = opts.maxSize or 512
    scale = math.max(1, math.floor(target / math.max(W * cols, H * rows)))
  end
  scale = clamp(math.floor(scale), 1, 64)
  local gap = count > 1 and math.max(2, scale) or 0
  local outW = cols * W * scale + (cols - 1) * gap
  local outH = rows * H * scale + (rows - 1) * gap
  local out = Image(outW, outH, ColorMode.RGB)

  local bg = opts.background or "checker"
  if bg == "checker" then
    local cell = math.max(4, scale)
    if scale >= 4 then cell = scale * 2 end
    local c1, c2 = pc.rgba(204, 204, 204, 255), pc.rgba(255, 255, 255, 255)
    for y = 0, outH - 1 do
      local cy = math.floor(y / cell)
      for x = 0, outW - 1 do
        out:drawPixel(x, y, ((math.floor(x / cell) + cy) % 2 == 0) and c1 or c2)
      end
    end
  elseif bg == "transparent" then
    out:clear(0)
  else
    local c = M.parseColor(bg)
    out:clear(pc.rgba(c.r or 0, c.g or 0, c.b or 0, 255))
  end

  local function cropToRegion(srcImg)
    if rx == 0 and ry == 0 and W == sprite.width and H == sprite.height then return srcImg end
    local cropped = Image(W, H, ColorMode.RGB)
    cropped:clear(0)
    cropped:putImage(srcImg, Point(-rx, -ry))
    return cropped
  end

  for i, f in ipairs(frames) do
    local col = (i - 1) % cols
    local row = math.floor((i - 1) / cols)
    local ox = col * (W * scale + gap)
    local oy = row * (H * scale + gap)
    local frameImg = cropToRegion(M.renderRGB(sprite, f, onlyLayer))
    if opts.onion and f > 1 then
      local prev = cropToRegion(M.renderRGB(sprite, f - 1, onlyLayer))
      for y = 0, H - 1 do
        for x = 0, W - 1 do
          if pc.rgbaA(prev:getPixel(x, y)) > 0 and pc.rgbaA(frameImg:getPixel(x, y)) == 0 then
            frameImg:drawPixel(x, y, pc.rgba(255, 60, 60, 80))
          end
        end
      end
    end
    if opts.onionNext and f < #sprite.frames then
      local nxt = cropToRegion(M.renderRGB(sprite, f + 1, onlyLayer))
      for y = 0, H - 1 do
        for x = 0, W - 1 do
          if pc.rgbaA(nxt:getPixel(x, y)) > 0 and pc.rgbaA(frameImg:getPixel(x, y)) == 0 then
            frameImg:drawPixel(x, y, pc.rgba(40, 210, 120, 80))
          end
        end
      end
    end
    if scale > 1 then frameImg:resize(W * scale, H * scale) end
    if bg == "transparent" then
      out:putImage(frameImg, Point(ox, oy))
    else
      out:drawImage(frameImg, Point(ox, oy))
    end
    if opts.grid and scale >= 4 then
      local major = opts.gridMajor or 8
      for y = 0, H * scale - 1 do
        for x = 0, W * scale - 1 do
          local gx, gy = x % scale == 0, y % scale == 0
          if gx or gy then
            local px, py = math.floor(x / scale), math.floor(y / scale)
            local isMajor = (gx and px % major == 0) or (gy and py % major == 0)
            if isMajor then
              blendOver(out, ox + x, oy + y, 0, 90, 255, 150)
            else
              blendOver(out, ox + x, oy + y, 0, 0, 0, 40)
            end
          end
        end
      end
    end
  end
  return out, scale
end

-- ---------------------------------------------------------------------------
-- Sprite creation (used by the runner for create_sprite)
-- ---------------------------------------------------------------------------

local COLOR_MODES = { rgb = ColorMode.RGB, indexed = ColorMode.INDEXED, gray = ColorMode.GRAY, grayscale = ColorMode.GRAY }
local MODE_NAMES = { [ColorMode.RGB] = "rgb", [ColorMode.INDEXED] = "indexed", [ColorMode.GRAY] = "gray" }
if ColorMode.TILEMAP then MODE_NAMES[ColorMode.TILEMAP] = "tilemap" end
M.MODE_NAMES = MODE_NAMES

function M.createSprite(args)
  local w, h = int(args.width, "width"), int(args.height, "height")
  if w < 1 or h < 1 or w > 4096 or h > 4096 then fail("sprite size must be between 1 and 4096") end
  local mode = COLOR_MODES[(args.colorMode or "rgb"):lower()]
  if not mode then fail("colorMode must be rgb, indexed or gray") end
  local sprite = Sprite(w, h, mode)
  if args.palette then
    H.load_palette_preset(sprite, { name = args.palette })
  end
  if args.layerName then sprite.layers[1].name = args.layerName end
  if args.background and args.background ~= "transparent" then
    local layer = sprite.layers[1]
    local img = Image(sprite.spec)
    img:clear(M.pixelValue(sprite, args.background))
    sprite:newCel(layer, 1, img, Point(0, 0))
  end
  if args.frames and args.frames > 1 then
    for _ = 2, args.frames do sprite:newEmptyFrame(#sprite.frames + 1) end
  end
  if args.frameDuration then
    for _, fr in ipairs(sprite.frames) do fr.duration = args.frameDuration / 1000 end
  end
  return sprite
end

-- ---------------------------------------------------------------------------
-- Operations: inspection
-- ---------------------------------------------------------------------------

local BLEND_NAMES = {}
for k, v in pairs(BlendMode) do if type(v) == "number" then BLEND_NAMES[v] = k:lower() end end

local ANIDIR = {
  forward = AniDir.FORWARD, reverse = AniDir.REVERSE,
  ping_pong = AniDir.PING_PONG, pingpong = AniDir.PING_PONG,
}
if AniDir.PING_PONG_REVERSE then ANIDIR.ping_pong_reverse = AniDir.PING_PONG_REVERSE end
local ANIDIR_NAMES = {}
for k, v in pairs(ANIDIR) do if not ANIDIR_NAMES[v] then ANIDIR_NAMES[v] = k end end
ANIDIR_NAMES[AniDir.PING_PONG] = "ping_pong"

local function layerInfo(l)
  local t = {
    name = l.name, path = layerPath(l),
    type = l.isGroup and "group" or (l.isTilemap and "tilemap" or "image"),
    visible = l.isVisible, locked = not l.isEditable, opacity = l.opacity,
    blendMode = l.blendMode and BLEND_NAMES[l.blendMode] or nil,
    background = l.isBackground or false,
    stackIndex = l.stackIndex,
  }
  if l.isGroup then
    t.children = {}
    for _, c in ipairs(l.layers) do t.children[#t.children + 1] = layerInfo(c) end
  else
    t.cels = {}
    for _, c in ipairs(l.cels) do
      t.cels[#t.cels + 1] = {
        frame = c.frameNumber, x = c.position.x, y = c.position.y,
        width = c.image.width, height = c.image.height, opacity = c.opacity,
      }
    end
  end
  return t
end

def("get_sprite_info", false, function(sprite, args)
  local frames = {}
  for i, f in ipairs(sprite.frames) do frames[i] = { frame = i, duration = math.floor(f.duration * 1000 + 0.5) } end
  local layers = {}
  for i = #sprite.layers, 1, -1 do layers[#layers + 1] = layerInfo(sprite.layers[i]) end
  local tags = {}
  for _, t in ipairs(sprite.tags) do
    tags[#tags + 1] = {
      name = t.name, from = t.fromFrame.frameNumber, to = t.toFrame.frameNumber,
      direction = ANIDIR_NAMES[t.aniDir] or tostring(t.aniDir), repeats = t.repeats,
    }
  end
  local slices = {}
  for _, s in ipairs(sprite.slices) do
    slices[#slices + 1] = { name = s.name, x = s.bounds.x, y = s.bounds.y, width = s.bounds.width, height = s.bounds.height }
  end
  return {
    filename = sprite.filename, width = sprite.width, height = sprite.height,
    colorMode = MODE_NAMES[sprite.colorMode] or tostring(sprite.colorMode),
    transparentColorIndex = sprite.colorMode == ColorMode.INDEXED and sprite.transparentColor or nil,
    paletteSize = #M.palette(sprite), frameCount = #sprite.frames, frames = frames,
    layersTopToBottom = layers, tags = tags, slices = slices,
  }
end)

local GLYPHS = "#@%&*+=ox$ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnpqrstuvwyz0123456789!?<>^~:;"

def("get_pixels", false, function(sprite, args)
  local frame = M.frameNumber(sprite, args.frame)
  local x0, y0 = int(args.x, "x", 0), int(args.y, "y", 0)
  local w = int(args.width, "width", sprite.width - x0)
  local h = int(args.height, "height", sprite.height - y0)
  if w < 1 or h < 1 then fail("width and height must be positive (got %dx%d at %d,%d)", w, h, x0, y0) end
  if w * h > 128 * 128 then fail("region too large (%dx%d); max 16384 pixels per call", w, h) end
  local img, mode
  if args.layer then
    local layer = M.findLayer(sprite, args.layer)
    if layer.isGroup then
      img = M.renderRGB(sprite, frame, layer); mode = ColorMode.RGB
    else
      img = M.workImage(sprite, layer, frame); mode = sprite.colorMode
    end
  else
    img = M.renderRGB(sprite, frame); mode = ColorMode.RGB
  end
  local legend, rev, nextGlyph = {}, {}, 1
  local rows = {}
  local overflow = false
  for y = y0, y0 + h - 1 do
    local row = {}
    for x = x0, x0 + w - 1 do
      local ch = " "
      if x >= 0 and y >= 0 and x < img.width and y < img.height then
        local hx = M.pixelHex(sprite, img:getPixel(x, y), mode)
        if hx == "transparent" then
          ch = "."
        else
          ch = rev[hx]
          if not ch then
            if nextGlyph <= #GLYPHS then
              ch = GLYPHS:sub(nextGlyph, nextGlyph); nextGlyph = nextGlyph + 1
              rev[hx] = ch; legend[ch] = hx
            else
              ch = "?"; overflow = true
            end
          end
        end
      end
      row[#row + 1] = ch
    end
    rows[#rows + 1] = table.concat(row)
  end
  legend["."] = "transparent"
  return { x = x0, y = y0, width = w, height = h, frame = frame, rows = rows, legend = legend,
           note = overflow and "more than " .. #GLYPHS .. " colors; extra colors shown as '?'" or nil }
end)

def("get_palette", false, function(sprite)
  local pal = M.palette(sprite)
  local colors = {}
  for i = 0, #pal - 1 do
    local c = pal:getColor(i)
    colors[#colors + 1] = M.hex(c.red, c.green, c.blue, c.alpha)
  end
  return { size = #pal, colors = colors, note = "index = position in list minus 1" }
end)

def("render_preview", false, function(sprite, args)
  if not args.output then fail("render_preview needs an output path") end
  local frames
  if args.tag then
    local tg = M.findTag(sprite, args.tag)
    frames = {}
    for f = tg.fromFrame.frameNumber, tg.toFrame.frameNumber do
      frames[#frames + 1] = f
    end
  elseif args.frames == "auto" then
    frames = (#sprite.frames <= 8) and M.frameList(sprite, "all") or { 1 }
  elseif args.frames ~= nil then frames = M.frameList(sprite, args.frames)
  else frames = { M.frameNumber(sprite, args.frame) } end
  if #frames > 64 then fail("too many frames to preview at once (max 64)") end
  local img, scale = M.previewImage(sprite, frames, {
    scale = args.scale, background = args.background, grid = args.grid,
    layer = args.layer, onion = args.onion, onionNext = args.onionNext,
    columns = args.columns, maxSize = args.maxSize,
    region = args.region, regionPadding = args.regionPadding,
  })
  img:saveAs(args.output)
  return { output = args.output, scale = scale, width = img.width, height = img.height, frames = frames }
end)

-- ---------------------------------------------------------------------------
-- Operations: sprite
-- ---------------------------------------------------------------------------

def("resize_sprite", true, function(sprite, args)
  local w, h
  if args.scale then
    w = math.max(1, math.floor(sprite.width * args.scale + 0.5))
    h = math.max(1, math.floor(sprite.height * args.scale + 0.5))
  else
    w = int(args.width, "width", sprite.width)
    h = int(args.height, "height", sprite.height)
  end
  if w < 1 or h < 1 or w > 4096 or h > 4096 then fail("resized dimensions must be between 1 and 4096 (got %dx%d)", w, h) end
  app.sprite = sprite
  app.command.SpriteSize { ui = false, width = w, height = h, lockRatio = false, method = args.method or "nearest" }
  return { width = sprite.width, height = sprite.height }
end)

def("crop_sprite", true, function(sprite, args)
  local w, h = int(args.width, "width"), int(args.height, "height")
  if w < 1 or h < 1 then fail("crop width and height must be positive (got %dx%d)", w, h) end
  sprite:crop(int(args.x, "x"), int(args.y, "y"), w, h)
  return { width = sprite.width, height = sprite.height }
end)

def("expand_canvas", true, function(sprite, args)
  local l, t = int(args.left, "left", 0), int(args.top, "top", 0)
  local r, b = int(args.right, "right", 0), int(args.bottom, "bottom", 0)
  local nw, nh = sprite.width + l + r, sprite.height + t + b
  if nw < 1 or nh < 1 then fail("resulting canvas size must be positive (got %dx%d)", nw, nh) end
  sprite:crop(-l, -t, nw, nh)
  return { width = sprite.width, height = sprite.height }
end)

local function transformCels(sprite, layers, frames, newW, newH, mapFn)
  -- mapFn(x, y, W, H) -> nx, ny
  local W, H = sprite.width, sprite.height
  local dstSpec = ImageSpec(sprite.spec)
  dstSpec.width = newW
  dstSpec.height = newH
  local clearVal = sprite.colorMode == ColorMode.INDEXED and sprite.transparentColor or 0
  local jobs = {}
  for _, layer in ipairs(layers) do
    for _, f in ipairs(frames) do
      local cel = layer:cel(f)
      if cel then
        local src = M.workImage(sprite, layer, f)
        local dst = Image(dstSpec)
        dst:clear(clearVal)
        for y = 0, H - 1 do
          for x = 0, W - 1 do
            local v = src:getPixel(x, y)
            if not isTransparent(sprite, src, v) or layer.isBackground then
              local nx, ny = mapFn(x, y, W, H)
              dst:drawPixel(nx, ny, v)
            end
          end
        end
        jobs[#jobs + 1] = { layer = layer, frame = f, img = dst, opacity = cel.opacity }
      end
    end
  end
  return jobs
end

local function imageLayers(sprite)
  local out = {}
  eachLayer(sprite.layers, function(l) if not l.isGroup and not l.isTilemap then out[#out + 1] = l end end)
  return out
end

def("flip", true, function(sprite, args)
  local dir = (args.direction or "horizontal"):lower()
  local horiz = dir:sub(1, 1) == "h"
  local layers, frames
  if (args.target or "sprite") == "sprite" then
    layers = imageLayers(sprite)
    frames = M.frameList(sprite, "all")
  else
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    layers = { layer }
    frames = M.frameList(sprite, args.frame, args.target == "layer" and "all" or 1)
  end
  local jobs = transformCels(sprite, layers, frames, sprite.width, sprite.height, function(x, y, W, H)
    if horiz then return W - 1 - x, y end
    return x, H - 1 - y
  end)
  for _, j in ipairs(jobs) do M.commitImage(sprite, j.layer, j.frame, j.img) end
  return { flipped = #jobs, direction = horiz and "horizontal" or "vertical" }
end)

def("rotate_sprite", true, function(sprite, args)
  local angle = int(args.angle, "angle") % 360
  if angle ~= 90 and angle ~= 180 and angle ~= 270 then fail("angle must be 90, 180 or 270") end
  local W, H = sprite.width, sprite.height
  local newW, newH = W, H
  if angle ~= 180 then newW, newH = H, W end
  local jobs = transformCels(sprite, imageLayers(sprite), M.frameList(sprite, "all"), newW, newH, function(x, y)
    if angle == 90 then return H - 1 - y, x end
    if angle == 180 then return W - 1 - x, H - 1 - y end
    return y, W - 1 - x
  end)
  if angle ~= 180 then
    -- clear non-background cels then change canvas size so images fit the new bounds
    for _, j in ipairs(jobs) do
      if not j.layer.isBackground then
        local c = j.layer:cel(j.frame)
        if c then sprite:deleteCel(c) end
      end
    end
    sprite:crop(0, 0, newW, newH)
  end
  for _, j in ipairs(jobs) do
    M.commitImage(sprite, j.layer, j.frame, j.img)
    if j.opacity ~= nil then
      local c = j.layer:cel(j.frame)
      if c and not j.layer.isBackground then c.opacity = j.opacity end
    end
  end
  return { width = sprite.width, height = sprite.height, angle = angle }
end)

def("set_color_mode", true, function(sprite, args)
  local mode = (args.mode or ""):lower()
  if mode == "grayscale" then mode = "gray" end
  if mode ~= "rgb" and mode ~= "indexed" and mode ~= "gray" then fail("mode must be rgb, indexed or gray") end
  app.sprite = sprite
  app.command.ChangePixelFormat { ui = false, format = mode, dithering = args.dithering or "none" }
  return { colorMode = MODE_NAMES[sprite.colorMode] }
end)

-- ---------------------------------------------------------------------------
-- Operations: layers
-- ---------------------------------------------------------------------------

def("add_layer", true, function(sprite, args)
  local layer = (args.type == "group") and sprite:newGroup() or sprite:newLayer()
  layer.name = args.name or layer.name
  if args.group then
    local g = M.findLayer(sprite, args.group)
    if not g.isGroup then fail("'%s' is not a group layer", args.group) end
    layer.parent = g
  end
  if args.above then
    local ref = M.findLayer(sprite, args.above)
    layer.parent = ref.parent
    layer.stackIndex = ref.stackIndex + 1
  elseif args.below then
    local ref = M.findLayer(sprite, args.below)
    layer.parent = ref.parent
    layer.stackIndex = ref.stackIndex
  end
  if args.opacity then layer.opacity = clamp(int(args.opacity, "opacity"), 0, 255) end
  if args.blendMode and not layer.isGroup then
    local bm = BlendMode[args.blendMode:upper()]
    if not bm then fail("unknown blend mode '%s'", args.blendMode) end
    layer.blendMode = bm
  end
  return { name = layer.name, path = layerPath(layer), stackIndex = layer.stackIndex }
end)

def("delete_layer", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer or fail("layer is required"))
  if layer.parent == sprite and #sprite.layers <= 1 then
    fail("cannot delete the only remaining top-level layer '%s'", layer.name)
  end
  local name = layerPath(layer)
  sprite:deleteLayer(layer)
  return { deleted = name }
end)

def("set_layer", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer or fail("layer is required"))
  if args.name then layer.name = args.name end
  if args.visible ~= nil then layer.isVisible = args.visible end
  if args.locked ~= nil then layer.isEditable = not args.locked end
  if args.opacity ~= nil then layer.opacity = clamp(int(args.opacity, "opacity"), 0, 255) end
  if args.blendMode then
    local bm = BlendMode[args.blendMode:upper()]
    if not bm then fail("unknown blend mode '%s'", args.blendMode) end
    layer.blendMode = bm
  end
  if args.parent ~= nil then
    if args.parent == "" or args.parent == "/" then layer.parent = sprite
    else
      local g = M.findLayer(sprite, args.parent)
      if not g.isGroup then fail("'%s' is not a group layer", args.parent) end
      layer.parent = g
    end
  end
  if args.stackIndex then layer.stackIndex = int(args.stackIndex, "stackIndex") end
  return layerInfo(layer)
end)

def("duplicate_layer", true, function(sprite, args)
  local src = M.findLayer(sprite, args.layer or fail("layer is required"))
  if src.isGroup or src.isTilemap then fail("only image layers can be duplicated") end
  local dst = sprite:newLayer()
  dst.parent = src.parent
  dst.stackIndex = src.stackIndex + 1
  dst.name = args.name or (src.name .. " copy")
  dst.opacity = src.opacity
  dst.blendMode = src.blendMode
  dst.isVisible = src.isVisible
  for _, c in ipairs(src.cels) do
    local nc = sprite:newCel(dst, c.frameNumber, c.image:clone(), c.position)
    nc.opacity = c.opacity
  end
  return { name = dst.name, path = layerPath(dst) }
end)

def("merge_layer_down", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer or fail("layer is required"))
  local name = layerPath(layer)
  if layer.isGroup then fail("cannot merge group layer '%s' down", name) end
  local parent = layer.parent
  local siblings = parent.layers
  local idx = layer.stackIndex
  if idx <= 1 then fail("cannot merge layer '%s' down: it is already the bottom layer", name) end
  local below = siblings[idx - 1]
  if below.isGroup then fail("cannot merge layer '%s' down into group layer '%s'", name, below.name) end
  if below.isTilemap then fail("cannot merge layer '%s' down into tilemap layer '%s'", name, below.name) end
  if not layer.isEditable then fail("cannot merge locked layer '%s' down", name) end
  if not below.isEditable then fail("cannot merge layer '%s' down into locked layer '%s'", name, below.name) end
  local beforeCount = #siblings
  app.sprite = sprite
  app.layer = layer
  app.command.MergeDownLayer()
  if #parent.layers >= beforeCount then
    fail("merge_layer_down did not merge '%s' (ensure both layers are visible and compatible)", name)
  end
  return { merged = name }
end)

def("flatten_sprite", true, function(sprite)
  sprite:flatten()
  return { layers = #sprite.layers }
end)

-- ---------------------------------------------------------------------------
-- Operations: frames & tags
-- ---------------------------------------------------------------------------

def("add_frame", true, function(sprite, args)
  local count = int(args.count, "count", 1)
  local after = args.after and M.frameNumber(sprite, args.after) or #sprite.frames
  local copy = args.copy ~= false
  local created = {}
  for i = 1, count do
    local pos = after + i
    local fr
    if copy then
      -- newFrame(n) inserts a copy of frame n at position n+1
      sprite:newFrame(after + i - 1)
      fr = sprite.frames[after + i]
    else
      fr = sprite:newEmptyFrame(pos)
    end
    if args.duration then fr.duration = args.duration / 1000 end
    created[#created + 1] = fr.frameNumber
  end
  return { created = created, frameCount = #sprite.frames }
end)

def("delete_frame", true, function(sprite, args)
  if #sprite.frames <= 1 then fail("cannot delete the only frame") end
  local spec = args.frame ~= nil and args.frame or args.frames
  if spec == nil then fail("frame is required") end
  local raw = M.frameList(sprite, spec)
  if #raw == 0 then fail("at least one frame must be specified") end
  local seen, frames = {}, {}
  for _, f in ipairs(raw) do
    if not seen[f] then seen[f] = true; frames[#frames + 1] = f end
  end
  if #frames >= #sprite.frames then fail("cannot delete all frames; at least 1 frame must remain") end
  table.sort(frames, function(a, b) return a > b end)
  for _, f in ipairs(frames) do sprite:deleteFrame(f) end
  return { deleted = frames, frameCount = #sprite.frames }
end)

def("set_frame_duration", true, function(sprite, args)
  local ms = int(args.duration, "duration")
  local spec = args.frames ~= nil and args.frames or args.frame
  local frames = M.frameList(sprite, spec, "all")
  for _, f in ipairs(frames) do sprite.frames[f].duration = ms / 1000 end
  return { frames = frames, duration = ms }
end)

local function applyTag(sprite, tag, args)
  if args.from or args.to then
    local from = M.frameNumber(sprite, args.from or tag.fromFrame.frameNumber)
    local to = M.frameNumber(sprite, args.to or tag.toFrame.frameNumber)
    if to < from then fail("'to' must be >= 'from'") end
    tag.fromFrame = sprite.frames[from]
    tag.toFrame = sprite.frames[to]
  end
  if args.newName then tag.name = args.newName end
  if args.direction then
    local d = ANIDIR[args.direction:lower()]
    if not d then fail("direction must be forward, reverse, ping_pong or ping_pong_reverse") end
    tag.aniDir = d
  end
  if args.color then
    local col = M.toColor(args.color)
    if not pcall(function() tag.color = col end) then M.warn = "tag color not supported by this Aseprite version" end
  end
  if args.repeats ~= nil then tag.repeats = int(args.repeats, "repeats") end
end

local function findTag(sprite, name)
  for _, t in ipairs(sprite.tags) do if t.name == name then return t end end
  local names = {}
  for _, t in ipairs(sprite.tags) do names[#names + 1] = "'" .. t.name .. "'" end
  fail("tag '%s' not found. Tags: %s", tostring(name), #names > 0 and table.concat(names, ", ") or "(none)")
end
M.findTag = findTag

def("add_tag", true, function(sprite, args)
  local from = M.frameNumber(sprite, args.from)
  local to = M.frameNumber(sprite, args.to or from)
  if to < from then fail("'to' must be >= 'from'") end
  local tag = sprite:newTag(from, to)
  tag.name = args.name or "Tag"
  applyTag(sprite, tag, { direction = args.direction, color = args.color, repeats = args.repeats })
  return { name = tag.name, from = from, to = to }
end)

def("set_tag", true, function(sprite, args)
  local tag = findTag(sprite, args.name)
  applyTag(sprite, tag, args)
  return { name = tag.name, from = tag.fromFrame.frameNumber, to = tag.toFrame.frameNumber }
end)

def("delete_tag", true, function(sprite, args)
  local tag = findTag(sprite, args.name)
  sprite:deleteTag(tag)
  return { deleted = args.name }
end)

-- ---------------------------------------------------------------------------
-- Operations: cels
-- ---------------------------------------------------------------------------

def("clear_cel", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer)
  checkDrawable(layer)
  local frames = M.frameList(sprite, args.frame, 1)
  local n = 0
  for _, f in ipairs(frames) do
    local cel = layer:cel(f)
    if cel then
      if layer.isBackground then cel.image:clear(M.pixelValue(sprite, "transparent")) else sprite:deleteCel(cel) end
      n = n + 1
    end
  end
  return { cleared = n }
end)

def("move_cel", true, function(sprite, args)
  local layer = M.findLayer(sprite, args.layer)
  checkDrawable(layer)
  local frames = M.frameList(sprite, args.frame, 1)
  local dx, dy = int(args.dx, "dx", 0), int(args.dy, "dy", 0)
  local moved = 0
  for _, f in ipairs(frames) do
    local cel = layer:cel(f)
    if cel then
      if args.x ~= nil or args.y ~= nil then
        cel.position = Point(int(args.x, "x", cel.position.x), int(args.y, "y", cel.position.y))
      else
        cel.position = Point(cel.position.x + dx, cel.position.y + dy)
      end
      if args.opacity ~= nil then cel.opacity = clamp(int(args.opacity, "opacity"), 0, 255) end
      moved = moved + 1
    end
  end
  return { moved = moved }
end)

def("copy_cel", true, function(sprite, args)
  local srcLayer = M.findLayer(sprite, args.fromLayer or args.layer)
  local dstLayer = M.findLayer(sprite, args.toLayer or args.fromLayer or args.layer)
  checkDrawable(dstLayer)
  local from = M.frameNumber(sprite, args.fromFrame)
  local cel = srcLayer:cel(from)
  if not cel then fail("no cel at layer '%s' frame %d", srcLayer.name, from) end
  local targets = M.frameList(sprite, args.toFrame or from)
  for _, t in ipairs(targets) do
    if not (dstLayer == srcLayer and t == from) then
      local nc = sprite:newCel(dstLayer, t, cel.image:clone(), cel.position)
      nc.opacity = cel.opacity
    end
  end
  return { copiedTo = targets }
end)

-- ---------------------------------------------------------------------------
-- Operations: drawing
-- ---------------------------------------------------------------------------

def("draw_pixels", true, function(sprite, args)
  local list = args.pixels or fail("pixels is required")
  local defaultColor = args.color and M.pixelValue(sprite, args.color) or nil
  local cache = {}
  local function value(c)
    if c == nil then
      if defaultColor == nil then fail("pixel without color and no default 'color' given") end
      return defaultColor
    end
    local key = tostring(c)
    if cache[key] == nil then cache[key] = M.pixelValue(sprite, c) end
    return cache[key]
  end
  return M.editLayer(sprite, args, function(img)
    local n = 0
    for _, p in ipairs(list) do
      if p.x ~= nil then n = n + put(img, int(p.x, "x"), int(p.y, "y"), value(p.color))
      else n = n + put(img, int(p[1], "x"), int(p[2], "y"), value(p[3])) end
    end
    return n
  end)
end)

def("draw_line", true, function(sprite, args)
  local v = M.pixelValue(sprite, args.color)
  local pts = args.points
  if not pts then
    if args.x1 == nil or args.y1 == nil or args.x2 == nil or args.y2 == nil then
      fail("draw_line requires 'points' (>= 2 points) or 'x1', 'y1', 'x2', 'y2'")
    end
    pts = { { args.x1, args.y1 }, { args.x2, args.y2 } }
  end
  if #pts < 2 then fail("a line needs at least 2 points") end
  return M.editLayer(sprite, args, function(img)
    local n = 0
    local function P(p) if p.x ~= nil then return int(p.x, "x"), int(p.y, "y") end return int(p[1], "x"), int(p[2], "y") end
    for i = 1, #pts - 1 do
      local ax, ay = P(pts[i]); local bx, by = P(pts[i + 1])
      n = n + line(img, ax, ay, bx, by, v)
    end
    if args.closed and #pts > 2 then
      local ax, ay = P(pts[#pts]); local bx, by = P(pts[1])
      n = n + line(img, ax, ay, bx, by, v)
    end
    return n
  end)
end)

def("draw_rect", true, function(sprite, args)
  local v = M.pixelValue(sprite, args.color)
  local x, y, w, h = int(args.x, "x"), int(args.y, "y"), int(args.width, "width"), int(args.height, "height")
  return M.editLayer(sprite, args, function(img)
    local n = 0
    for py = y, y + h - 1 do
      for px = x, x + w - 1 do
        if args.filled or px == x or py == y or px == x + w - 1 or py == y + h - 1 then
          n = n + put(img, px, py, v)
        end
      end
    end
    return n
  end)
end)

def("draw_ellipse", true, function(sprite, args)
  local v = M.pixelValue(sprite, args.color)
  local x, y, w, h = int(args.x, "x"), int(args.y, "y"), int(args.width, "width"), int(args.height, "height")
  return M.editLayer(sprite, args, function(img) return ellipse(img, x, y, w, h, v, args.filled) end)
end)

def("fill_area", true, function(sprite, args)
  local v = M.pixelValue(sprite, args.color)
  local x, y = int(args.x, "x"), int(args.y, "y")
  local tol = int(args.tolerance, "tolerance", 0)
  return M.editLayer(sprite, args, function(img)
    return floodFill(sprite, img, x, y, v, tol, args.contiguous ~= false)
  end)
end)

def("draw_pattern", true, function(sprite, args)
  local rows = args.rows or fail("rows is required")
  local legend = args.legend or fail("legend is required")
  local ox, oy = int(args.x, "x", 0), int(args.y, "y", 0)
  local values = {}
  for ch, color in pairs(legend) do
    if #ch ~= 1 then fail("legend keys must be single characters (got '%s')", ch) end
    values[ch] = M.pixelValue(sprite, color)
  end
  local skip = args.skipChar
  if skip == nil and values["."] == nil then skip = "." end
  local skipSpace = (values[" "] == nil)
  return M.editLayer(sprite, args, function(img)
    local n = 0
    for ry, row in ipairs(rows) do
      for rx = 1, #row do
        local ch = row:sub(rx, rx)
        if ch ~= skip and not (skipSpace and ch == " ") then
          local v = values[ch]
          if v == nil then fail("character '%s' in row %d is not in the legend", ch, ry) end
          n = n + put(img, ox + rx - 1, oy + ry - 1, v)
        end
      end
    end
    return n
  end)
end)

def("replace_color", true, function(sprite, args)
  local from = M.pixelValue(sprite, args.from)
  local to = M.pixelValue(sprite, args.to)
  local tol = int(args.tolerance, "tolerance", 0)
  local layers
  if args.layer == nil or args.layer == "*" then
    layers = imageLayers(sprite)
  else
    local target = M.findLayer(sprite, args.layer)
    checkDrawable(target)
    layers = { target }
  end
  local frames = M.frameList(sprite, args.frame, "all")
  local total = 0
  for _, layer in ipairs(layers) do
    if layer.isEditable and not layer.isGroup and not layer.isTilemap then
      for _, f in ipairs(frames) do
        if layer:cel(f) then
          local img = M.workImage(sprite, layer, f)
          local n = 0
          for y = 0, img.height - 1 do
            for x = 0, img.width - 1 do
              local p = img:getPixel(x, y)
              if p == from or (tol > 0 and rgbaDist(sprite, p, from) <= tol) then img:drawPixel(x, y, to); n = n + 1 end
            end
          end
          if n > 0 then M.commitImage(sprite, layer, f, img) end
          total = total + n
        end
      end
    end
  end
  return { replaced = total }
end)

def("add_outline", true, function(sprite, args)
  local v = M.pixelValue(sprite, args.color or "#000000")
  local inside = args.mode == "inside"
  local diag = args.diagonal == true
  local N4 = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } }
  local N8 = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 }, { 1, 1 }, { -1, -1 }, { 1, -1 }, { -1, 1 } }
  local nb = diag and N8 or N4
  return M.editLayer(sprite, args, function(img)
    local W, Hh = img.width, img.height
    local solid = {}
    for y = 0, Hh - 1 do
      for x = 0, W - 1 do
        if not isTransparent(sprite, img, img:getPixel(x, y)) then solid[y * W + x] = true end
      end
    end
    local marks = {}
    for y = 0, Hh - 1 do
      for x = 0, W - 1 do
        local s = solid[y * W + x]
        if (inside and s) or (not inside and not s) then
          for _, d in ipairs(nb) do
            local nx, ny = x + d[1], y + d[2]
            local ns = nx >= 0 and ny >= 0 and nx < W and ny < Hh and solid[ny * W + nx]
            if inside then ns = not ns end
            if ns then marks[#marks + 1] = { x, y }; break end
          end
        end
      end
    end
    for _, m in ipairs(marks) do img:drawPixel(m[1], m[2], v) end
    return #marks
  end)
end)

-- ---------------------------------------------------------------------------
-- Operations: palette
-- ---------------------------------------------------------------------------

M.PRESETS = {
  ["pico-8"] = { "000000", "1d2b53", "7e2553", "008751", "ab5236", "5f574f", "c2c3c7", "fff1e8",
                 "ff004d", "ffa300", "ffec27", "00e436", "29adff", "83769c", "ff77a8", "ffccaa" },
  ["gameboy"] = { "0f380f", "306230", "8bac0f", "9bbc0f" },
  ["sweetie-16"] = { "1a1c2c", "5d275d", "b13e53", "ef7d57", "ffcd75", "a7f070", "38b764", "257179",
                     "29366f", "3b5dc9", "41a6f6", "73eff7", "f4f4f4", "94b0c2", "566c86", "333c57" },
  ["db16"] = { "140c1c", "442434", "30346d", "4e4a4e", "854c30", "346524", "d04648", "757161",
               "597dce", "d27d2c", "8595a1", "6daa2c", "d2aa99", "6dc2ca", "dad45e", "deeed6" },
  ["db32"] = { "000000", "222034", "45283c", "663931", "8f563b", "df7126", "d9a066", "eec39a",
               "fbf236", "99e550", "6abe30", "37946e", "4b692f", "524b24", "323c39", "3f3f74",
               "306082", "5b6ee1", "639bff", "5fcde4", "cbdbfc", "ffffff", "9badb7", "847e87",
               "696a6a", "595652", "76428a", "ac3232", "d95763", "d77bba", "8f974a", "8a6f30" },
  ["endesga-32"] = { "be4a2f", "d77643", "ead4aa", "e4a672", "b86f50", "733e39", "3e2731", "a22633",
                     "e43b44", "f77622", "feae34", "fee761", "63c74d", "3e8948", "265c42", "193c3e",
                     "124e89", "0099db", "2ce8f5", "ffffff", "c0cbdc", "8b9bb4", "5a6988", "3a4466",
                     "262b44", "181425", "ff0044", "68386c", "b55088", "f6757a", "e8b796", "c28569" },
  ["grayscale-8"] = { "000000", "242424", "494949", "6d6d6d", "929292", "b6b6b6", "dbdbdb", "ffffff" },
}

local function setPaletteColors(sprite, list, keepTransparentSlot)
  if type(list) ~= "table" or #list == 0 then fail("colors must be a non-empty array") end
  local parsed = {}
  for i, c in ipairs(list) do parsed[i] = M.toColor(c) end
  local colors = {}
  local prependedTrans = false
  if keepTransparentSlot and sprite.colorMode == ColorMode.INDEXED and parsed[1].alpha > 0 then
    colors[1] = Color { r = 0, g = 0, b = 0, a = 0 }
    prependedTrans = true
  end
  for _, c in ipairs(parsed) do colors[#colors + 1] = c end
  if sprite.colorMode == ColorMode.INDEXED and #colors > 256 then
    fail("indexed palette cannot exceed 256 entries (got %d; pass keepTransparentSlot=false to use all 256 slots)", #colors)
  end
  local pal = Palette(#colors)
  for i, c in ipairs(colors) do pal:setColor(i - 1, c) end
  sprite:setPalette(pal)
  if prependedTrans then sprite.transparentColor = 0 end
  return #colors
end

def("set_palette", true, function(sprite, args)
  local n = setPaletteColors(sprite, args.colors or fail("colors is required"), args.keepTransparentSlot ~= false)
  return { size = n }
end)

def("add_palette_colors", true, function(sprite, args)
  local list = args.colors or fail("colors is required")
  if type(list) ~= "table" or #list == 0 then fail("colors must be a non-empty array") end
  local pal = M.palette(sprite)
  local start = #pal
  if sprite.colorMode == ColorMode.INDEXED and start + #list > 256 then
    fail("indexed palette cannot exceed 256 entries (%d existing + %d new = %d)", start, #list, start + #list)
  end
  pal:resize(start + #list)
  for i, c in ipairs(list) do pal:setColor(start + i - 1, M.toColor(c)) end
  return { size = #pal, firstNewIndex = start }
end)

H.load_palette_preset = function(sprite, args)
  local name = (args.name or ""):lower()
  local list = M.PRESETS[name]
  if not list then
    local names = {}
    for k in pairs(M.PRESETS) do names[#names + 1] = k end
    table.sort(names)
    fail("unknown palette preset '%s'. Available: %s", name, table.concat(names, ", "))
  end
  local hexes = {}
  for i, h in ipairs(list) do hexes[i] = "#" .. h end
  local n = setPaletteColors(sprite, hexes, true)
  local result = { preset = name, size = n }
  if args.remap and sprite.colorMode == ColorMode.RGB then
    -- snap every pixel of every image layer to the nearest preset color
    local snapped = 0
    for _, layer in ipairs(imageLayers(sprite)) do
      for _, cel in ipairs(layer.cels) do
        local img = cel.image:clone()
        for y = 0, img.height - 1 do
          for x = 0, img.width - 1 do
            local p = img:getPixel(x, y)
            local a = pc.rgbaA(p)
            if a > 0 then
              local idx = M.nearestIndex(sprite, { r = pc.rgbaR(p), g = pc.rgbaG(p), b = pc.rgbaB(p) })
              local c = M.palette(sprite):getColor(idx)
              local np = pc.rgba(c.red, c.green, c.blue, a)
              if np ~= p then img:drawPixel(x, y, np); snapped = snapped + 1 end
            end
          end
        end
        cel.image = img
      end
    end
    result.remappedPixels = snapped
  end
  return result
end
M.mutating.load_palette_preset = true

-- ---------------------------------------------------------------------------
-- Operations: export
-- ---------------------------------------------------------------------------

local function scaledCopy(sprite, scale)
  local copy = Sprite(sprite)
  if scale and scale ~= 1 then
    app.sprite = copy
    app.command.SpriteSize { ui = false, width = math.floor(sprite.width * scale), height = math.floor(sprite.height * scale), lockRatio = false, method = "nearest" }
  end
  return copy
end

def("export_png", false, function(sprite, args)
  local out = args.output or fail("output is required")
  local scale = int(args.scale, "scale", 1)
  local frames = M.frameList(sprite, args.frame, 1)
  local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
  local files = {}
  for i, f in ipairs(frames) do
    local img = M.renderRGB(sprite, f, onlyLayer)
    if scale > 1 then img:resize(img.width * scale, img.height * scale) end
    local path = out
    if #frames > 1 then
      local base, ext = out:match("^(.-)(%.[^%.\\/]+)$")
      path = string.format("%s_%03d%s", base or out, f, ext or ".png")
    end
    img:saveAs(path)
    files[#files + 1] = path
  end
  return { files = files, scale = scale }
end)

def("export_gif", false, function(sprite, args)
  local out = args.output or fail("output is required")
  if args.tag then findTag(sprite, args.tag) end
  local copy = scaledCopy(sprite, args.scale or 1)
  local okExp, errExp = pcall(function()
    if args.tag then
      local tag = findTag(copy, args.tag)
      local from, to = tag.fromFrame.frameNumber, tag.toFrame.frameNumber
      for f = #copy.frames, 1, -1 do
        if f < from or f > to then copy:deleteFrame(f) end
      end
    end
    copy:saveCopyAs(out)
  end)
  pcall(function() copy:close() end)
  app.sprite = sprite
  if not okExp then error(errExp, 0) end
  return { output = out }
end)

local SHEET_TYPES = {
  horizontal = SpriteSheetType.HORIZONTAL, vertical = SpriteSheetType.VERTICAL,
  rows = SpriteSheetType.ROWS, columns = SpriteSheetType.COLUMNS, packed = SpriteSheetType.PACKED,
}

def("export_spritesheet", false, function(sprite, args)
  local out = args.output or fail("output is required")
  local sheetType = SHEET_TYPES[(args.type or "horizontal"):lower()]
  if not sheetType then fail("type must be horizontal, vertical, rows, columns or packed") end
  if args.tag then findTag(sprite, args.tag) end
  local src = sprite
  local scale = args.scale or 1
  if scale ~= 1 then src = scaledCopy(sprite, scale) end
  local okExp, errExp = pcall(function()
    app.sprite = src
    local params = {
      ui = false, askOverwrite = false, type = sheetType,
      textureFilename = out,
      dataFilename = args.data or "",
      dataFormat = (args.dataFormat == "array") and SpriteSheetDataFormat.JSON_ARRAY or SpriteSheetDataFormat.JSON_HASH,
      borderPadding = args.borderPadding or 0, shapePadding = args.padding or 0, innerPadding = 0,
      trim = args.trim or false, splitLayers = args.splitLayers or false,
      listLayers = true, listTags = true, listSlices = true,
    }
    if args.columns then params.columns = args.columns end
    if args.rows then params.rows = args.rows end
    if args.tag then params.tag = args.tag end
    app.command.ExportSpriteSheet(params)
  end)
  if src ~= sprite then pcall(function() src:close() end) end
  app.sprite = sprite
  if not okExp then error(errExp, 0) end
  return { texture = out, data = args.data }
end)

-- ---------------------------------------------------------------------------
-- Escape hatch
-- ---------------------------------------------------------------------------

def("run_lua", true, function(sprite, args)
  local code = args.code or fail("code is required")
  local env = setmetatable({ sprite = sprite, ops = M, args = args.params or {} }, { __index = _G })
  local chunk, err = load(code, "run_lua", "t", env)
  if not chunk then fail("Lua syntax error: %s", err) end
  local r = chunk()
  if type(r) == "userdata" then r = tostring(r) end
  return { result = r }
end)

-- ---------------------------------------------------------------------------
-- Fast procedural geometry & silhouette helpers (available to ops_pro & run_lua)
-- ---------------------------------------------------------------------------

-- Scanline-filled polygon: accepts points as { {x, y}, ... } or { {x=..., y=...}, ... }.
function M.fillPoly(img, pts, color)
  local n = #pts
  if n < 3 then return end
  local xs, ys = {}, {}
  local minY, maxY = img.height, -1
  for i = 1, n do
    local p = pts[i]
    local px = tonumber(p.x or p[1]) or 0
    local py = tonumber(p.y or p[2]) or 0
    xs[i], ys[i] = px, py
    local iy = math.floor(py)
    if iy < minY then minY = iy end
    if iy > maxY then maxY = math.ceil(py) end
  end
  minY = clamp(minY, 0, img.height - 1)
  maxY = clamp(maxY, 0, img.height - 1)
  for y = minY, maxY do
    local sy = y + 0.5
    local nodes = {}
    local j = n
    for i = 1, n do
      local yi, yj = ys[i], ys[j]
      if (yi < sy and yj >= sy) or (yj < sy and yi >= sy) then
        nodes[#nodes + 1] = xs[i] + (sy - yi) / (yj - yi) * (xs[j] - xs[i])
      end
      j = i
    end
    table.sort(nodes)
    for k = 1, #nodes - 1, 2 do
      local x1 = clamp(math.floor(nodes[k] + 0.5), 0, img.width - 1)
      local x2 = clamp(math.floor(nodes[k + 1] + 0.5), 0, img.width - 1)
      for x = x1, x2 do img:drawPixel(x, y, color) end
    end
  end
end

-- Tapered capsule / articulated limb segment between (x0,y0,r0) and (x1,y1,r1).
function M.drawCapsule(img, x0, y0, x1, y1, r0, r1, color)
  r0 = math.max(0.5, tonumber(r0) or 1)
  r1 = math.max(0.5, tonumber(r1) or r0)
  local dx, dy = x1 - x0, y1 - y0
  local len2 = dx * dx + dy * dy
  local maxR = math.max(r0, r1)
  local minX = clamp(math.floor(math.min(x0, x1) - maxR - 1), 0, img.width - 1)
  local maxX = clamp(math.ceil(math.max(x0, x1) + maxR + 1), 0, img.width - 1)
  local minY = clamp(math.floor(math.min(y0, y1) - maxR - 1), 0, img.height - 1)
  local maxY = clamp(math.ceil(math.max(y0, y1) + maxR + 1), 0, img.height - 1)
  for y = minY, maxY do
    for x = minX, maxX do
      local t = 0
      if len2 > 1e-6 then
        t = clamp(((x - x0) * dx + (y - y0) * dy) / len2, 0, 1)
      end
      local px, py = x0 + t * dx, y0 + t * dy
      local r = r0 + (r1 - r0) * t
      local ddx, ddy = x - px, y - py
      if ddx * ddx + ddy * ddy <= r * r then
        img:drawPixel(x, y, color)
      end
    end
  end
end

-- Fast 1-pass boolean silhouette lookup table across one or more layers at a frame.
-- Returns mask (1-based table where mask[y * W + x] = true), W, H, bounds {minX,minY,maxX,maxY}.
function M.silhouetteMask(sprite, frame, layerSpecs, excludeLayer)
  local W, H = sprite.width, sprite.height
  local mask = {}
  local minX, minY, maxX, maxY = W, H, -1, -1
  local layers = {}
  if type(layerSpecs) == "table" and #layerSpecs > 0 then
    for _, name in ipairs(layerSpecs) do
      local l = M.findLayer(sprite, name)
      if l.isGroup then
        for _, child in ipairs(imageLayers(l)) do
          if child ~= excludeLayer then layers[#layers + 1] = child end
        end
      elseif l ~= excludeLayer then
        layers[#layers + 1] = l
      end
    end
  elseif type(layerSpecs) == "string" and layerSpecs ~= "*" then
    local l = M.findLayer(sprite, layerSpecs)
    if l.isGroup then
      for _, child in ipairs(imageLayers(l)) do
        if child ~= excludeLayer then layers[#layers + 1] = child end
      end
    elseif l ~= excludeLayer then
      layers[#layers + 1] = l
    end
  else
    for _, l in ipairs(imageLayers(sprite)) do
      if l.isVisible and l ~= excludeLayer then layers[#layers + 1] = l end
    end
  end

  local isIdx = (sprite.colorMode == ColorMode.INDEXED)
  local transp = sprite.transparentColor
  for _, l in ipairs(layers) do
    local c = l:cel(frame)
    if c then
      local cimg = c.image
      local ox, oy = c.position.x, c.position.y
      local cw, ch = cimg.width, cimg.height
      for cy = 0, ch - 1 do
        local sy = oy + cy
        if sy >= 0 and sy < H then
          local rowBase = sy * W
          for cx = 0, cw - 1 do
            local sx = ox + cx
            if sx >= 0 and sx < W then
              local v = cimg:getPixel(cx, cy)
              local solid
              if isIdx then
                solid = (v ~= transp)
              elseif sprite.colorMode == ColorMode.GRAY then
                solid = (pc.grayaA(v) > 0)
              else
                solid = (pc.rgbaA(v) > 0)
              end
              if solid then
                mask[rowBase + sx] = true
                if sx < minX then minX = sx end
                if sy < minY then minY = sy end
                if sx > maxX then maxX = sx end
                if sy > maxY then maxY = sy end
              end
            end
          end
        end
      end
    end
  end
  return mask, W, H, { minX = minX, minY = minY, maxX = maxX, maxY = maxY, empty = (maxX < minX) }
end

-- Fast silhouette outline/glow expansion from a boolean mask onto an Image.
function M.outlineMask(img, mask, W, H, color, radius, connectivity, bounds)
  radius = clamp(math.floor(tonumber(radius) or 1), 1, 8)
  local is4 = (connectivity == 4)
  local x0 = bounds and not bounds.empty and clamp(bounds.minX - radius, 0, W - 1) or 0
  local x1 = bounds and not bounds.empty and clamp(bounds.maxX + radius, 0, W - 1) or (W - 1)
  local y0 = bounds and not bounds.empty and clamp(bounds.minY - radius, 0, H - 1) or 0
  local y1 = bounds and not bounds.empty and clamp(bounds.maxY + radius, 0, H - 1) or (H - 1)
  local offsets = {}
  local r2 = radius * radius
  for dy = -radius, radius do
    for dx = -radius, radius do
      if dx ~= 0 or dy ~= 0 then
        local ok = is4 and ((math.abs(dx) + math.abs(dy)) <= radius) or ((dx * dx + dy * dy) <= r2 + 0.25)
        if ok then offsets[#offsets + 1] = { dx, dy } end
      end
    end
  end
  local drawn = 0
  for y = y0, y1 do
    local rowBase = y * W
    for x = x0, x1 do
      if not mask[rowBase + x] then
        for i = 1, #offsets do
          local nx, ny = x + offsets[i][1], y + offsets[i][2]
          if nx >= 0 and nx < W and ny >= 0 and ny < H and mask[ny * W + nx] then
            img:drawPixel(x, y, color)
            drawn = drawn + 1
            break
          end
        end
      end
    end
  end
  return drawn
end

M.checkDrawable = checkDrawable
M.imageLayers = imageLayers
M.put = put
M.rgbaDist = rgbaDist
M.setPaletteColors = setPaletteColors

return M
