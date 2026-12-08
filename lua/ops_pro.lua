-- aseprite-studio-mcp: Stage 3 pro pixel-art operations.
-- Loaded onto the shared ops table M by both batch.lua (Staged) and extension.lua (Live).

return function(M)
  local def = M.def
  local fail = M.fail
  local int = M.int
  local clamp = M.clamp
  local checkDrawable = M.checkDrawable
  local imageLayers = M.imageLayers
  local layerPath = M.layerPath
  local put = M.put
  local line = M.line
  local rgbaDist = M.rgbaDist
  local isTransparent = M.isTransparent
  local setPaletteColors = M.setPaletteColors
  local pc = app.pixelColor

  -- -------------------------------------------------------------------------
  -- Math: RGB <-> HSL, Bayer ordered dithering, easing curves
  -- -------------------------------------------------------------------------

  local function round(x)
    return math.floor(x + 0.5)
  end

  local function encodeRGBA(sprite, r, g, b, a)
    r = clamp(round(r), 0, 255)
    g = clamp(round(g), 0, 255)
    b = clamp(round(b), 0, 255)
    a = clamp(round(a), 0, 255)
    if sprite.colorMode == ColorMode.INDEXED then
      if a == 0 then return sprite.transparentColor end
      return M.nearestIndex(sprite, { r = r, g = g, b = b })
    elseif sprite.colorMode == ColorMode.GRAY then
      local lum = clamp(round(0.299 * r + 0.587 * g + 0.114 * b), 0, 255)
      return pc.graya(lum, a)
    end
    return pc.rgba(r, g, b, a)
  end

  local function rgbToHsl(r, g, b)
    r, g, b = r / 255, g / 255, b / 255
    local maxC = math.max(r, g, b)
    local minC = math.min(r, g, b)
    local h, s, l = 0, 0, (maxC + minC) / 2
    if maxC ~= minC then
      local d = maxC - minC
      s = (l > 0.5) and (d / (2 - maxC - minC)) or (d / (maxC + minC))
      if maxC == r then
        h = (g - b) / d + (g < b and 6 or 0)
      elseif maxC == g then
        h = (b - r) / d + 2
      else
        h = (r - g) / d + 4
      end
      h = h * 60
    end
    return h, s, l
  end

  local function hueToRgb(p, q, t)
    if t < 0 then t = t + 1 end
    if t > 1 then t = t - 1 end
    if t < 1 / 6 then return p + (q - p) * 6 * t end
    if t < 1 / 2 then return q end
    if t < 2 / 3 then return p + (q - p) * (2 / 3 - t) * 6 end
    return p
  end

  local function hslToRgb(h, s, l)
    h = ((h % 360) + 360) % 360 / 360
    s = clamp(s, 0, 1)
    l = clamp(l, 0, 1)
    if s == 0 then
      local v = round(l * 255)
      return v, v, v
    end
    local q = l < 0.5 and (l * (1 + s)) or (l + s - l * s)
    local p = 2 * l - q
    return round(hueToRgb(p, q, h + 1 / 3) * 255),
           round(hueToRgb(p, q, h) * 255),
           round(hueToRgb(p, q, h - 1 / 3) * 255)
  end

  local BAYER = {
    checker = { size = 2, div = 2, m = { { 0, 1 }, { 1, 0 } } },
    bayer2x2 = { size = 2, div = 4, m = { { 0, 2 }, { 3, 1 } } },
    bayer4x4 = {
      size = 4, div = 16,
      m = {
        {  0,  8,  2, 10 },
        { 12,  4, 14,  6 },
        {  3, 11,  1,  9 },
        { 15,  7, 13,  5 },
      },
    },
    bayer8x8 = {
      size = 8, div = 64,
      m = {
        {  0, 32,  8, 40,  2, 34, 10, 42 },
        { 48, 16, 56, 24, 50, 18, 58, 26 },
        { 12, 44,  4, 36, 14, 46,  6, 38 },
        { 60, 28, 52, 20, 62, 30, 54, 22 },
        {  3, 35, 11, 43,  1, 33,  9, 41 },
        { 51, 19, 59, 27, 49, 17, 57, 25 },
        { 15, 47,  7, 39, 13, 45,  5, 37 },
        { 63, 31, 55, 23, 61, 29, 53, 21 },
      },
    },
  }

  local function getBayer(name)
    local key = (name or "bayer4x4"):lower()
    local b = BAYER[key]
    if not b then fail("unknown dither matrix '%s' (use checker, bayer2x2, bayer4x4, or bayer8x8)", tostring(name)) end
    return b
  end

  local function gradFactor(px, py, x0, y0, w, h, dir)
    local tx = w > 1 and ((px - x0) / (w - 1)) or 0
    local ty = h > 1 and ((py - y0) / (h - 1)) or 0
    if dir == "horizontal" then return tx
    elseif dir == "vertical" then return ty
    elseif dir == "diagonal" then return (tx + ty) * 0.5
    elseif dir == "diagonal_rev" then return ((1 - tx) + ty) * 0.5
    elseif dir == "radial" then
      local dx = (tx - 0.5) * 2
      local dy = (ty - 0.5) * 2
      return clamp(math.sqrt(dx * dx + dy * dy), 0, 1)
    end
    fail("unknown direction '%s' (use horizontal, vertical, diagonal, diagonal_rev, or radial)", tostring(dir))
  end

  local function rectBounds(sprite, args)
    local x0 = int(args.x, "x", 0)
    local y0 = int(args.y, "y", 0)
    local w = int(args.width, "width", sprite.width - x0)
    local h = int(args.height, "height", sprite.height - y0)
    if w < 1 or h < 1 then fail("region width and height must be positive (got %dx%d)", w, h) end
    return x0, y0, w, h
  end

  local function ease(kind, t)
    t = clamp(t, 0, 1)
    local k = (kind or "linear"):lower()
    if k == "linear" then return t
    elseif k == "ease_in" then return t * t
    elseif k == "ease_out" then return 1 - (1 - t) * (1 - t)
    elseif k == "ease_in_out" then return t < 0.5 and (2 * t * t) or (1 - ((-2 * t + 2) ^ 2) / 2)
    elseif k == "cubic_in" then return t * t * t
    elseif k == "cubic_out" then return 1 - ((1 - t) ^ 3)
    elseif k == "cubic_in_out" then return t < 0.5 and (4 * t * t * t) or (1 - ((-2 * t + 2) ^ 3) / 2)
    elseif k == "back" then
      local c1 = 1.70158
      local c3 = c1 + 1
      return 1 + c3 * ((t - 1) ^ 3) + c1 * ((t - 1) ^ 2)
    elseif k == "bounce" then
      local n1, d1 = 7.5625, 2.75
      if t < 1 / d1 then return n1 * t * t
      elseif t < 2 / d1 then t = t - 1.5 / d1; return n1 * t * t + 0.75
      elseif t < 2.5 / d1 then t = t - 2.25 / d1; return n1 * t * t + 0.9375
      else t = t - 2.625 / d1; return n1 * t * t + 0.984375 end
    elseif k == "elastic" then
      if t == 0 or t == 1 then return t end
      return (2 ^ (-10 * t)) * math.sin((t * 10 - 0.75) * ((2 * math.pi) / 3)) + 1
    end
    fail("unknown easing '%s'", tostring(kind))
  end

  local function targetLayers(sprite, spec)
    if spec == nil or spec == "*" then
      local out = {}
      for _, l in ipairs(imageLayers(sprite)) do
        if l.isEditable then out[#out + 1] = l end
      end
      return out
    elseif type(spec) == "table" then
      local out = {}
      for _, name in ipairs(spec) do
        local l = M.findLayer(sprite, name)
        checkDrawable(l)
        out[#out + 1] = l
      end
      return out
    end
    local l = M.findLayer(sprite, spec)
    checkDrawable(l)
    return { l }
  end

  -- -------------------------------------------------------------------------
  -- 1. Effects & Shading
  -- -------------------------------------------------------------------------

  def("adjust_hsl", true, function(sprite, args)
    local dh = tonumber(args.hue) or 0
    local ds = (tonumber(args.saturation) or 0) / 100
    local dl = (tonumber(args.lightness) or 0) / 100
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          local v = img:getPixel(px, py)
          if not isTransparent(sprite, img, v) then
            local r, g, b, a = M.pixelRGBA(sprite, v)
            local hu, sa, li = rgbToHsl(r, g, b)
            local nr, ng, nb = hslToRgb(hu + dh, clamp(sa + ds, 0, 1), clamp(li + dl, 0, 1))
            local nv = encodeRGBA(sprite, nr, ng, nb, a)
            if nv ~= v then img:drawPixel(px, py, nv); n = n + 1 end
          end
        end
      end
      return n
    end)
  end)

  def("brightness_contrast", true, function(sprite, args)
    local br = clamp(tonumber(args.brightness) or 0, -100, 100) * 2.55
    local co = clamp(tonumber(args.contrast) or 0, -100, 100) * 2.55
    local factor = (259 * (co + 255)) / (255 * (259 - co))
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          local v = img:getPixel(px, py)
          if not isTransparent(sprite, img, v) then
            local r, g, b, a = M.pixelRGBA(sprite, v)
            local nr = factor * (r + br - 128) + 128
            local ng = factor * (g + br - 128) + 128
            local nb = factor * (b + br - 128) + 128
            local nv = encodeRGBA(sprite, nr, ng, nb, a)
            if nv ~= v then img:drawPixel(px, py, nv); n = n + 1 end
          end
        end
      end
      return n
    end)
  end)

  def("invert_colors", true, function(sprite, args)
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          local v = img:getPixel(px, py)
          if not isTransparent(sprite, img, v) then
            local r, g, b, a = M.pixelRGBA(sprite, v)
            local nv = encodeRGBA(sprite, 255 - r, 255 - g, 255 - b, a)
            if nv ~= v then img:drawPixel(px, py, nv); n = n + 1 end
          end
        end
      end
      return n
    end)
  end)

  def("dither_gradient", true, function(sprite, args)
    local v1 = M.pixelValue(sprite, args.color1 or fail("color1 is required"))
    local v2 = M.pixelValue(sprite, args.color2 or fail("color2 is required"))
    local bayer = getBayer(args.matrix)
    local dir = (args.direction or "vertical"):lower()
    local mask = args.maskToSolid == true
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        local row = bayer.m[(py % bayer.size) + 1]
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          if not mask or not isTransparent(sprite, img, img:getPixel(px, py)) then
            local t = gradFactor(px, py, x0, y0, w, h, dir)
            local thresh = (row[(px % bayer.size) + 1] + 0.5) / bayer.div
            img:drawPixel(px, py, (t > thresh) and v2 or v1)
            n = n + 1
          end
        end
      end
      return n
    end)
  end)

  def("dither_pattern", true, function(sprite, args)
    local v1 = M.pixelValue(sprite, args.color1 or fail("color1 is required"))
    local v2 = M.pixelValue(sprite, args.color2 or fail("color2 is required"))
    local ratio = clamp(tonumber(args.ratio) or 0.5, 0, 1)
    local bayer = getBayer(args.matrix)
    local mask = args.maskToSolid == true
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        local row = bayer.m[(py % bayer.size) + 1]
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          if not mask or not isTransparent(sprite, img, img:getPixel(px, py)) then
            local thresh = (row[(px % bayer.size) + 1] + 0.5) / bayer.div
            img:drawPixel(px, py, (ratio > thresh) and v2 or v1)
            n = n + 1
          end
        end
      end
      return n
    end)
  end)

  def("gradient_rect", true, function(sprite, args)
    local c1 = M.toColor(args.color1 or fail("color1 is required"))
    local c2 = M.toColor(args.color2 or fail("color2 is required"))
    local dir = (args.direction or "vertical"):lower()
    local steps = args.steps and math.max(2, int(args.steps, "steps")) or nil
    local mask = args.maskToSolid == true
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          if not mask or not isTransparent(sprite, img, img:getPixel(px, py)) then
            local t = gradFactor(px, py, x0, y0, w, h, dir)
            if steps then t = math.floor(t * (steps - 1) + 0.5) / (steps - 1) end
            local r = c1.red + (c2.red - c1.red) * t
            local g = c1.green + (c2.green - c1.green) * t
            local b = c1.blue + (c2.blue - c1.blue) * t
            local a = c1.alpha + (c2.alpha - c1.alpha) * t
            img:drawPixel(px, py, encodeRGBA(sprite, r, g, b, a))
            n = n + 1
          end
        end
      end
      return n
    end)
  end)

  local CONV_PRESETS = {
    sharpen  = { k = {  0, -1,  0, -1,  5, -1,  0, -1,  0 }, div = 1, bias = 0 },
    blur     = { k = {  1,  1,  1,  1,  1,  1,  1,  1,  1 }, div = 9, bias = 0 },
    gaussian = { k = {  1,  2,  1,  2,  4,  2,  1,  2,  1 }, div = 16, bias = 0 },
    emboss   = { k = { -2, -1,  0, -1,  1,  1,  0,  1,  2 }, div = 1, bias = 128 },
    edge     = { k = { -1, -1, -1, -1,  8, -1, -1, -1, -1 }, div = 1, bias = 0 },
  }

  def("apply_convolution", true, function(sprite, args)
    local k, div, bias
    if type(args.kernel) == "table" then
      if #args.kernel ~= 9 then fail("custom kernel must contain exactly 9 numbers (3x3)") end
      k = args.kernel
      local sum = 0
      for i = 1, 9 do sum = sum + tonumber(k[i]) end
      div = tonumber(args.divisor) or (sum ~= 0 and sum or 1)
      bias = tonumber(args.bias) or 0
    else
      local presetName = (args.preset or "sharpen"):lower()
      local p = CONV_PRESETS[presetName]
      if not p then fail("unknown convolution preset '%s' (use sharpen, blur, gaussian, emboss, or edge)", presetName) end
      k = p.k
      div = tonumber(args.divisor) or p.div
      bias = tonumber(args.bias) or p.bias
    end
    if div == 0 then div = 1 end
    local preserveAlpha = args.preserveAlpha ~= false
    local x0, y0, w, h = rectBounds(sprite, args)
    return M.editLayer(sprite, args, function(img)
      local src = img:clone()
      local W, Hh = src.width, src.height
      local n = 0
      for py = math.max(0, y0), math.min(Hh - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(W - 1, x0 + w - 1) do
          local cv = src:getPixel(px, py)
          local _, _, _, ca = M.pixelRGBA(sprite, cv)
          if not preserveAlpha or ca > 0 then
            local sr, sg, sb, sa = 0, 0, 0, 0
            local ki = 1
            for ky = -1, 1 do
              local sy = clamp(py + ky, 0, Hh - 1)
              for kx = -1, 1 do
                local sx = clamp(px + kx, 0, W - 1)
                local r, g, b, a = M.pixelRGBA(sprite, src:getPixel(sx, sy))
                local wt = tonumber(k[ki])
                sr = sr + r * wt
                sg = sg + g * wt
                sb = sb + b * wt
                sa = sa + a * wt
                ki = ki + 1
              end
            end
            local na = preserveAlpha and ca or (sa / div)
            local nv = encodeRGBA(sprite, sr / div + bias, sg / div + bias, sb / div + bias, na)
            if nv ~= cv then img:drawPixel(px, py, nv); n = n + 1 end
          end
        end
      end
      return n
    end)
  end)

  -- -------------------------------------------------------------------------
  -- 2. Pro Palette (hue-shifted ramp, extract, quantize)
  -- -------------------------------------------------------------------------

  def("generate_color_ramp", true, function(sprite, args)
    local steps = clamp(int(args.steps, "steps", 5), 2, 32)
    local ramp = {}
    if args.from and args.to then
      local c1, c2 = M.toColor(args.from), M.toColor(args.to)
      local h1, s1, l1 = rgbToHsl(c1.red, c1.green, c1.blue)
      local h2, s2, l2 = rgbToHsl(c2.red, c2.green, c2.blue)
      local dh = h2 - h1
      if dh > 180 then dh = dh - 360 elseif dh < -180 then dh = dh + 360 end
      for i = 0, steps - 1 do
        local t = i / (steps - 1)
        local r, g, b = hslToRgb(h1 + dh * t, s1 + (s2 - s1) * t, l1 + (l2 - l1) * t)
        ramp[#ramp + 1] = M.hex(r, g, b, 255)
      end
    else
      local base = M.toColor(args.baseColor or fail("baseColor (or from + to) is required"))
      local bh, bs, bl = rgbToHsl(base.red, base.green, base.blue)
      local shadowShift = tonumber(args.shadowShift) or -25
      local highlightShift = tonumber(args.highlightShift) or 20
      local minL = clamp(tonumber(args.shadowLightness) or math.max(0.10, bl - 0.32), 0.02, 0.95)
      local maxL = clamp(tonumber(args.highlightLightness) or math.min(0.92, bl + 0.30), 0.05, 0.98)
      local satBoost = tonumber(args.saturationBoost) or 0.12
      local mid = (steps - 1) / 2
      for i = 0, steps - 1 do
        local h, s, l
        if i <= mid then
          local t = mid > 0 and ((mid - i) / mid) or 0 -- 0 at base, 1 at deepest shadow
          h = bh + shadowShift * t
          s = clamp(bs + satBoost * t, 0, 1)
          l = bl - (bl - minL) * t
        else
          local t = mid > 0 and ((i - mid) / mid) or 0 -- 0 at base, 1 at brightest highlight
          h = bh + highlightShift * t
          s = clamp(bs - satBoost * 0.5 * t, 0, 1)
          l = bl + (maxL - bl) * t
        end
        local r, g, b = hslToRgb(h, s, l)
        ramp[#ramp + 1] = M.hex(r, g, b, 255)
      end
    end
    local appended = false
    if args.append then
      M.handlers.add_palette_colors(sprite, { colors = ramp })
      appended = true
    end
    return { ramp = ramp, steps = #ramp, appended = appended }
  end)

  def("extract_palette", true, function(sprite, args)
    local maxColors = clamp(int(args.maxColors, "maxColors", 64), 1, 256)
    local frames = M.frameList(sprite, args.frame, "all")
    local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
    local counts = {}
    for _, f in ipairs(frames) do
      local img = M.renderRGB(sprite, f, onlyLayer)
      for y = 0, img.height - 1 do
        for x = 0, img.width - 1 do
          local v = img:getPixel(x, y)
          if pc.rgbaA(v) > 0 then
            local hx = M.hex(pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v), 255)
            counts[hx] = (counts[hx] or 0) + 1
          end
        end
      end
    end
    local entries = {}
    for hx, cnt in pairs(counts) do entries[#entries + 1] = { color = hx, count = cnt } end
    table.sort(entries, function(a, b)
      if a.count ~= b.count then return a.count > b.count end
      return a.color < b.color
    end)
    local colors = {}
    for i = 1, math.min(#entries, maxColors) do colors[i] = entries[i].color end
    local applied = false
    if args.apply and #colors > 0 then
      setPaletteColors(sprite, colors, args.keepTransparentSlot ~= false)
      applied = true
    end
    return { colors = colors, uniqueTotal = #entries, applied = applied }
  end)

  def("quantize_palette", true, function(sprite, args)
    if args.preset then
      local list = M.PRESETS[args.preset:lower()]
      if not list then fail("unknown preset '%s'", tostring(args.preset)) end
      local hexes = {}
      for i, h in ipairs(list) do hexes[i] = "#" .. h end
      setPaletteColors(sprite, hexes, true)
    elseif type(args.colors) == "table" and #args.colors > 0 then
      setPaletteColors(sprite, args.colors, true)
    end
    if sprite.colorMode ~= ColorMode.RGB then
      fail("quantize_palette requires an RGB sprite (convert with set_color_mode or draw in indexed mode)")
    end
    local ditherMode = (args.dither or "none"):lower()
    local bayer = (ditherMode ~= "none") and getBayer(ditherMode) or nil
    local strength = clamp(tonumber(args.strength) or 0.35, 0, 1) * 64
    local pal = M.palette(sprite)
    local layers = targetLayers(sprite, args.layer)
    local frames = M.frameList(sprite, args.frame, "all")
    local snapped = 0
    for _, layer in ipairs(layers) do
      for _, f in ipairs(frames) do
        if layer:cel(f) then
          local img = M.workImage(sprite, layer, f)
          local changed = 0
          for py = 0, img.height - 1 do
            local brow = bayer and bayer.m[(py % bayer.size) + 1] or nil
            for px = 0, img.width - 1 do
              local p = img:getPixel(px, py)
              local a = pc.rgbaA(p)
              if a > 0 then
                local r, g, b = pc.rgbaR(p), pc.rgbaG(p), pc.rgbaB(p)
                if brow then
                  local off = (((brow[(px % bayer.size) + 1] + 0.5) / bayer.div) - 0.5) * strength
                  r = clamp(round(r + off), 0, 255)
                  g = clamp(round(g + off), 0, 255)
                  b = clamp(round(b + off), 0, 255)
                end
                local idx = M.nearestIndex(sprite, { r = r, g = g, b = b })
                local col = pal:getColor(idx)
                local np = pc.rgba(col.red, col.green, col.blue, a)
                if np ~= p then img:drawPixel(px, py, np); changed = changed + 1 end
              end
            end
          end
          if changed > 0 then M.commitImage(sprite, layer, f, img) end
          snapped = snapped + changed
        end
      end
    end
    return { quantizedPixels = snapped, paletteSize = #pal, dither = ditherMode }
  end)

  -- -------------------------------------------------------------------------
  -- 3. Selection & Regions
  -- -------------------------------------------------------------------------

  def("erase_region", true, function(sprite, args)
    local x0, y0, w, h = rectBounds(sprite, args)
    local clearVal = M.pixelValue(sprite, "transparent")
    return M.editLayer(sprite, args, function(img)
      local n = 0
      for py = math.max(0, y0), math.min(img.height - 1, y0 + h - 1) do
        for px = math.max(0, x0), math.min(img.width - 1, x0 + w - 1) do
          if not isTransparent(sprite, img, img:getPixel(px, py)) then
            img:drawPixel(px, py, clearVal)
            n = n + 1
          end
        end
      end
      return n
    end)
  end)

  def("erase_color", true, function(sprite, args)
    return M.handlers.replace_color(sprite, {
      from = args.color or fail("color is required"),
      to = "transparent",
      tolerance = args.tolerance,
      layer = args.layer,
      frame = args.frame,
    })
  end)

  def("move_region", true, function(sprite, args)
    local x0, y0, w, h = rectBounds(sprite, args)
    local toX = args.toX ~= nil and int(args.toX, "toX") or (x0 + int(args.dx, "dx", 0))
    local toY = args.toY ~= nil and int(args.toY, "toY") or (y0 + int(args.dy, "dy", 0))
    local clearVal = M.pixelValue(sprite, "transparent")
    return M.editLayer(sprite, args, function(img)
      local buf = {}
      for sy = 0, h - 1 do
        for sx = 0, w - 1 do
          local px, py = x0 + sx, y0 + sy
          if px >= 0 and py >= 0 and px < img.width and py < img.height then
            local v = img:getPixel(px, py)
            buf[sy * w + sx] = v
            img:drawPixel(px, py, clearVal)
          end
        end
      end
      local n = 0
      for sy = 0, h - 1 do
        for sx = 0, w - 1 do
          local v = buf[sy * w + sx]
          if v ~= nil and not isTransparent(sprite, img, v) then
            n = n + put(img, toX + sx, toY + sy, v)
          end
        end
      end
      return n
    end)
  end)

  def("copy_region", true, function(sprite, args)
    local x0, y0, w, h = rectBounds(sprite, args)
    local srcLayer = M.findLayer(sprite, args.fromLayer or args.layer)
    checkDrawable(srcLayer)
    local dstLayer = M.findLayer(sprite, args.toLayer or args.fromLayer or args.layer)
    checkDrawable(dstLayer)
    local fromFrame = M.frameNumber(sprite, args.fromFrame or args.frame, 1)
    local toFrames = M.frameList(sprite, args.toFrame or fromFrame)
    local toX = args.toX ~= nil and int(args.toX, "toX") or (x0 + int(args.dx, "dx", 0))
    local toY = args.toY ~= nil and int(args.toY, "toY") or (y0 + int(args.dy, "dy", 0))
    local overwrite = args.overwrite == true

    local srcImg = M.workImage(sprite, srcLayer, fromFrame)
    local buf = {}
    for sy = 0, h - 1 do
      for sx = 0, w - 1 do
        local px, py = x0 + sx, y0 + sy
        if px >= 0 and py >= 0 and px < srcImg.width and py < srcImg.height then
          buf[sy * w + sx] = srcImg:getPixel(px, py)
        end
      end
    end

    local copied = 0
    for _, tf in ipairs(toFrames) do
      local dstImg = M.workImage(sprite, dstLayer, tf)
      for sy = 0, h - 1 do
        for sx = 0, w - 1 do
          local v = buf[sy * w + sx]
          if v ~= nil and (overwrite or not isTransparent(sprite, srcImg, v)) then
            copied = copied + put(dstImg, toX + sx, toY + sy, v)
          end
        end
      end
      M.commitImage(sprite, dstLayer, tf, dstImg)
    end
    return { copied = copied, toLayer = layerPath(dstLayer), toFrames = toFrames }
  end)

  -- -------------------------------------------------------------------------
  -- 4. Extra Shapes (polygon scanline fill + isometric box) & 5x7 Pixel Font
  -- -------------------------------------------------------------------------

  local function readPts(pts)
    local out = {}
    for i, p in ipairs(pts) do
      if p.x ~= nil then out[i] = { int(p.x, "x"), int(p.y, "y") }
      else out[i] = { int(p[1], "x"), int(p[2], "y") } end
    end
    return out
  end

  local function fillPolygon(img, pts, v)
    local minY, maxY = math.huge, -math.huge
    for _, p in ipairs(pts) do
      if p[2] < minY then minY = p[2] end
      if p[2] > maxY then maxY = p[2] end
    end
    minY = math.max(0, minY)
    maxY = math.min(img.height - 1, maxY)
    local n = 0
    local cnt = #pts
    for py = minY, maxY do
      local sy = py + 0.5
      local xs = {}
      local j = cnt
      for i = 1, cnt do
        local yi, yj = pts[i][2] + 0.5, pts[j][2] + 0.5
        if (yi > sy) ~= (yj > sy) then
          local xi, xj = pts[i][1] + 0.5, pts[j][1] + 0.5
          xs[#xs + 1] = xi + (sy - yi) * (xj - xi) / (yj - yi)
        end
        j = i
      end
      table.sort(xs)
      for i = 1, #xs - 1, 2 do
        local xStart = math.max(0, math.floor(xs[i]))
        local xEnd = math.min(img.width - 1, math.floor(xs[i + 1]))
        for px = xStart, xEnd do n = n + put(img, px, py, v) end
      end
    end
    return n
  end

  def("draw_polygon", true, function(sprite, args)
    local raw = args.points or fail("points is required (>= 3 points)")
    if #raw < 3 then fail("polygon needs at least 3 points") end
    local pts = readPts(raw)
    local v = M.pixelValue(sprite, args.color or fail("color is required"))
    local filled = args.filled ~= false
    local ov = args.outlineColor and M.pixelValue(sprite, args.outlineColor) or nil
    return M.editLayer(sprite, args, function(img)
      local n = 0
      if filled then n = n + fillPolygon(img, pts, v) end
      if not filled or ov then
        local ev = ov or v
        for i = 1, #pts do
          local a, b = pts[i], pts[(i % #pts) + 1]
          n = n + line(img, a[1], a[2], b[1], b[2], ev)
        end
      end
      return n
    end)
  end)

  def("draw_iso_box", true, function(sprite, args)
    local cx = int(args.x, "x")
    local ty = int(args.y, "y")
    local hw = math.max(2, int(args.width, "width", 16) // 2)
    local hh = math.max(1, int(args.topHeight, "topHeight", hw // 2))
    local bh = math.max(1, int(args.height, "height", 8))
    local topV = M.pixelValue(sprite, args.topColor or args.color or fail("topColor or color is required"))
    local leftV = M.pixelValue(sprite, args.leftColor or args.color or fail("leftColor or color is required"))
    local rightV = M.pixelValue(sprite, args.rightColor or args.color or fail("rightColor or color is required"))
    local outV = args.outlineColor and M.pixelValue(sprite, args.outlineColor) or nil

    local topPts = { { cx, ty }, { cx + hw, ty + hh }, { cx, ty + hh * 2 }, { cx - hw, ty + hh } }
    local leftPts = { { cx - hw, ty + hh }, { cx, ty + hh * 2 }, { cx, ty + hh * 2 + bh }, { cx - hw, ty + hh + bh } }
    local rightPts = { { cx, ty + hh * 2 }, { cx + hw, ty + hh }, { cx + hw, ty + hh + bh }, { cx, ty + hh * 2 + bh } }

    return M.editLayer(sprite, args, function(img)
      local n = 0
      n = n + fillPolygon(img, leftPts, leftV)
      n = n + fillPolygon(img, rightPts, rightV)
      n = n + fillPolygon(img, topPts, topV)
      if outV then
        for _, poly in ipairs({ leftPts, rightPts, topPts }) do
          for i = 1, #poly do
            local a, b = poly[i], poly[(i % #poly) + 1]
            n = n + line(img, a[1], a[2], b[1], b[2], outV)
          end
        end
      end
      return n
    end)
  end)

  -- Built-in crisp 5x7 pixel bitmap font (uppercase + lowercase + digits + punctuation)
  -- Each glyph is 7 rows of 5-bit integers (MSB = leftmost pixel).
  local FONT_5X7 = {
    [" "]={0,0,0,0,0,0,0},
    ["!"]={4,4,4,4,4,0,4},
    ['"']={10,10,0,0,0,0,0},
    ["#"]={10,31,10,10,31,10,0},
    ["$"]={4,15,20,14,5,30,4},
    ["%"]={24,25,2,4,8,19,3},
    ["&"]={12,18,20,8,21,18,13},
    ["'"]={4,4,8,0,0,0,0},
    ["("]={2,4,8,8,8,4,2},
    [")"]={8,4,2,2,2,4,8},
    ["*"]={0,4,21,14,21,4,0},
    ["+"]={0,4,4,31,4,4,0},
    [","]={0,0,0,0,0,4,8},
    ["-"]={0,0,0,31,0,0,0},
    ["."]={0,0,0,0,0,0,4},
    ["/"]={1,2,2,4,8,8,16},
    ["0"]={14,17,19,21,25,17,14},
    ["1"]={4,12,4,4,4,4,14},
    ["2"]={14,17,1,2,4,8,31},
    ["3"]={31,2,4,2,1,17,14},
    ["4"]={2,6,10,18,31,2,2},
    ["5"]={31,16,30,1,1,17,14},
    ["6"]={6,8,16,30,17,17,14},
    ["7"]={31,1,2,4,8,8,8},
    ["8"]={14,17,17,14,17,17,14},
    ["9"]={14,17,17,15,1,2,12},
    [":"]={0,0,4,0,0,4,0},
    [";"]={0,0,4,0,0,4,8},
    ["<"]={2,4,8,16,8,4,2},
    ["="]={0,0,31,0,31,0,0},
    [">"]={8,4,2,1,2,4,8},
    ["?"]={14,17,1,2,4,0,4},
    ["@"]={14,17,23,21,23,16,14},
    ["A"]={14,17,17,31,17,17,17},
    ["B"]={30,17,17,30,17,17,30},
    ["C"]={14,17,16,16,16,17,14},
    ["D"]={28,18,17,17,17,18,28},
    ["E"]={31,16,16,30,16,16,31},
    ["F"]={31,16,16,30,16,16,16},
    ["G"]={14,17,16,23,17,17,15},
    ["H"]={17,17,17,31,17,17,17},
    ["I"]={14,4,4,4,4,4,14},
    ["J"]={7,2,2,2,2,18,12},
    ["K"]={17,18,20,24,20,18,17},
    ["L"]={16,16,16,16,16,16,31},
    ["M"]={17,27,21,21,17,17,17},
    ["N"]={17,25,21,19,17,17,17},
    ["O"]={14,17,17,17,17,17,14},
    ["P"]={30,17,17,30,16,16,16},
    ["Q"]={14,17,17,17,21,18,13},
    ["R"]={30,17,17,30,20,18,17},
    ["S"]={15,16,16,14,1,1,30},
    ["T"]={31,4,4,4,4,4,4},
    ["U"]={17,17,17,17,17,17,14},
    ["V"]={17,17,17,17,17,10,4},
    ["W"]={17,17,17,21,21,27,17},
    ["X"]={17,17,10,4,10,17,17},
    ["Y"]={17,17,10,4,4,4,4},
    ["Z"]={31,1,2,4,8,16,31},
    ["["]={14,8,8,8,8,8,14},
    ["\\"]={16,8,8,4,2,2,1},
    ["]"]={14,2,2,2,2,2,14},
    ["^"]={4,10,17,0,0,0,0},
    ["_"]={0,0,0,0,0,0,31},
    ["`"]={8,4,2,0,0,0,0},
    ["a"]={0,0,14,1,15,17,15},
    ["b"]={16,16,22,25,17,17,30},
    ["c"]={0,0,14,16,16,17,14},
    ["d"]={1,1,13,19,17,17,15},
    ["e"]={0,0,14,17,31,16,14},
    ["f"]={6,9,8,28,8,8,8},
    ["g"]={0,0,15,17,15,1,14},
    ["h"]={16,16,22,25,17,17,17},
    ["i"]={4,0,12,4,4,4,14},
    ["j"]={2,0,6,2,2,18,12},
    ["k"]={16,16,18,20,24,20,18},
    ["l"]={12,4,4,4,4,4,14},
    ["m"]={0,0,26,21,21,17,17},
    ["n"]={0,0,22,25,17,17,17},
    ["o"]={0,0,14,17,17,17,14},
    ["p"]={0,0,30,17,30,16,16},
    ["q"]={0,0,13,19,15,1,1},
    ["r"]={0,0,22,25,16,16,16},
    ["s"]={0,0,14,16,14,1,30},
    ["t"]={8,8,28,8,8,9,6},
    ["u"]={0,0,17,17,17,19,13},
    ["v"]={0,0,17,17,17,10,4},
    ["w"]={0,0,17,17,21,21,10},
    ["x"]={0,0,17,10,4,10,17},
    ["y"]={0,0,17,17,15,1,14},
    ["z"]={0,0,31,2,4,8,31},
    ["{"]={2,4,4,8,4,4,2},
    ["|"]={4,4,4,4,4,4,4},
    ["}"]={8,4,4,2,4,4,8},
    ["~"]={0,0,8,21,2,0,0},
  }

  local function splitLines(s)
    local out = {}
    s = tostring(s):gsub("\r\n", "\n"):gsub("\r", "\n")
    local pos = 1
    while true do
      local nl = s:find("\n", pos, true)
      if not nl then out[#out + 1] = s:sub(pos); break end
      out[#out + 1] = s:sub(pos, nl - 1)
      pos = nl + 1
    end
    return out
  end

  local function measureText5x7(text, scale, spacing, lineSpacing)
    local lines = splitLines(text)
    local maxW = 0
    local widths = {}
    for i, ln in ipairs(lines) do
      local len = #ln
      local lw = len > 0 and (len * 5 * scale + (len - 1) * spacing * scale) or 0
      widths[i] = lw
      if lw > maxW then maxW = lw end
    end
    local h = #lines * 7 * scale + math.max(0, #lines - 1) * lineSpacing * scale
    return maxW, h, lines, widths
  end

  def("measure_text", false, function(sprite, args)
    local text = args.text or fail("text is required")
    local scale = clamp(int(args.scale, "scale", 1), 1, 16)
    local spacing = int(args.spacing, "spacing", 1)
    local lineSpacing = int(args.lineSpacing, "lineSpacing", 2)
    local w, h, lines = measureText5x7(text, scale, spacing, lineSpacing)
    return { width = w, height = h, lines = #lines, glyphSize = "5x7", scale = scale }
  end)

  def("draw_text", true, function(sprite, args)
    local text = args.text or fail("text is required")
    local ox, oy = int(args.x, "x", 0), int(args.y, "y", 0)
    local scale = clamp(int(args.scale, "scale", 1), 1, 16)
    local spacing = int(args.spacing, "spacing", 1)
    local lineSpacing = int(args.lineSpacing, "lineSpacing", 2)
    local align = (args.align or "left"):lower()
    local fg = M.pixelValue(sprite, args.color or "#ffffff")
    local shadow = args.shadowColor and M.pixelValue(sprite, args.shadowColor) or nil
    local outline = args.outlineColor and M.pixelValue(sprite, args.outlineColor) or nil
    local maxW, totalH, lines, widths = measureText5x7(text, scale, spacing, lineSpacing)

    local pts = {}
    for li, ln in ipairs(lines) do
      local lx = ox
      if align == "center" then lx = ox + math.floor((maxW - widths[li]) / 2)
      elseif align == "right" then lx = ox + (maxW - widths[li]) end
      local ly = oy + (li - 1) * (7 + lineSpacing) * scale
      for ci = 1, #ln do
        local ch = ln:sub(ci, ci)
        local glyph = FONT_5X7[ch] or FONT_5X7[ch:upper()] or FONT_5X7["?"]
        local gx = lx + (ci - 1) * (5 + spacing) * scale
        for row = 1, 7 do
          local bits = glyph[row]
          for col = 0, 4 do
            if ((bits >> (4 - col)) & 1) == 1 then
              for sy = 0, scale - 1 do
                for sx = 0, scale - 1 do
                  pts[#pts + 1] = { gx + col * scale + sx, ly + (row - 1) * scale + sy }
                end
              end
            end
          end
        end
      end
    end

    local res = M.editLayer(sprite, args, function(img)
      local n = 0
      if shadow then
        for _, p in ipairs(pts) do n = n + put(img, p[1] + scale, p[2] + scale, shadow) end
      end
      if outline then
        local dirs = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } }
        for _, p in ipairs(pts) do
          for _, d in ipairs(dirs) do n = n + put(img, p[1] + d[1], p[2] + d[2], outline) end
        end
      end
      for _, p in ipairs(pts) do n = n + put(img, p[1], p[2], fg) end
      return n
    end)
    res.textWidth = maxW
    res.textHeight = totalH
    return res
  end)

  -- -------------------------------------------------------------------------
  -- 5. Advanced Animation
  -- -------------------------------------------------------------------------

  def("propagate_cels", true, function(sprite, args)
    local from = M.frameNumber(sprite, args.fromFrame or args.frame, 1)
    local targets = M.frameList(sprite, args.toFrames or args.toFrame or "all")
    local layers = targetLayers(sprite, args.layers or args.layer)
    local skipExisting = args.skipExisting == true
    local copied = 0
    for _, layer in ipairs(layers) do
      local src = layer:cel(from)
      if src then
        for _, tf in ipairs(targets) do
          if tf ~= from and (not skipExisting or not layer:cel(tf)) then
            local nc = sprite:newCel(layer, tf, src.image:clone(), src.position)
            nc.opacity = src.opacity
            copied = copied + 1
          end
        end
      end
    end
    return { fromFrame = from, toFrames = targets, copiedCels = copied }
  end)

  def("duplicate_frame_range", true, function(sprite, args)
    local from = M.frameNumber(sprite, args.from)
    local to = M.frameNumber(sprite, args.to or from)
    if to < from then fail("'to' must be >= 'from'") end
    local after = args.after and M.frameNumber(sprite, args.after) or #sprite.frames
    local rev = args.reverse == true

    -- Snapshot source frames first so insertion indices never interfere
    local snaps = {}
    local allLayers = imageLayers(sprite)
    for f = from, to do
      local cels = {}
      for _, l in ipairs(allLayers) do
        local c = l:cel(f)
        if c then cels[#cels + 1] = { layer = l, img = c.image:clone(), pos = Point(c.position.x, c.position.y), opacity = c.opacity } end
      end
      snaps[#snaps + 1] = { duration = sprite.frames[f].duration, cels = cels }
    end

    local created = {}
    local n = #snaps
    for i = 1, n do
      local s = rev and snaps[n - i + 1] or snaps[i]
      local pos = after + i
      local fr = sprite:newEmptyFrame(pos)
      fr.duration = s.duration
      for _, c in ipairs(s.cels) do
        local nc = sprite:newCel(c.layer, pos, c.img, c.pos)
        nc.opacity = c.opacity
      end
      created[#created + 1] = pos
    end
    return { created = created, frameCount = #sprite.frames, reversed = rev }
  end)

  def("offset_cels", true, function(sprite, args)
    local dx, dy = int(args.dx, "dx", 0), int(args.dy, "dy", 0)
    local frames = M.frameList(sprite, args.frames or args.frame, "all")
    local layers = targetLayers(sprite, args.layers or args.layer)
    local moved = 0
    for _, layer in ipairs(layers) do
      for _, f in ipairs(frames) do
        local c = layer:cel(f)
        if c then
          c.position = Point(c.position.x + dx, c.position.y + dy)
          moved = moved + 1
        end
      end
    end
    return { moved = moved, dx = dx, dy = dy }
  end)

  def("tween_cel_position", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from)
    local to = M.frameNumber(sprite, args.to)
    if to <= from then fail("'to' must be > 'from' for tweening") end
    local baseCel = layer:cel(from)
    if not baseCel then fail("no cel at layer '%s' frame %d", layer.name, from) end
    local sx = args.startX ~= nil and int(args.startX, "startX") or baseCel.position.x
    local sy = args.startY ~= nil and int(args.startY, "startY") or baseCel.position.y
    local ex = args.endX ~= nil and int(args.endX, "endX") or (sx + int(args.dx, "dx", 0))
    local ey = args.endY ~= nil and int(args.endY, "endY") or (sy + int(args.dy, "dy", 0))
    local easing = args.easing or "linear"
    local autoCopy = args.autoCopy ~= false
    local span = to - from
    local updated = {}
    for f = from, to do
      local c = layer:cel(f)
      if not c and autoCopy then
        c = sprite:newCel(layer, f, baseCel.image:clone(), baseCel.position)
        c.opacity = baseCel.opacity
      end
      if c then
        local e = ease(easing, (f - from) / span)
        local nx, ny = round(sx + (ex - sx) * e), round(sy + (ey - sy) * e)
        c.position = Point(nx, ny)
        updated[#updated + 1] = { frame = f, x = nx, y = ny }
      end
    end
    return { layer = layerPath(layer), easing = easing, updated = updated }
  end)

  def("tween_cel_opacity", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from)
    local to = M.frameNumber(sprite, args.to)
    if to <= from then fail("'to' must be > 'from' for tweening") end
    local baseCel = layer:cel(from)
    if not baseCel then fail("no cel at layer '%s' frame %d", layer.name, from) end
    local sOp = clamp(int(args.startOpacity, "startOpacity", baseCel.opacity), 0, 255)
    local eOp = clamp(int(args.endOpacity, "endOpacity"), 0, 255)
    local easing = args.easing or "linear"
    local autoCopy = args.autoCopy ~= false
    local span = to - from
    local updated = {}
    for f = from, to do
      local c = layer:cel(f)
      if not c and autoCopy then
        c = sprite:newCel(layer, f, baseCel.image:clone(), baseCel.position)
      end
      if c then
        local e = ease(easing, (f - from) / span)
        local op = clamp(round(sOp + (eOp - sOp) * e), 0, 255)
        c.opacity = op
        updated[#updated + 1] = { frame = f, opacity = op }
      end
    end
    return { layer = layerPath(layer), easing = easing, updated = updated }
  end)

  def("oscillate_cels", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from, 1)
    local to = M.frameNumber(sprite, args.to, #sprite.frames)
    if to < from then fail("'to' must be >= 'from'") end
    local ampX = tonumber(args.ampX) or 0
    local ampY = tonumber(args.ampY) or 0
    local cycles = tonumber(args.cycles) or 1
    local phase = tonumber(args.phase) or 0
    local wave = (args.wave or "sine"):lower()
    local autoCopy = args.autoCopy ~= false
    local baseCel = layer:cel(from)
    local count = to - from + 1
    local updated = {}
    for f = from, to do
      local c = layer:cel(f)
      if not c and autoCopy and baseCel then
        c = sprite:newCel(layer, f, baseCel.image:clone(), baseCel.position)
        c.opacity = baseCel.opacity
      end
      if c then
        local u = ((f - from) / count) * cycles + phase
        local s
        if wave == "triangle" then
          local frac = u - math.floor(u)
          s = 1 - 4 * math.abs(frac - 0.5)
        else
          s = math.sin(u * 2 * math.pi)
        end
        local ox, oy = round(ampX * s), round(ampY * s)
        c.position = Point(c.position.x + ox, c.position.y + oy)
        updated[#updated + 1] = { frame = f, dx = ox, dy = oy, x = c.position.x, y = c.position.y }
      end
    end
    return { layer = layerPath(layer), wave = wave, updated = updated }
  end)

  def("ensure_layers", true, function(sprite, args)
    local frames = M.frameList(sprite, args.frames or args.frame, "all")
    local layers = targetLayers(sprite, args.layers or args.layer)
    local created = 0
    for _, layer in ipairs(layers) do
      for _, f in ipairs(frames) do
        if not layer:cel(f) then
          local empty = Image(1, 1, sprite.colorMode)
          empty:clear(sprite.colorMode == ColorMode.INDEXED and sprite.transparentColor or 0)
          sprite:newCel(layer, f, empty, Point(0, 0))
          created = created + 1
        end
      end
    end
    return { createdCels = created, layers = #layers, frames = #frames }
  end)

  -- -------------------------------------------------------------------------
  -- 6. Visual Feedback & Analysis
  -- -------------------------------------------------------------------------

  def("compare_frames", false, function(sprite, args)
    local fa = M.frameNumber(sprite, args.frameA)
    local fb = M.frameNumber(sprite, args.frameB)
    local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
    local x0, y0, w, h = rectBounds(sprite, args)
    local ia = M.renderRGB(sprite, fa, onlyLayer)
    local ib = M.renderRGB(sprite, fb, onlyLayer)
    local changed, total = 0, 0
    local minX, minY, maxX, maxY = math.huge, math.huge, -1, -1
    for py = math.max(0, y0), math.min(sprite.height - 1, y0 + h - 1) do
      for px = math.max(0, x0), math.min(sprite.width - 1, x0 + w - 1) do
        total = total + 1
        local va, vb = ia:getPixel(px, py), ib:getPixel(px, py)
        local diff = (va ~= vb) and not (pc.rgbaA(va) == 0 and pc.rgbaA(vb) == 0)
        if diff then
          changed = changed + 1
          if px < minX then minX = px end
          if py < minY then minY = py end
          if px > maxX then maxX = px end
          if py > maxY then maxY = py end
        end
      end
    end
    local pct = total > 0 and (math.floor((changed / total) * 10000 + 0.5) / 100) or 0
    local diffBounds = changed > 0 and { x = minX, y = minY, width = maxX - minX + 1, height = maxY - minY + 1 } or nil
    return {
      frameA = fa, frameB = fb, identical = (changed == 0),
      changedPixels = changed, totalPixels = total, percentChanged = pct,
      diffBounds = diffBounds,
    }
  end)

  def("get_bounds", false, function(sprite, args)
    local frames = M.frameList(sprite, args.frames or args.frame, "all")
    local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
    local out = {}
    local uMinX, uMinY, uMaxX, uMaxY = math.huge, math.huge, -1, -1
    for _, f in ipairs(frames) do
      local img = M.renderRGB(sprite, f, onlyLayer)
      local b = img:shrinkBounds()
      if b.isEmpty then
        out[#out + 1] = { frame = f, empty = true }
      else
        local rx, by = b.x + b.width - 1, b.y + b.height - 1
        out[#out + 1] = {
          frame = f, empty = false,
          x = b.x, y = b.y, width = b.width, height = b.height,
          rightX = rx, bottomY = by,
          touchesEdge = (b.x == 0 or b.y == 0 or rx == sprite.width - 1 or by == sprite.height - 1),
        }
        if b.x < uMinX then uMinX = b.x end
        if b.y < uMinY then uMinY = b.y end
        if rx > uMaxX then uMaxX = rx end
        if by > uMaxY then uMaxY = by end
      end
    end
    local unionBounds = uMaxX >= uMinX and { x = uMinX, y = uMinY, width = uMaxX - uMinX + 1, height = uMaxY - uMinY + 1 } or nil
    return { canvas = { width = sprite.width, height = sprite.height }, bounds = out, unionBounds = unionBounds }
  end)

  def("lint_sprite", false, function(sprite, args)
    local frame = M.frameNumber(sprite, args.frame, 1)
    local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
    local islandMax = int(args.islandThreshold, "islandThreshold", 4)
    local maxReport = int(args.maxReport, "maxReport", 64)
    local img = M.renderRGB(sprite, frame, onlyLayer)
    local W, Hh = img.width, img.height
    local solid = {}
    for y = 0, Hh - 1 do
      for x = 0, W - 1 do
        if pc.rgbaA(img:getPixel(x, y)) > 0 then solid[y * W + x] = true end
      end
    end

    -- Lone pixels (0 8-way neighbors) & 4-way connected components
    local lonePixels = {}
    local N8 = { {1,0},{-1,0},{0,1},{0,-1},{1,1},{-1,-1},{1,-1},{-1,1} }
    local N4 = { {1,0},{-1,0},{0,1},{0,-1} }
    for y = 0, Hh - 1 do
      for x = 0, W - 1 do
        if solid[y * W + x] then
          local nb = 0
          for _, d in ipairs(N8) do
            local nx, ny = x + d[1], y + d[2]
            if nx >= 0 and ny >= 0 and nx < W and ny < Hh and solid[ny * W + nx] then nb = nb + 1; break end
          end
          if nb == 0 and #lonePixels < maxReport then lonePixels[#lonePixels + 1] = { x = x, y = y } end
        end
      end
    end

    local visited = {}
    local islands = {}
    for y = 0, Hh - 1 do
      for x = 0, W - 1 do
        local startKey = y * W + x
        if solid[startKey] and not visited[startKey] then
          local stack = { x, y }
          visited[startKey] = true
          local cnt = 0
          local minX, minY, maxX, maxY = x, y, x, y
          while #stack > 0 do
            local cy = table.remove(stack)
            local cx = table.remove(stack)
            cnt = cnt + 1
            if cx < minX then minX = cx end
            if cy < minY then minY = cy end
            if cx > maxX then maxX = cx end
            if cy > maxY then maxY = cy end
            for _, d in ipairs(N4) do
              local nx, ny = cx + d[1], cy + d[2]
              if nx >= 0 and ny >= 0 and nx < W and ny < Hh then
                local nk = ny * W + nx
                if solid[nk] and not visited[nk] then
                  visited[nk] = true
                  stack[#stack + 1] = nx
                  stack[#stack + 1] = ny
                end
              end
            end
          end
          islands[#islands + 1] = { size = cnt, x = minX, y = minY, width = maxX - minX + 1, height = maxY - minY + 1 }
        end
      end
    end
    table.sort(islands, function(a, b) return a.size > b.size end)
    local smallIslands = {}
    for i = 2, #islands do
      if islands[i].size <= islandMax and #smallIslands < maxReport then
        smallIslands[#smallIslands + 1] = islands[i]
      end
    end

    local emptyCels = {}
    for _, l in ipairs(imageLayers(sprite)) do
      for _, c in ipairs(l.cels) do
        if c.image:isEmpty() and #emptyCels < maxReport then
          emptyCels[#emptyCels + 1] = { layer = layerPath(l), frame = c.frameNumber }
        end
      end
    end

    return {
      frame = frame,
      totalIslands = #islands,
      lonePixelCount = #lonePixels,
      lonePixels = lonePixels,
      smallDetachedIslands = smallIslands,
      emptyCels = emptyCels,
      clean = (#lonePixels == 0 and #smallIslands == 0 and #emptyCels == 0),
    }
  end)

  def("color_stats", false, function(sprite, args)
    local frame = M.frameNumber(sprite, args.frame, 1)
    local onlyLayer = args.layer and M.findLayer(sprite, args.layer) or nil
    local nearThresh = int(args.nearThreshold, "nearThreshold", 16)
    local img = M.renderRGB(sprite, frame, onlyLayer)
    local total = img.width * img.height
    local opaqueTotal, transparentCount = 0, 0
    local counts, rgbMap = {}, {}
    for y = 0, img.height - 1 do
      for x = 0, img.width - 1 do
        local v = img:getPixel(x, y)
        local a = pc.rgbaA(v)
        if a == 0 then
          transparentCount = transparentCount + 1
        else
          opaqueTotal = opaqueTotal + 1
          local r, g, b = pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v)
          local hx = M.hex(r, g, b, a)
          counts[hx] = (counts[hx] or 0) + 1
          rgbMap[hx] = { r, g, b, a }
        end
      end
    end
    local hist = {}
    for hx, cnt in pairs(counts) do
      local pct = opaqueTotal > 0 and (math.floor((cnt / opaqueTotal) * 10000 + 0.5) / 100) or 0
      hist[#hist + 1] = { color = hx, count = cnt, percent = pct }
    end
    table.sort(hist, function(a, b) return a.count > b.count end)

    local nearDups = {}
    local cap = math.min(#hist, 64)
    for i = 1, cap do
      local a = rgbMap[hist[i].color]
      for j = i + 1, cap do
        local b = rgbMap[hist[j].color]
        local d = math.max(math.abs(a[1] - b[1]), math.abs(a[2] - b[2]), math.abs(a[3] - b[3]), math.abs(a[4] - b[4]))
        if d > 0 and d <= nearThresh and #nearDups < 25 then
          nearDups[#nearDups + 1] = { a = hist[i].color, b = hist[j].color, maxChannelDiff = d }
        end
      end
    end
    return {
      frame = frame, totalPixels = total, opaquePixels = opaqueTotal, transparentPixels = transparentCount,
      uniqueColors = #hist, histogram = hist, nearDuplicates = nearDups,
    }
  end)

  def("audit_animation", false, function(sprite)
    local nFrames = #sprite.frames
    local totalMs = 0
    local minMs, maxMs = math.huge, 0
    for i = 1, nFrames do
      local ms = round(sprite.frames[i].duration * 1000)
      totalMs = totalMs + ms
      if ms < minMs then minMs = ms end
      if ms > maxMs then maxMs = ms end
    end
    local emptyFrames = {}
    for f = 1, nFrames do
      if M.renderRGB(sprite, f):isEmpty() then emptyFrames[#emptyFrames + 1] = f end
    end
    local coverage = {}
    for _, l in ipairs(imageLayers(sprite)) do
      local present, missing = {}, {}
      for f = 1, nFrames do
        local c = l:cel(f)
        if c and not c.image:isEmpty() then present[#present + 1] = f else missing[#missing + 1] = f end
      end
      coverage[#coverage + 1] = {
        layer = layerPath(l), visible = l.isVisible,
        presentCount = #present, missingCount = #missing, missingFrames = missing,
      }
    end
    local tagOverlaps = {}
    local tags = sprite.tags
    for i = 1, #tags do
      for j = i + 1, #tags do
        local a1, a2 = tags[i].fromFrame.frameNumber, tags[i].toFrame.frameNumber
        local b1, b2 = tags[j].fromFrame.frameNumber, tags[j].toFrame.frameNumber
        if a1 <= b2 and b1 <= a2 then
          tagOverlaps[#tagOverlaps + 1] = { a = tags[i].name, b = tags[j].name }
        end
      end
    end
    return {
      frameCount = nFrames, totalDurationMs = totalMs, minFrameMs = minMs, maxFrameMs = maxMs,
      emptyFrames = emptyFrames, layerCoverage = coverage, tagOverlaps = tagOverlaps,
    }
  end)

  -- -------------------------------------------------------------------------
  -- 7. Slices & 9-Patch
  -- -------------------------------------------------------------------------

  local function sliceInfo(s)
    local b = s.bounds
    local info = {
      name = s.name,
      bounds = b and { x = b.x, y = b.y, width = b.width, height = b.height } or nil,
      data = s.data,
    }
    if s.center then
      info.center = { x = s.center.x, y = s.center.y, width = s.center.width, height = s.center.height }
    end
    if s.pivot then
      info.pivot = { x = s.pivot.x, y = s.pivot.y }
    end
    return info
  end

  local function findSlice(sprite, name)
    for _, s in ipairs(sprite.slices) do
      if s.name == name then return s end
    end
    fail("slice '%s' not found", tostring(name))
  end

  local function applySliceProps(s, args)
    if args.newName then s.name = args.newName end
    if args.x ~= nil or args.y ~= nil or args.width ~= nil or args.height ~= nil then
      local cur = s.bounds or Rectangle(0, 0, 1, 1)
      local nx = int(args.x, "x", cur.x)
      local ny = int(args.y, "y", cur.y)
      local nw = int(args.width, "width", cur.width)
      local nh = int(args.height, "height", cur.height)
      if nw < 1 or nh < 1 then fail("slice width and height must be positive") end
      s.bounds = Rectangle(nx, ny, nw, nh)
    end
    if type(args.center) == "table" then
      s.center = Rectangle(
        int(args.center.x, "center.x"), int(args.center.y, "center.y"),
        int(args.center.width, "center.width"), int(args.center.height, "center.height")
      )
    elseif args.clearCenter then
      s.center = nil
    end
    if type(args.pivot) == "table" then
      s.pivot = Point(int(args.pivot.x, "pivot.x"), int(args.pivot.y, "pivot.y"))
    elseif args.clearPivot then
      s.pivot = nil
    end
    if args.color then
      local col = M.toColor(args.color)
      pcall(function() s.color = col end)
    end
    if args.data ~= nil then s.data = tostring(args.data) end
  end

  def("list_slices", false, function(sprite)
    local out = {}
    for i, s in ipairs(sprite.slices) do out[i] = sliceInfo(s) end
    return { count = #out, slices = out }
  end)

  def("add_slice", true, function(sprite, args)
    local x, y = int(args.x, "x"), int(args.y, "y")
    local w, h = int(args.width, "width"), int(args.height, "height")
    if w < 1 or h < 1 then fail("slice width and height must be positive") end
    local s = sprite:newSlice(Rectangle(x, y, w, h))
    s.name = args.name or "Slice"
    applySliceProps(s, { center = args.center, pivot = args.pivot, color = args.color, data = args.data })
    return sliceInfo(s)
  end)

  def("set_slice", true, function(sprite, args)
    local s = findSlice(sprite, args.name or fail("name is required"))
    applySliceProps(s, args)
    return sliceInfo(s)
  end)

  def("delete_slice", true, function(sprite, args)
    local s = findSlice(sprite, args.name or fail("name is required"))
    sprite:deleteSlice(s)
    return { deleted = args.name }
  end)

  -- -------------------------------------------------------------------------
  -- 8. Tilemaps & Tilesets
  -- -------------------------------------------------------------------------

  local function findTilemapLayer(sprite, ref)
    local l = M.findLayer(sprite, ref)
    if not l.isTilemap then fail("layer '%s' is not a tilemap layer", l.name) end
    return l
  end

  def("create_tilemap_layer", true, function(sprite, args)
    local tw = clamp(int(args.tileWidth, "tileWidth", 16), 1, 512)
    local th = clamp(int(args.tileHeight, "tileHeight", 16), 1, 512)
    local name = args.name or "Tilemap"
    app.sprite = sprite
    app.command.NewLayer { name = name, tilemap = true, gridBounds = Rectangle(0, 0, tw, th) }
    local layer = app.layer
    if not layer or not layer.isTilemap then
      fail("failed to create tilemap layer '%s'", name)
    end
    local ts = layer.tileset
    return {
      name = layer.name, path = layerPath(layer),
      tileWidth = ts.grid.tileSize.width, tileHeight = ts.grid.tileSize.height,
      tileCount = #ts,
    }
  end)

  def("get_tilemap_info", false, function(sprite, args)
    local l = findTilemapLayer(sprite, args.layer)
    local ts = l.tileset
    local tw, th = ts.grid.tileSize.width, ts.grid.tileSize.height
    local frame = M.frameNumber(sprite, args.frame, 1)
    local cel = l:cel(frame)
    local cols = math.ceil(sprite.width / tw)
    local rows = math.ceil(sprite.height / th)
    return {
      layer = layerPath(l), tileWidth = tw, tileHeight = th,
      tileCount = #ts, canvasCols = cols, canvasRows = rows,
      hasCel = cel ~= nil,
      celCols = cel and cel.image.width or 0,
      celRows = cel and cel.image.height or 0,
    }
  end)

  def("add_tile", true, function(sprite, args)
    local l = findTilemapLayer(sprite, args.layer)
    local ts = l.tileset
    local count = clamp(int(args.count, "count", 1), 1, 256)
    local indices = {}
    for _ = 1, count do
      local t = sprite:newTile(ts)
      indices[#indices + 1] = t.index
    end
    return { layer = layerPath(l), createdIndices = indices, tileCount = #ts }
  end)

  def("draw_tile", true, function(sprite, args)
    local l = findTilemapLayer(sprite, args.layer)
    local ts = l.tileset
    local tw, th = ts.grid.tileSize.width, ts.grid.tileSize.height
    local idx = int(args.tileIndex, "tileIndex")
    if idx < 1 then fail("tileIndex must be >= 1 (index 0 is the reserved empty tile)") end
    while #ts <= idx do sprite:newTile(ts) end
    local tile = ts:tile(idx)
    local img = tile.image:clone()
    local drawn = 0
    if type(args.rows) == "table" then
      local legend = args.legend or fail("legend is required when drawing tile with rows")
      local values = {}
      for ch, color in pairs(legend) do
        if #ch ~= 1 then fail("legend keys must be single characters") end
        values[ch] = M.pixelValue(sprite, color)
      end
      local skip = args.skipChar
      if skip == nil and values["."] == nil then skip = "." end
      local skipSpace = (values[" "] == nil)
      local ox, oy = int(args.x, "x", 0), int(args.y, "y", 0)
      for ry, row in ipairs(args.rows) do
        for rx = 1, #row do
          local ch = row:sub(rx, rx)
          if ch ~= skip and not (skipSpace and ch == " ") then
            local v = values[ch]
            if v == nil then fail("character '%s' in row %d is not in the legend", ch, ry) end
            drawn = drawn + put(img, ox + rx - 1, oy + ry - 1, v)
          end
        end
      end
    elseif type(args.pixels) == "table" then
      local defCol = args.color and M.pixelValue(sprite, args.color) or nil
      for _, p in ipairs(args.pixels) do
        local c = p.color ~= nil and M.pixelValue(sprite, p.color) or defCol
        if c == nil then fail("pixel missing color") end
        drawn = drawn + put(img, int(p.x, "x"), int(p.y, "y"), c)
      end
    else
      fail("draw_tile requires 'rows' + 'legend' or 'pixels'")
    end
    tile.image = img
    return { layer = layerPath(l), tileIndex = idx, tileWidth = tw, tileHeight = th, changed = drawn }
  end)

  local function ensureTilemapImage(sprite, layer, frame, minCols, minRows)
    local ts = layer.tileset
    local tw, th = ts.grid.tileSize.width, ts.grid.tileSize.height
    local cols = math.max(minCols, math.ceil(sprite.width / tw))
    local rows = math.max(minRows, math.ceil(sprite.height / th))
    local cel = layer:cel(frame)
    local img = Image(cols, rows, ColorMode.TILEMAP)
    img:clear(0)
    if cel then
      local ox = math.floor(cel.position.x / tw)
      local oy = math.floor(cel.position.y / th)
      for y = 0, cel.image.height - 1 do
        for x = 0, cel.image.width - 1 do
          local dx, dy = x + ox, y + oy
          if dx >= 0 and dy >= 0 and dx < cols and dy < rows then
            img:drawPixel(dx, dy, cel.image:getPixel(x, y))
          end
        end
      end
    end
    return img, cel
  end

  def("set_tiles", true, function(sprite, args)
    local l = findTilemapLayer(sprite, args.layer)
    local ts = l.tileset
    local frame = M.frameNumber(sprite, args.frame, 1)
    local writes = {}
    local maxC, maxR = 1, 1
    if type(args.grid) == "table" then
      local ox, oy = int(args.col, "col", 0), int(args.row, "row", 0)
      for r, row in ipairs(args.grid) do
        for c, tid in ipairs(row) do
          local tc, tr = ox + c - 1, oy + r - 1
          writes[#writes + 1] = { col = tc, row = tr, tile = int(tid, "tile"), flags = 0 }
          if tc + 1 > maxC then maxC = tc + 1 end
          if tr + 1 > maxR then maxR = tr + 1 end
        end
      end
    elseif type(args.tiles) == "table" then
      for _, t in ipairs(args.tiles) do
        local tc, tr = int(t.col, "col"), int(t.row, "row")
        local flags = 0
        if t.flipX then flags = flags | pc.TILE_XFLIP end
        if t.flipY then flags = flags | pc.TILE_YFLIP end
        if t.flipD then flags = flags | pc.TILE_DFLIP end
        writes[#writes + 1] = { col = tc, row = tr, tile = int(t.tile, "tile"), flags = flags }
        if tc + 1 > maxC then maxC = tc + 1 end
        if tr + 1 > maxR then maxR = tr + 1 end
      end
    else
      fail("set_tiles requires 'tiles' array or 2D 'grid'")
    end

    local img, cel = ensureTilemapImage(sprite, l, frame, maxC, maxR)
    for _, w in ipairs(writes) do
      if w.col < 0 or w.row < 0 then fail("tile coordinates must be >= 0") end
      if w.tile < 0 or w.tile >= #ts then fail("tile index %d out of range (0-%d)", w.tile, #ts - 1) end
      img:drawPixel(w.col, w.row, pc.tile(w.tile, w.flags))
    end
    if cel then
      cel.image = img
      cel.position = Point(0, 0)
    else
      sprite:newCel(l, frame, img, Point(0, 0))
    end
    return { layer = layerPath(l), frame = frame, placed = #writes }
  end)

  def("get_tile", false, function(sprite, args)
    local l = findTilemapLayer(sprite, args.layer)
    local frame = M.frameNumber(sprite, args.frame, 1)
    local col, row = int(args.col, "col"), int(args.row, "row")
    local cel = l:cel(frame)
    if not cel then return { col = col, row = row, tile = 0, flipX = false, flipY = false, flipD = false } end
    local tw, th = l.tileset.grid.tileSize.width, l.tileset.grid.tileSize.height
    local lx = col - math.floor(cel.position.x / tw)
    local ly = row - math.floor(cel.position.y / th)
    if lx < 0 or ly < 0 or lx >= cel.image.width or ly >= cel.image.height then
      return { col = col, row = row, tile = 0, flipX = false, flipY = false, flipD = false }
    end
    local raw = cel.image:getPixel(lx, ly)
    local flags = pc.tileF(raw)
    return {
      col = col, row = row, tile = pc.tileI(raw),
      flipX = (flags & pc.TILE_XFLIP) ~= 0,
      flipY = (flags & pc.TILE_YFLIP) ~= 0,
      flipD = (flags & pc.TILE_DFLIP) ~= 0,
    }
  end)

  -- -------------------------------------------------------------------------
  -- 9. Per-Layer Export & Image / Cross-Sprite Import
  -- -------------------------------------------------------------------------

  def("export_layers", false, function(sprite, args)
    local dir = args.output or fail("output directory is required")
    local prefix = args.prefix or ""
    local scale = clamp(int(args.scale, "scale", 1), 1, 32)
    local frames = M.frameList(sprite, args.frame, 1)
    local includeHidden = args.includeHidden == true
    local files = {}
    for _, l in ipairs(imageLayers(sprite)) do
      if includeHidden or l.isVisible then
        local safe = layerPath(l):gsub("[^%w%-%_]", "_")
        for _, f in ipairs(frames) do
          local img = M.renderRGB(sprite, f, l)
          if scale > 1 then img:resize(img.width * scale, img.height * scale) end
          local fn
          if #frames > 1 then
            fn = string.format("%s/%s%s_%03d.png", dir:gsub("[/\\]+$", ""), prefix, safe, f)
          else
            fn = string.format("%s/%s%s.png", dir:gsub("[/\\]+$", ""), prefix, safe)
          end
          img:saveAs(fn)
          files[#files + 1] = { layer = layerPath(l), frame = f, file = fn }
        end
      end
    end
    return { exported = #files, files = files, scale = scale }
  end)

  def("import_image", true, function(sprite, args)
    local srcPath = args.sourceFile or fail("sourceFile is required")
    if not app.fs.isFile(srcPath) then fail("image file not found: %s", srcPath) end
    local frame = M.frameNumber(sprite, args.frame, 1)
    local ox, oy = int(args.x, "x", 0), int(args.y, "y", 0)
    local loaded = Image { fromFile = srcPath }
    if not loaded then fail("could not decode image: %s", srcPath) end
    if loaded.colorMode == ColorMode.INDEXED and sprite.colorMode ~= ColorMode.INDEXED then
      local tmpSp = app.open(srcPath)
      if tmpSp then
        local okR, rgbImg = pcall(M.renderRGB, tmpSp, 1)
        pcall(function() tmpSp:close() end)
        app.sprite = sprite
        if okR and rgbImg then loaded = rgbImg end
      end
    end
    local layer
    if args.layer then
      local okFound, existing = pcall(M.findLayer, sprite, args.layer)
      if okFound then
        checkDrawable(existing)
        layer = existing
      else
        layer = sprite:newLayer()
        layer.name = args.layer
      end
    else
      layer = sprite:newLayer()
      layer.name = args.name or app.fs.fileTitle(srcPath)
    end
    if args.resizeCanvas then
      local nw = math.max(sprite.width, ox + loaded.width)
      local nh = math.max(sprite.height, oy + loaded.height)
      if nw > sprite.width or nh > sprite.height then sprite:crop(0, 0, nw, nh) end
    end
    local img = M.workImage(sprite, layer, frame)
    if loaded.colorMode == sprite.colorMode then
      img:drawImage(loaded, Point(ox, oy))
    else
      for py = 0, loaded.height - 1 do
        for px = 0, loaded.width - 1 do
          local v = loaded:getPixel(px, py)
          local r, g, b, a
          if loaded.colorMode == ColorMode.RGB then
            r, g, b, a = pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v), pc.rgbaA(v)
          elseif loaded.colorMode == ColorMode.GRAY then
            local gv = pc.grayaV(v); r, g, b, a = gv, gv, gv, pc.grayaA(v)
          else
            r, g, b, a = M.pixelRGBA(sprite, v, loaded.colorMode)
          end
          if a > 0 then put(img, ox + px, oy + py, encodeRGBA(sprite, r, g, b, a)) end
        end
      end
    end
    M.commitImage(sprite, layer, frame, img)
    return { layer = layerPath(layer), frame = frame, width = loaded.width, height = loaded.height, x = ox, y = oy }
  end)

  def("copy_layers_from", true, function(sprite, args)
    local srcPath = args.sourceFile or fail("sourceFile is required")
    if not app.fs.isFile(srcPath) then fail("source sprite not found: %s", srcPath) end
    local src = app.open(srcPath)
    if not src then fail("could not open source sprite: %s", srcPath) end
    local copied = {}
    local okCopy, errCopy = pcall(function()
      local wanted = {}
      if type(args.layers) == "table" and #args.layers > 0 then
        for _, name in ipairs(args.layers) do
          local l = M.findLayer(src, name)
          if l.isGroup or l.isTilemap then fail("only image layers can be copied across sprites ('%s')", name) end
          wanted[#wanted + 1] = l
        end
      else
        wanted = imageLayers(src)
      end
      local prefix = args.prefix or ""
      local maxFrames = #src.frames
      if args.expandFrames and maxFrames > #sprite.frames then
        for _ = #sprite.frames + 1, maxFrames do sprite:newEmptyFrame(#sprite.frames + 1) end
      end
      for _, sl in ipairs(wanted) do
        local dl = sprite:newLayer()
        dl.name = prefix .. sl.name
        dl.opacity = sl.opacity
        dl.blendMode = sl.blendMode
        dl.isVisible = sl.isVisible
        local celsCopied = 0
        for _, c in ipairs(sl.cels) do
          if c.frameNumber <= #sprite.frames then
            if src.colorMode == sprite.colorMode then
              local nc = sprite:newCel(dl, c.frameNumber, c.image:clone(), c.position)
              nc.opacity = c.opacity
            else
              local rendered = M.renderRGB(src, c.frameNumber, sl)
              local dst = Image(sprite.spec)
              dst:clear(sprite.colorMode == ColorMode.INDEXED and sprite.transparentColor or 0)
              for py = 0, math.min(rendered.height, dst.height) - 1 do
                for px = 0, math.min(rendered.width, dst.width) - 1 do
                  local v = rendered:getPixel(px, py)
                  local a = pc.rgbaA(v)
                  if a > 0 then dst:drawPixel(px, py, encodeRGBA(sprite, pc.rgbaR(v), pc.rgbaG(v), pc.rgbaB(v), a)) end
                end
              end
              M.commitImage(sprite, dl, c.frameNumber, dst)
              local nc = dl:cel(c.frameNumber)
              if nc then nc.opacity = c.opacity end
            end
            celsCopied = celsCopied + 1
          end
        end
        copied[#copied + 1] = { name = dl.name, cels = celsCopied }
      end
    end)
    pcall(function() src:close() end)
    app.sprite = sprite
    if not okCopy then error(errCopy, 0) end
    return { sourceFile = srcPath, copied = copied }
  end)

  -- -------------------------------------------------------------------------
  -- 10. Stage 4 — Combat VFX, Organic Motion & Batch Export Pack
  -- -------------------------------------------------------------------------

  local function solidBounds(img, sprite)
    local minX, minY, maxX, maxY = img.width, img.height, -1, -1
    local isIdx = (sprite.colorMode == ColorMode.INDEXED)
    local transp = sprite.transparentColor
    for y = 0, img.height - 1 do
      for x = 0, img.width - 1 do
        local v = img:getPixel(x, y)
        local solid = isIdx and (v ~= transp)
          or (sprite.colorMode == ColorMode.GRAY and pc.grayaA(v) > 0)
          or (not isIdx and sprite.colorMode ~= ColorMode.GRAY and pc.rgbaA(v) > 0)
        if solid then
          if x < minX then minX = x end
          if y < minY then minY = y end
          if x > maxX then maxX = x end
          if y > maxY then maxY = y end
        end
      end
    end
    return minX, minY, maxX, maxY
  end

  local function isSolidPixel(v, sprite)
    if sprite.colorMode == ColorMode.INDEXED then return v ~= sprite.transparentColor end
    if sprite.colorMode == ColorMode.GRAY then return pc.grayaA(v) > 0 end
    return pc.rgbaA(v) > 0
  end

  local function findOrCreateLayer(sprite, name)
    for _, l in ipairs(imageLayers(sprite)) do
      if l.name == name or layerPath(l) == name then return l, false end
    end
    local l = sprite:newLayer()
    l.name = name
    return l, true
  end

  def("hit_flash", true, function(sprite, args)
    local layers = targetLayers(sprite, args.layers or args.layer)
    local frames = M.frameList(sprite, args.frame or args.frames, 1)
    local fc = M.parseColor(args.color or "#ffffff")
    local mix = clamp(tonumber(args.mix) or 1.0, 0, 1)
    local x0, y0, w, h = rectBounds(sprite, args)
    local x1 = math.min(sprite.width - 1, x0 + w - 1)
    local y1 = math.min(sprite.height - 1, y0 + h - 1)
    local affected = 0
    for _, layer in ipairs(layers) do
      for _, f in ipairs(frames) do
        local img = M.workImage(sprite, layer, f)
        local changed = 0
        for y = y0, y1 do
          for x = x0, x1 do
            local v = img:getPixel(x, y)
            if isSolidPixel(v, sprite) then
              local r, g, b, a = M.pixelRGBA(sprite, v, sprite.colorMode)
              local nr = r + (fc.r - r) * mix
              local ng = g + (fc.g - g) * mix
              local nb = b + (fc.b - b) * mix
              img:drawPixel(x, y, encodeRGBA(sprite, nr, ng, nb, a))
              changed = changed + 1
            end
          end
        end
        if changed > 0 then
          M.commitImage(sprite, layer, f, img)
          affected = affected + changed
        end
      end
    end
    return { layers = #layers, frames = #frames, mix = mix, pixelsAffected = affected }
  end)

  def("silhouette_aura", true, function(sprite, args)
    local targetName = args.targetLayer or args.layer or fail("targetLayer is required for silhouette_aura")
    local dstLayer, created = findOrCreateLayer(sprite, targetName)
    checkDrawable(dstLayer)
    local frames = M.frameList(sprite, args.frame or args.frames, 1)
    local thickness = clamp(int(args.thickness, "thickness", 2), 1, 8)
    local conn = (tonumber(args.connectivity) == 4) and 4 or 8
    local innerVal = M.pixelValue(sprite, args.color or "#59e0f0")
    local outerVal = args.outerColor and M.pixelValue(sprite, args.outerColor) or nil
    local clearTarget = args.clearTarget == true
    local transp = (sprite.colorMode == ColorMode.INDEXED) and sprite.transparentColor or 0
    local totalDrawn = 0
    for _, f in ipairs(frames) do
      local mask, W, H, bounds = M.silhouetteMask(sprite, f, args.sourceLayers, dstLayer)
      local dstImg
      if clearTarget then
        dstImg = Image(sprite.spec)
        dstImg:clear(transp)
      else
        dstImg = M.workImage(sprite, dstLayer, f)
      end
      if not bounds.empty then
        if outerVal and thickness > 1 then
          totalDrawn = totalDrawn + M.outlineMask(dstImg, mask, W, H, outerVal, thickness, conn, bounds)
          local innerR = math.max(1, math.floor(thickness / 2))
          totalDrawn = totalDrawn + M.outlineMask(dstImg, mask, W, H, innerVal, innerR, conn, bounds)
        else
          totalDrawn = totalDrawn + M.outlineMask(dstImg, mask, W, H, innerVal, thickness, conn, bounds)
        end
      end
      M.commitImage(sprite, dstLayer, f, dstImg)
    end
    return {
      targetLayer = layerPath(dstLayer),
      createdLayer = created,
      frames = #frames,
      thickness = thickness,
      pixelsDrawn = totalDrawn,
    }
  end)

  def("tween_cel_rotation", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from or args.frame, 1)
    local to = M.frameNumber(sprite, args.to or args.from or args.frame, #sprite.frames)
    if to < from then fail("'to' must be >= 'from'") end
    local startAngle = tonumber(args.startAngle) or 0
    local endAngle = tonumber(args.endAngle)
    if endAngle == nil then fail("endAngle (degrees) is required for tween_rotation") end
    local easing = args.easing or "linear"
    local autoCopy = args.autoCopy ~= false
    local baseImg = M.workImage(sprite, layer, from)
    local bMinX, bMinY, bMaxX, bMaxY = solidBounds(baseImg, sprite)
    if bMaxX < bMinX then fail("source layer '%s' is empty on frame %d", layerPath(layer), from) end
    local px = tonumber(args.pivotX) or ((bMinX + bMaxX) * 0.5)
    local py = tonumber(args.pivotY) or ((bMinY + bMaxY) * 0.5)
    local transp = (sprite.colorMode == ColorMode.INDEXED) and sprite.transparentColor or 0
    local W, H = sprite.width, sprite.height
    local updated = {}
    for f = from, to do
      local t = (to == from) and 1 or ((f - from) / (to - from))
      local e = ease(easing, t)
      local deg = startAngle + (endAngle - startAngle) * e
      local rad = deg * math.pi / 180
      local cosA, sinA = math.cos(rad), math.sin(rad)
      local src = autoCopy and baseImg or M.workImage(sprite, layer, f)
      local dst = Image(sprite.spec)
      dst:clear(transp)
      for y = 0, H - 1 do
        local dy = y - py
        for x = 0, W - 1 do
          local dx = x - px
          local sx = round(px + dx * cosA + dy * sinA)
          local sy = round(py - dx * sinA + dy * cosA)
          if sx >= 0 and sx < W and sy >= 0 and sy < H then
            local v = src:getPixel(sx, sy)
            if isSolidPixel(v, sprite) then dst:drawPixel(x, y, v) end
          end
        end
      end
      M.commitImage(sprite, layer, f, dst)
      updated[#updated + 1] = { frame = f, angle = math.floor(deg * 100 + 0.5) / 100 }
    end
    return { layer = layerPath(layer), pivotX = px, pivotY = py, easing = easing, updated = updated }
  end)

  def("squash_stretch_cels", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from or args.frame, 1)
    local to = M.frameNumber(sprite, args.to or args.from or args.frame, from)
    if to < from then fail("'to' must be >= 'from'") end
    local sX0 = tonumber(args.startScaleX) or 1.0
    local sY0 = tonumber(args.startScaleY) or 1.0
    local sX1 = tonumber(args.endScaleX or args.scaleX) or 1.0
    local sY1 = tonumber(args.endScaleY or args.scaleY) or 1.0
    if sX0 <= 0.05 or sY0 <= 0.05 or sX1 <= 0.05 or sY1 <= 0.05 then
      fail("scaleX/scaleY must be > 0.05")
    end
    local easing = args.easing or "linear"
    local autoCopy = args.autoCopy ~= false
    local baseImg = M.workImage(sprite, layer, from)
    local bMinX, bMinY, bMaxX, bMaxY = solidBounds(baseImg, sprite)
    if bMaxX < bMinX then fail("source layer '%s' is empty on frame %d", layerPath(layer), from) end
    -- Default pivot: bottom-center for natural grounded squash & stretch
    local px = tonumber(args.pivotX) or ((bMinX + bMaxX) * 0.5)
    local py = tonumber(args.pivotY) or bMaxY
    local transp = (sprite.colorMode == ColorMode.INDEXED) and sprite.transparentColor or 0
    local W, H = sprite.width, sprite.height
    local updated = {}
    for f = from, to do
      local t = (to == from) and 1 or ((f - from) / (to - from))
      local e = ease(easing, t)
      local sxScale = sX0 + (sX1 - sX0) * e
      local syScale = sY0 + (sY1 - sY0) * e
      local src = autoCopy and baseImg or M.workImage(sprite, layer, f)
      local dst = Image(sprite.spec)
      dst:clear(transp)
      for y = 0, H - 1 do
        local sy = round(py + (y - py) / syScale)
        if sy >= 0 and sy < H then
          for x = 0, W - 1 do
            local sx = round(px + (x - px) / sxScale)
            if sx >= 0 and sx < W then
              local v = src:getPixel(sx, sy)
              if isSolidPixel(v, sprite) then dst:drawPixel(x, y, v) end
            end
          end
        end
      end
      M.commitImage(sprite, layer, f, dst)
      updated[#updated + 1] = {
        frame = f,
        scaleX = math.floor(sxScale * 1000 + 0.5) / 1000,
        scaleY = math.floor(syScale * 1000 + 0.5) / 1000,
      }
    end
    return { layer = layerPath(layer), pivotX = px, pivotY = py, easing = easing, updated = updated }
  end)

  def("wave_deform_cels", true, function(sprite, args)
    local layer = M.findLayer(sprite, args.layer)
    checkDrawable(layer)
    local from = M.frameNumber(sprite, args.from or args.frame, 1)
    local to = M.frameNumber(sprite, args.to or args.from or args.frame, #sprite.frames)
    if to < from then fail("'to' must be >= 'from'") end
    local axis = (args.axis or "x"):lower()
    if axis ~= "x" and axis ~= "y" then fail("axis must be 'x' or 'y'") end
    local amplitude = tonumber(args.amplitude) or 3
    local wavelength = math.max(2, tonumber(args.wavelength) or 24)
    local cycles = tonumber(args.cycles) or 1
    local phase0 = tonumber(args.phase) or 0
    local anchor = (args.anchor or "start"):lower()
    if anchor ~= "start" and anchor ~= "end" and anchor ~= "none" then
      fail("anchor must be 'start', 'end', or 'none'")
    end
    local autoCopy = args.autoCopy ~= false
    local baseImg = M.workImage(sprite, layer, from)
    local bMinX, bMinY, bMaxX, bMaxY = solidBounds(baseImg, sprite)
    if bMaxX < bMinX then fail("source layer '%s' is empty on frame %d", layerPath(layer), from) end
    local spanX = math.max(1, bMaxX - bMinX)
    local spanY = math.max(1, bMaxY - bMinY)
    local transp = (sprite.colorMode == ColorMode.INDEXED) and sprite.transparentColor or 0
    local W, H = sprite.width, sprite.height
    local count = to - from + 1
    local updated = {}
    for f = from, to do
      local tPhase = ((f - from) / count) * cycles + phase0
      local src = autoCopy and baseImg or M.workImage(sprite, layer, f)
      local dst = Image(sprite.spec)
      dst:clear(transp)
      if axis == "x" then
        for x = 0, W - 1 do
          local u = clamp((x - bMinX) / spanX, 0, 1)
          local pin = (anchor == "start") and u or ((anchor == "end") and (1 - u) or 1)
          local shift = round(amplitude * pin * math.sin(((x - bMinX) / wavelength - tPhase) * 2 * math.pi))
          for y = 0, H - 1 do
            local sy = y - shift
            if sy >= 0 and sy < H then
              local v = src:getPixel(x, sy)
              if isSolidPixel(v, sprite) then dst:drawPixel(x, y, v) end
            end
          end
        end
      else
        for y = 0, H - 1 do
          local u = clamp((y - bMinY) / spanY, 0, 1)
          local pin = (anchor == "start") and u or ((anchor == "end") and (1 - u) or 1)
          local shift = round(amplitude * pin * math.sin(((y - bMinY) / wavelength - tPhase) * 2 * math.pi))
          for x = 0, W - 1 do
            local sx = x - shift
            if sx >= 0 and sx < W then
              local v = src:getPixel(sx, y)
              if isSolidPixel(v, sprite) then dst:drawPixel(x, y, v) end
            end
          end
        end
      end
      M.commitImage(sprite, layer, f, dst)
      updated[#updated + 1] = { frame = f, phase = math.floor(tPhase * 1000 + 0.5) / 1000 }
    end
    return { layer = layerPath(layer), axis = axis, anchor = anchor, amplitude = amplitude, updated = updated }
  end)

  def("smear_trail_cels", true, function(sprite, args)
    local srcName = args.sourceLayer or args.layer or fail("sourceLayer is required for smear_trail")
    local dstName = args.targetLayer or fail("targetLayer is required for smear_trail")
    local srcLayer = M.findLayer(sprite, srcName)
    checkDrawable(srcLayer)
    local dstLayer, created = findOrCreateLayer(sprite, dstName)
    checkDrawable(dstLayer)
    local from = M.frameNumber(sprite, args.from or args.frame, 1)
    local to = M.frameNumber(sprite, args.to or args.from or args.frame, #sprite.frames)
    if to < from then fail("'to' must be >= 'from'") end
    local steps = clamp(int(args.steps, "steps", 3), 1, 8)
    local overrideColor = args.color and M.parseColor(args.color) or nil
    local overrideVal = args.color and M.pixelValue(sprite, args.color) or nil
    local fadeAlpha = args.fadeAlpha ~= false
    local excludeCurrent = args.excludeCurrent ~= false
    local clearTarget = args.clearTarget == true
    local manualDx = args.dx and tonumber(args.dx) or nil
    local manualDy = args.dy and tonumber(args.dy) or nil
    local transp = (sprite.colorMode == ColorMode.INDEXED) and sprite.transparentColor or 0
    local W, H = sprite.width, sprite.height

    local function centroid(img)
      local sx, sy, cnt = 0, 0, 0
      for y = 0, H - 1 do
        for x = 0, W - 1 do
          if isSolidPixel(img:getPixel(x, y), sprite) then
            sx = sx + x
            sy = sy + y
            cnt = cnt + 1
          end
        end
      end
      if cnt == 0 then return nil, nil end
      return sx / cnt, sy / cnt
    end

    local updated = {}
    for f = from, to do
      local curImg = M.workImage(sprite, srcLayer, f)
      local vx, vy = manualDx, manualDy
      if vx == nil or vy == nil then
        if f > 1 then
          local prevImg = M.workImage(sprite, srcLayer, f - 1)
          local cx1, cy1 = centroid(prevImg)
          local cx2, cy2 = centroid(curImg)
          if cx1 and cx2 then
            vx = vx or (cx2 - cx1)
            vy = vy or (cy2 - cy1)
          end
        end
      end
      vx = vx or 0
      vy = vy or 0
      local dstImg
      if clearTarget then
        dstImg = Image(sprite.spec)
        dstImg:clear(transp)
      else
        dstImg = M.workImage(sprite, dstLayer, f)
      end
      local drawn = 0
      if math.abs(vx) >= 0.5 or math.abs(vy) >= 0.5 then
        local minX, minY, maxX, maxY = solidBounds(curImg, sprite)
        if maxX >= minX then
          for s = steps, 1, -1 do
            local frac = s / (steps + 1)
            local ox = round(-vx * frac)
            local oy = round(-vy * frac)
            local alphaMul = fadeAlpha and (1 - frac * 0.72) or 1.0
            for y = minY, maxY do
              local dy = y + oy
              if dy >= 0 and dy < H then
                for x = minX, maxX do
                  local dx = x + ox
                  if dx >= 0 and dx < W then
                    local v = curImg:getPixel(x, y)
                    if isSolidPixel(v, sprite) then
                      if not (excludeCurrent and isSolidPixel(curImg:getPixel(dx, dy), sprite)) then
                        if sprite.colorMode == ColorMode.RGB then
                          local r, g, b, a
                          if overrideColor then
                            r, g, b, a = overrideColor.r, overrideColor.g, overrideColor.b, overrideColor.a or 255
                          else
                            r, g, b, a = M.pixelRGBA(sprite, v, sprite.colorMode)
                          end
                          local na = clamp(round(a * alphaMul), 24, 255)
                          dstImg:drawPixel(dx, dy, pc.rgba(r, g, b, na))
                        else
                          dstImg:drawPixel(dx, dy, overrideVal or v)
                        end
                        drawn = drawn + 1
                      end
                    end
                  end
                end
              end
            end
          end
        end
      end
      M.commitImage(sprite, dstLayer, f, dstImg)
      updated[#updated + 1] = {
        frame = f,
        vx = math.floor(vx * 100 + 0.5) / 100,
        vy = math.floor(vy * 100 + 0.5) / 100,
        pixelsDrawn = drawn,
      }
    end
    return {
      sourceLayer = layerPath(srcLayer),
      targetLayer = layerPath(dstLayer),
      createdLayer = created,
      steps = steps,
      updated = updated,
    }
  end)

  def("export_pack", false, function(sprite, args)
    local outDir = args.output or fail("output directory is required for export_pack")
    if outDir:sub(-1) ~= "/" and outDir:sub(-1) ~= "\\" then outDir = outDir .. "/" end
    local defaultPrefix = (sprite.filename and sprite.filename ~= "")
      and (app.fs.fileTitle(sprite.filename))
      or "sprite"
    local prefix = (args.prefix and args.prefix ~= "") and args.prefix or defaultPrefix
    local sheetTypeMap = {
      horizontal = SpriteSheetType.HORIZONTAL,
      vertical = SpriteSheetType.VERTICAL,
      rows = SpriteSheetType.ROWS,
      columns = SpriteSheetType.COLUMNS,
      packed = SpriteSheetType.PACKED,
    }
    local sheetType = sheetTypeMap[(args.sheetType or args.type or "rows"):lower()]
    if not sheetType then fail("sheetType must be horizontal, vertical, rows, columns, or packed") end
    local dataFormat = ((args.dataFormat or "array"):lower() == "hash")
      and SpriteSheetDataFormat.JSON_HASH
      or SpriteSheetDataFormat.JSON_ARRAY
    local includeMaster = args.includeMaster ~= false
    local includeStrips = args.includeStrips ~= false
    local includeGifs = args.includeGifs ~= false
    local masterScale = clamp(int(args.masterScale or args.scale, "masterScale", 1), 1, 16)
    local stripScale = clamp(int(args.stripScale, "stripScale", 1), 1, 16)
    local gifScale = clamp(int(args.gifScale, "gifScale", 3), 1, 16)
    local columns = args.columns and int(args.columns, "columns", 12) or 12
    local padding = int(args.padding, "padding", 0)
    local borderPadding = int(args.borderPadding, "borderPadding", 0)
    local trim = args.trim == true

    -- Build tag list (specified subset or all sprite tags)
    local tagList = {}
    if type(args.tags) == "table" and #args.tags > 0 then
      for _, name in ipairs(args.tags) do
        local tg = M.findTag(sprite, name)
        tagList[#tagList + 1] = {
          name = tg.name,
          slug = tg.name:gsub("[^%w%-%_]+", "_"),
          from = tg.fromFrame.frameNumber,
          to = tg.toFrame.frameNumber,
        }
      end
    else
      for _, tg in ipairs(sprite.tags) do
        tagList[#tagList + 1] = {
          name = tg.name,
          slug = tg.name:gsub("[^%w%-%_]+", "_"),
          from = tg.fromFrame.frameNumber,
          to = tg.toFrame.frameNumber,
        }
      end
    end

    local masterInfo = nil
    local strips = {}
    local gifs = {}

    local function cloneScaled(srcSpr, sc)
      local c = Sprite(srcSpr)
      if sc > 1 then c:resize(srcSpr.width * sc, srcSpr.height * sc) end
      return c
    end

    local okExp, errExp = pcall(function()
      -- 1. Master spritesheet + JSON metadata
      if includeMaster then
        local mSrc = (masterScale > 1) and cloneScaled(sprite, masterScale) or sprite
        local okM, errM = pcall(function()
          app.sprite = mSrc
          local texPath = outDir .. prefix .. "_spritesheet.png"
          local jsonPath = outDir .. prefix .. "_spritesheet.json"
          local params = {
            ui = false,
            askOverwrite = false,
            type = sheetType,
            textureFilename = texPath,
            dataFilename = jsonPath,
            dataFormat = dataFormat,
            borderPadding = borderPadding,
            shapePadding = padding,
            innerPadding = 0,
            trim = trim,
            listTags = true,
            listLayers = true,
            listSlices = true,
          }
          if sheetType == SpriteSheetType.ROWS then params.columns = columns end
          if args.rows then params.rows = int(args.rows, "rows", 1) end
          app.command.ExportSpriteSheet(params)
          masterInfo = { texture = texPath, data = jsonPath, scale = masterScale }
        end)
        if mSrc ~= sprite then pcall(function() mSrc:close() end) end
        app.sprite = sprite
        if not okM then error(errM, 0) end
      end

      -- 2. Per-tag horizontal PNG strips
      if includeStrips and #tagList > 0 then
        local sSrc = (stripScale > 1) and cloneScaled(sprite, stripScale) or sprite
        local okS, errS = pcall(function()
          app.sprite = sSrc
          for _, t in ipairs(tagList) do
            local stripPath = outDir .. prefix .. "_" .. t.slug .. ".png"
            app.command.ExportSpriteSheet {
              ui = false,
              askOverwrite = false,
              type = SpriteSheetType.HORIZONTAL,
              tag = t.name,
              textureFilename = stripPath,
              trim = trim,
            }
            strips[#strips + 1] = { tag = t.name, path = stripPath, frames = t.to - t.from + 1, scale = stripScale }
          end
        end)
        if sSrc ~= sprite then pcall(function() sSrc:close() end) end
        app.sprite = sprite
        if not okS then error(errS, 0) end
      end

      -- 3. Per-tag scaled animated GIFs (resize once, slice via direct drawSprite)
      if includeGifs and #tagList > 0 then
        local gSrc = cloneScaled(sprite, gifScale)
        local okG, errG = pcall(function()
          app.sprite = gSrc
          for _, t in ipairs(tagList) do
            local sub = Sprite(gSrc.width, gSrc.height, gSrc.colorMode)
            local okSub, errSub = pcall(function()
              sub:setPalette(gSrc.palettes[1])
              local nFrames = t.to - t.from + 1
              for _ = 2, nFrames do sub:newEmptyFrame() end
              local flat = sub.layers[1]
              for idx = 0, nFrames - 1 do
                local srcF = t.from + idx
                local img = Image(gSrc.width, gSrc.height, gSrc.colorMode)
                img:drawSprite(gSrc, srcF, Point(0, 0))
                sub:newCel(flat, idx + 1, img, Point(0, 0))
                sub.frames[idx + 1].duration = gSrc.frames[srcF].duration
              end
              local gifPath = outDir .. prefix .. "_" .. t.slug .. ".gif"
              sub:saveCopyAs(gifPath)
              gifs[#gifs + 1] = { tag = t.name, path = gifPath, frames = nFrames, scale = gifScale }
            end)
            pcall(function() sub:close() end)
            if not okSub then error(errSub, 0) end
          end
        end)
        pcall(function() gSrc:close() end)
        app.sprite = sprite
        if not okG then error(errG, 0) end
      end
    end)
    app.sprite = sprite
    if not okExp then error(errExp, 0) end

    return {
      outputDir = outDir,
      prefix = prefix,
      tagCount = #tagList,
      master = masterInfo,
      strips = strips,
      gifs = gifs,
    }
  end)
end
