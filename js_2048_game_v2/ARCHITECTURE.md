# 2048 — Liquid Glass v2 · Architecture & Debugging Guide

This document describes how the system works for development and debugging. All
diagrams are [Mermaid](https://mermaid.js.org/) and render in GitHub and in
Kiro's Markdown preview.

> **Key fact:** there are **two independent runtimes** that share a *design*
> (the 2048 rules and the liquid-glass optics) and a *uniform contract*, but
> **not source code**. They have already diverged in one place — see
> [Divergence & debugging checklist](#divergence--debugging-checklist).

---

## 1. System overview — two runtimes, one design

```mermaid
flowchart TB
    subgraph design["Shared design (not shared code)"]
        RULES["2048 rules + Properties 1-13"]
        GLASSIDEA["Liquid-glass optics:\nrefraction · dispersion · Fresnel · specular · frost"]
    end

    subgraph native["Native runtime (Rust + wgpu) — cargo run"]
        CORE["core: twenty48_core\nGame, Status, Direction, Rng\n(pure, no deps)"]
        APP["app: twenty48_app\nwinit window + wgpu setup"]
        WGSL_N["app/src/glass.wgsl\n(procedural background)"]
        GPU_N["GPU via Vulkan/DX12\n(wgpu Backends::PRIMARY)"]
        CORE --> APP --> WGSL_N --> GPU_N
    end

    subgraph web["Web runtime (browser + WebGPU) — static files on :8000"]
        GAMEJS["web/game.js\nGame, Status (JS port)"]
        MAINJS["web/main.js\nWebGPU host + settings UI"]
        WGSL_W["web/glass.wgsl\n(textured background + glass sliders)"]
        GPU_W["GPU via WebGPU\n(Chrome/Edge 113+)"]
        GAMEJS --> MAINJS --> WGSL_W --> GPU_W
    end

    RULES -. faithful port .-> CORE
    RULES -. faithful port .-> GAMEJS
    GLASSIDEA -.-> WGSL_N
    GLASSIDEA -.-> WGSL_W

    classDef warn fill:#fff3cd,stroke:#d39e00,color:#222;
    class WGSL_N,WGSL_W warn;
```

---

## 2. Core game logic (shared behavior, two implementations)

`twenty48_core::Game` (Rust) and `web/game.js` (JS) implement the same state
machine. Logic bugs reproduce here **without a GPU** — debug them in isolation.

```mermaid
flowchart TD
    IN["move_left / right / up / down"] --> GATE{"status == Playing?"}
    GATE -- no --> NOP["return (no-op)"]
    GATE -- yes --> T["transform(board, dir)\n(rotate so move == slide left)"]
    T --> CM["compress_merge_left per row\n(drop zeros · merge equal pair once · pad)"]
    CM --> U["untransform(board, dir)"]
    U --> EFF{"board changed?"}
    EFF -- no --> NOP
    EFF -- yes --> SCORE["score += gained"]
    SCORE --> SPAWN["add_random_tile\n(2 @ 90% / 4 @ 10%)"]
    SPAWN --> ST["update_status\n2048 -> Win · no moves -> Lose · else Playing"]
```

- State lives only in `Game` (`board`, `score`, `status`, seeded `Rng`).
- RNG is a seedable xorshift64* in Rust (`Game::with_seed`) so the property
  tests (Properties 1–13 in `core/src/lib.rs`) are deterministic.
- Status latches: once `Win`, further moves are no-ops until `restart`.

---

## 3. Native runtime — per-frame loop

```mermaid
sequenceDiagram
    participant OS as winit EventLoop
    participant APP as main.rs (Gfx + Game)
    participant CORE as twenty48_core::Game
    participant Q as wgpu Queue
    participant GPU as GPU / app glass.wgsl

    Note over OS,GPU: ControlFlow::Poll -> redraw every wake
    OS->>APP: KeyboardInput (Arrow/Enter/R/Esc)
    APP->>CORE: move_* · start · restart
    CORE-->>APP: state() / score() / status()
    OS->>APP: RedrawRequested
    APP->>APP: build Uniforms { board, resolution, time, score, status }
    APP->>Q: write_buffer(ubuf, &Uniforms)
    APP->>GPU: render pass · set_pipeline · draw(0..3)
    Note right of GPU: fullscreen triangle;\nfragment shader paints everything
    GPU-->>APP: frame.present()
```

---

## 4. Web runtime — per-frame loop

```mermaid
sequenceDiagram
    participant U as User
    participant DOM as index.html (canvas + settings)
    participant M as main.js (host)
    participant G as game.js (Game)
    participant Q as WebGPU Queue
    participant GPU as GPU / web glass.wgsl

    Note over M,GPU: requestAnimationFrame loop
    U->>DOM: keydown (Arrow/Enter/R/B)
    DOM->>M: keydown handler
    M->>G: moveLeft/Right/Up/Down · start · restart
    U->>DOM: settings sliders / Reset / import image
    DOM->>M: input/change events
    M->>M: update glass vars + CSS vars / setBackground(texture)
    M->>M: writeUniforms(time) -> 128-byte ArrayBuffer
    M->>Q: device.queue.writeBuffer(ubuf, buf)
    M->>GPU: render pass · setPipeline · setBindGroup · draw(3)
    GPU-->>M: present (auto via rAF)
```

Settings sliders write into the per-frame uniform fields (board glass) or into
CSS custom properties (HUD panels). Background import uploads a GPU texture and
persists a downscaled JPEG to `localStorage["lg_bg_v2"]`.

---

## 5. The uniform contract (where CPU and GPU must agree)

A render bug (garbled output, panic, wrong colors) is almost always a mismatch
between the CPU-side byte layout and the WGSL `struct Uniforms` / bindings.

### 5a. Native — `#[repr(C)] Uniforms` (app/src/main.rs)

```mermaid
flowchart LR
    N["Rust #[repr(C)] Uniforms\nboard[4][4] u32  (64 B)\nresolution[2] f32\ntime f32 · score u32 · status u32\n_pad[3] u32"] --> SN["app/glass.wgsl\nbinding 0: uniform ONLY"]
```

### 5b. Web — 128-byte ArrayBuffer (web/main.js `writeUniforms`)

| Offset (B) | Field        | Type     | Source                         |
|-----------:|--------------|----------|--------------------------------|
| 0–63       | board[16]    | u32 x16  | `game.getState()`              |
| 64         | resolution.x | f32      | `canvas.width`                 |
| 68         | resolution.y | f32      | `canvas.height`                |
| 72         | time         | f32      | seconds since start            |
| 76         | score        | u32      | `game.getScore()`              |
| 80         | status       | u32      | `game.getStatus()`             |
| 84         | anim         | f32      | clouds on/off (B / checkbox)   |
| 88         | horizon      | f32      | slider `horizon`               |
| 92         | cloud        | f32      | cloud opacity                  |
| 96         | refract      | f32      | slider `refract`               |
| 100        | dispersion   | f32      | slider `dispersion`            |
| 104        | fresnel      | f32      | slider `fresnel`               |
| 108        | specular     | f32      | slider `specular`              |
| 112        | frost        | f32      | slider `frost`                 |

```mermaid
flowchart LR
    W["JS 128-B ArrayBuffer\n(board + res + time + score + status\n+ anim/horizon/cloud\n+ refract/dispersion/fresnel/specular/frost)"]
      --> SW["web/glass.wgsl\nbinding 0: uniform\nbinding 1: bg texture\nbinding 2: sampler"]
```

> If you edit slider fields, keep the JS offsets, the buffer size (128 B), and
> the WGSL `struct Uniforms` field order **all** in sync.

---

## 6. Build + artifact pipeline (native only)

```mermaid
flowchart LR
    TOOL["rust-toolchain.toml\nstable-...-windows-gnu\n(MinGW linker)"] --> CARGO["cargo build / run / test"]
    subgraph ws["Cargo workspace"]
        CORECRATE["core/ -> twenty48_core.rlib"]
        APPCRATE["app/ (+winit, wgpu, pollster,\nbytemuck, log, env_logger)"]
    end
    CARGO --> CORECRATE --> APPCRATE
    APPCRATE --> OUT["target/{debug|release}/twenty48_app.exe\n(glass.wgsl embedded via include_str!)"]
    CARGO --> INC["target/.../incremental/*.lock\n(transient cache)"]
    OUT --> RUN["runtime: native window"]

    classDef dim fill:#eee,stroke:#999,color:#555;
    class INC dim;
```

The **web runtime has no build step and no artifact** — `web/*.js` and
`web/glass.wgsl` are served as-is (e.g. `python -m http.server 8000`). Cargo and
`target/` are irrelevant to the browser version.

---

## 7. File map

```
js_2048_game_v2/
  rust-toolchain.toml      # pins GNU toolchain (MinGW linker)
  core/
    Cargo.toml             # twenty48_core (no deps)
    src/lib.rs             # Game/Status/Direction/Rng + Properties 1-13 tests
  app/
    Cargo.toml             # twenty48_app (winit, wgpu, pollster, bytemuck, log)
    src/main.rs            # winit loop, wgpu Gfx, Uniforms, render()
    src/glass.wgsl         # NATIVE shader (uniform-only, procedural bg)
  web/
    index.html             # canvas + settings UI + :root CSS glass vars
    main.js                # WebGPU host, writeUniforms, settings, background
    game.js                # JS port of the core logic
    glass.wgsl             # WEB shader (uniform + bg texture + sampler)
```

---

## Divergence & debugging checklist

The two `glass.wgsl` files are **not interchangeable**:

- `web/glass.wgsl` binds a **background texture + sampler** (bindings 1, 2) and
  reads glass-tuning uniforms (`anim, horizon, cloud, refract, dispersion,
  fresnel, specular, frost`) driven by the settings sliders.
- `app/src/glass.wgsl` binds **only** the uniform buffer (binding 0); the native
  `Uniforms` struct has none of those fields and no texture.

**Consequence:** the saved slider defaults and the custom background live in the
**web runtime only**. To bring them to the native app you must extend the Rust
`Uniforms` struct, the bind group layout, and `app/src/glass.wgsl` to match.

When a frame renders wrong, check in this order:

1. **Logic vs visual** — does `cargo test` (core) pass? If yes, the bug is in the
   shader/host, not the game rules.
2. **Uniform layout** — CPU byte offsets == WGSL `struct Uniforms` order, with
   16-byte alignment honored; web buffer is exactly 128 B.
3. **Bindings** — web needs binding 0/1/2 (uniform/texture/sampler); native needs
   binding 0 only. A layout/shader binding mismatch fails pipeline creation.
4. **Editing the right runtime** — `web/` changes never affect `cargo run`, and
   `app/` changes never affect `:8000`.
