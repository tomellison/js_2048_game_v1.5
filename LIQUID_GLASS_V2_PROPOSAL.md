# 2048 — Liquid Glass v2 Proposal

## TL;DR

v1 (this branch, `v1-liquid-glass-css`) is a complete, tested, playable 2048 with a
colorless glass theme built on CSS `backdrop-filter`. It looks *good*, but CSS has
a hard ceiling: it can only **blur + tint** what's behind an element. It cannot do
the optics that make real glass read as glass — **refraction, index-of-refraction
(IOR) bending, chromatic dispersion, fresnel edge brightening, or live environment
reflection**.

To get "as close as possible to liquid glass," v2 should render the glass with **GPU
shaders**, not CSS. The recommended path keeps your proven game logic and swaps only
the render layer.

---

## Why CSS hit its ceiling (what we just experienced)

| Real glass cue | CSS `backdrop-filter` | Why it matters |
|---|---|---|
| Blur / frost | ✅ `blur()` | The only thing CSS does well |
| Refraction (light bending through the pane) | ❌ none | The #1 cue your eye reads as "glass" |
| IOR + thickness (depth distortion) | ❌ none | Flat film vs. a solid pane |
| Chromatic dispersion (color split at edges) | ❌ none | Prismatic edge sparkle |
| Fresnel (brighter reflection at grazing angles) | ⚠️ faked with gradients | We faked it with rim shadows |
| Live environment reflection | ❌ none | Glass mirrors its surroundings |
| Performance | ⚠️ heavy & fragile | Caused the headless Skia crashes |

CSS forces you to *paint fake highlights*; a shader *computes real light transport*.

---

## What "real liquid glass" actually needs

A fragment shader that, per pixel of each panel:
1. Samples the rendered background into a texture.
2. Offsets that sample by a **normal map** of the panel's curved surface → refraction.
3. Splits the R/G/B sample offsets slightly → **chromatic aberration**.
4. Adds a **fresnel** term (brighter at edges) + specular highlight from a light vector.
5. Optionally samples an **environment map** for reflection.
6. Blends with roughness/frost.

This is standard real-time glass. The browser can do all of it today.

---

## Recommended stack (primary): TypeScript + WebGL/WebGPU

**Three.js + react-three-fiber + `@react-three/drei` `MeshTransmissionMaterial`.**

`MeshTransmissionMaterial` is purpose-built realistic glass: transmission, **IOR**,
**thickness**, **roughness**, **chromaticAberration**, **anisotropy**, and backside
refraction — the exact knobs that make Apple-style "Liquid Glass." Each tile becomes
a rounded 3D slab of this material floating over an animated environment; the board
refracts and reflects the scene behind it in real time.

**Why this is the right call:**
- **Closest to real glass in a shareable target** — true optics, GPU-accelerated.
- **Versatile**: TypeScript (typed, maintainable) running in any modern browser; no
  install for players; deploys to GitHub Pages exactly like v1.
- **Reuses your work**: the v1 `Game` class is pure and DOM-free. It ports to TS
  almost verbatim — all 13 property tests + the unit suite carry over. Only the
  *render* + *input* layers are rewritten against a `<canvas>`.
- WebGPU (WGSL) path available for the newest browsers; WebGL2 fallback covers the rest.

**Tradeoffs:** larger bundle (Three.js ~150KB gzipped), a real-time render loop, and
shader tuning effort. Worth it for the fidelity jump.

---

## Alternatives (with honest tradeoffs)

### B. Native desktop — WinUI 3 (.NET/C#) or C++ Win32 + DWM
- Request the OS compositor's **Acrylic / Mica** backdrop
  (`DwmSetWindowAttribute(DWMWA_SYSTEMBACKDROP_TYPE)`), which samples the *actual
  desktop* with Microsoft's tuned blur+noise+tint — genuinely convincing glass with
  almost no shader code.
- **Closest match to your existing native tooling** (your Slack handler is Win32/C++).
- ❌ **Windows-only** — not "versatile." No browser/mobile reach.

### C. Flutter (Dart) — cross-platform native
- One codebase → Windows/macOS/Linux/iOS/Android/web.
- Custom **SkSL fragment shaders** can do real refraction/chromatic aberration; plus
  native `BackdropFilter`.
- Good middle ground; less mature shader ecosystem than Three.js for glass specifically.

### D. Rust + `wgpu` (WGSL)
- Maximum control and performance, cross-platform.
- ❌ Steepest effort; overkill for a tile game.

---

## Recommendation

**Go with the primary: TypeScript + Three.js (`MeshTransmissionMaterial`) targeting
WebGL2 with an optional WebGPU path.** It maximizes glass fidelity *and* versatility,
reuses the tested game core, and keeps the same easy deployment.

If the goal is specifically "match the native Windows feel of my other tools" over
reach, choose **B (WinUI 3 / C++ DWM Acrylic)** instead.

---

## Proposed architecture (primary path)

```
v2/
  src/
    core/            # ported, renderer-agnostic — REUSED FROM v1
      Game.ts        # the proven logic (CommonJS -> TS)
    render/
      Scene.ts       # three.js scene, camera, lights, environment map
      GlassTile.ts   # MeshTransmissionMaterial slab per cell
      Board.ts       # 4x4 layout, spawn/merge tweening
    input/
      keyboard.ts    # arrows -> game.move*()
      controls.ts    # start/restart
    main.ts          # wires core <-> render <-> input
  tests/             # ported unit + 13 property tests (logic unchanged)
```

- **Logic layer unchanged** → correctness already proven; tests port directly.
- **Render layer** = WebGL canvas with one transmission-material slab per tile,
  tweened on move/merge/spawn, over a slowly drifting HDR-ish environment so the
  refraction and reflection have rich content to bend.
- **Input layer** = same key/button mapping as v1.

## Milestones

1. Scaffold TS + Vite + Three.js project; port `Game` + tests (green).
2. Static board of glass slabs over an environment; tune IOR/thickness/roughness.
3. Wire input + render loop; spawn/merge/slide tweens.
4. Add chromatic aberration, fresnel, specular sweep; win/lose overlays as glass.
5. Perf pass (instancing, resolution scaling) + GitHub Pages deploy.

## What carries over from v1
- The entire game ruleset and its **13 correctness properties** + unit suite.
- The colorless-glass design language (now achieved optically instead of faked).
- The deployment model (static site).

---

*v1 is preserved on branch `v1-liquid-glass-css`. This document proposes v2; no v2
code has been written yet — awaiting a go/stack decision.*
