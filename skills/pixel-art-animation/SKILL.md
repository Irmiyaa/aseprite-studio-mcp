---
name: pixel-art-animation
description: >-
  Commercial-quality pixel-art character, creature, and boss animation workflow
  for Aseprite Studio MCP. Activate when creating, refining, de-stiffening, or
  QA-checking pixel-art animations (idle, flight, walk/run, melee/ranged
  attacks, boss phase transitions, hurt/death VFX, and Godot/Unity sprite pack
  exports).
---

# Pixel-Art Animation Craft & MCP Workflow

Use this guide whenever building or polishing pixel-art sprites and animations with `aseprite-studio` MCP. The goal is **organic weight, crisp silhouettes, and readable timing** — never stiff sliding or uniform bobbing.

---

## 1. Semantic Layer Stack (Bottom → Top)

Separate moving parts into dedicated layers so limbs, wings, tails, and VFX animate with independent timing and zero destructive overlap:

1. `Shadow` — Grounded contact shadow locked to a fixed floor Y across all animations (shrinks/fades when airborne, expands on crouch/landing).
2. `FX_Aura_Back` — Charge auras, Phase-2 rim glows (`silhouette_aura`), arcane halos, and **motion smears** (`smear_trail`).
3. `Back_Limbs` / `Wing_Back` — Far-side legs/arms/wings (1–2 shades darker for depth, trailing front limbs by 1–2 frames).
4. `Tail` / `Cape` / `Hair` — Secondary appendages driven by travelling sine waves (`wave_deform`).
5. `Body_Torso` — Core mass with chest swell, pitch rotation, and squash-stretch.
6. `Head_Neck` — Separate from torso so head can lead/lag, tilt, recoil, or open jaws independently.
7. `Front_Limbs` / `Front_Arm` / `Wing_Front` — Near-side articulated limbs & primary weapon/claw arcs.
8. `FX_Attack` / `FX_Frost` — Foreground slashes, projectiles, beams, sparks, ground debris.

> **Golden Visibility Rule:** Never let charge auras, wind walls, or roar shockwaves cover the character's eyes or face silhouette. Place glow/smear VFX on `FX_Aura_Back` and offset foreground attacks cleanly past the muzzle/hand.

---

## 2. Eliminating Stiffness (Core Animation Principles)

### A. Phase Lag & Overlapping Action
- **Never move every layer on the same sine phase.**
- **Flight / Hover:** Body reaches its lowest point 1–2 frames *after* the wing downstroke begins, and lifts *after* the power stroke pushes air downward.
- **Far vs Near Limbs:** Lag `Wing_Back` / `Back_Legs` behind `Wing_Front` / `Front_Legs` by 1–1.5 frames for instant 3D volume.
- **Secondary Appendages:** Tails, capes, hair, and scarves must carry a **travelling wave** from root (`anchor="start"`) to tip (`animate_cels(action="wave_deform")`), never swing like a rigid board.

### B. Arcs, Elbow Folds & Multi-Joint Limbs
- **Figure-8 Wingbeats:** Heavy wings do not flap straight up and down; they scoop forward-down on power stroke, fold sharply at the elbow on recovery upstroke, and snap open into a chevron before the next downstroke.
- **Articulated Limbs:** Treat legs and arms as multi-joint chains (thigh→knee→ankle→toes; shoulder→elbow→wrist→weapon) using `ops.drawCapsule` in `run_lua` or `animate_cels(action="tween_rotation")`.
  - *Idle/Hover:* Gentle counter-phase drag & tuck.
  - *Forward Move:* Streamlined slipstream angle (distinct from diving/attacking!).
  - *Attack Coil / Charge:* Deep hip/knee crouch + opposite limb counter-rotation.
  - *Air-Brake / Landing:* All limbs brace forward against momentum with dust/frost spray.

### C. Variable Frame Timing (Anticipation → Impact → Follow-Through)
Avoid uniform frame durations on combat actions:
- **Anticipation / Telegraph / Boss Charge:** `105–155 ms` per frame (hold readable tension; 5–8 frames for major boss Phase-2 or heavy wind-up attacks).
- **Impact / Smear / Strike:** `50–75 ms` per frame (snappy acceleration; 1–2 smear frames bridge wide pose jumps).
- **Follow-Through & Settle:** `85–115 ms` per frame (overshoot then ease back into idle loop).

### D. Silky Motion Smears (No Rigid Sticks)
- Draw fast weapon arcs or wing downstroke smears on `FX_Aura_Back` as tapered shapes or via `animate_cels(action="smear_trail", excludeCurrent=true)`.
- **Never put dark 1px outlines around motion smears** — un-outlined mid/bright tones read as speed, whereas outlined bars look like solid sticks.

---

## 3. High-Readability Anatomy & Combat VFX

- **Palette Discipline:** Lock a tight 12–24 color hue-shifted palette (`manage_palette(action="generate_ramp")`: cooler shadows, warmer/brighter highlights). Run `analyze_sprite(action="color_stats")` to catch palette drift.
- **Open Mouth / Breath / Roar:** Always construct a **dark-cavern interior** (outline/deepest shadow tone inside the mouth + distinct high-contrast upper & lower fangs + bright internal throat glow). Never fill an open mouth with a single flat bright color.
- **Hurt / Impact Feedback:** Start with 1–2 frames of bright flash (`apply_effect(action="hit_flash", color="#ffffff", mix=0.85)`) paired with immediate whiplash recoil (head thrown back, wincing eye, flailing limbs) before recovering.
- **Boss Charge & Phase-2 Transitions:** Use extended crouch anticipation + `apply_effect(action="silhouette_aura", targetLayer="FX_Aura_Back", thickness=3, color=..., outerColor=...)` (uses a fast 1-pass boolean mask so even 20+ HD frames execute without timeout).
- **Procedural Rigs in `run_lua`:** Reuse built-in `ops.fillPoly`, `ops.drawCapsule`, `ops.silhouetteMask`, and `ops.outlineMask`, keep batches to ~10–18 frames (or pass `timeoutMs: 90000`), and always pass explicit file paths.

---

## 4. Mandatory Visual QA & Export Checklist

Before finishing any animation pass:
1. **Inspect Motion Arcs:** Call `render_preview(file, tag="<tag>", onion=true, onionNext=true)` to verify smooth spacing and arcs across every frame of the tag.
2. **Zoom Critical Details:** Call `render_preview(file, frame=N, region="auto")` (or explicit crop `{x,y,width,height}`) to inspect faces, eyes, mouths, wing joints, and weapon connections at high zoom.
3. **Run Automated Audits:**
   - `analyze_sprite(action="audit_animation")` → confirm `emptyFrames: []` and `tagOverlaps: []`.
   - `analyze_sprite(action="lint")` → eliminate stray lone pixels and detached islands.
   - `analyze_sprite(action="color_stats")` → verify zero unintended palette drift.
4. **Save & Export Pack:**
   - Save live with `aseprite_live(action="save_sprite")` or `commit_changes`.
   - Export all engine assets in one call: `export_asset(file, format="pack", output="<dir>", dataFormat="array", gifScale=3)`.
