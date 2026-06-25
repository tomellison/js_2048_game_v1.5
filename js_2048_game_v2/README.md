# 2048 — Liquid Glass v2 (Rust + wgpu)

Max-fidelity successor to the v1 CSS game. The glass is rendered with **real GPU
optics** in a WGSL fragment shader — refraction, chromatic dispersion, Fresnel,
specular, and frost — over an animated colour field, instead of CSS
`backdrop-filter` fakes.

## Layout

```
js_2048_game_v2/
  rust-toolchain.toml      # pins the GNU toolchain (bundled MinGW linker)
  core/                    # twenty48_core — pure, dependency-free game logic
    src/lib.rs             # Game + Properties 1–13 tests (15 tests, all green)
  app/                     # twenty48_app — wgpu + winit + WGSL renderer
    src/main.rs            # window, wgpu setup, input -> core, per-frame uniforms
    src/glass.wgsl         # the liquid-glass fragment shader (the centrepiece)
```

## Why Rust + wgpu

CSS can only blur+tint; it cannot refract. A fragment shader computes real light
transport: the board sample is offset by the surface normal (rounded-rect SDF
gradient), split per-channel for dispersion, then lit with Fresnel + specular.
`wgpu` runs this on Vulkan/DX12/Metal natively (and can target WebGPU/WASM later).

## Run

```sh
# logic tests (tiny, fast)
cd core && cargo test

# the game (needs ~1–2 GB free for the wgpu build target on first compile)
cd app && cargo run --release
```

Controls: **Arrow keys** move · **Enter/Space** start (then restart) · **R**
restart · **Esc** quit.

## Status

- `core`: complete and verified — 15 tests covering the API and Properties 1–13.
- `app`: complete renderer + shader. First build compiles ~300 wgpu/winit crates
  (large `target/`); build on a machine with a couple of GB free.

The game logic is a faithful port of v1's proven `Game` class, so behaviour is
identical — only the rendering is upgraded.
