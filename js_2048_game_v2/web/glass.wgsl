// =============================================================================
// Liquid Glass — full-screen fragment shader.
//   * world(): samples a background TEXTURE (imported photo or a gradient built
//     from up to 5 colours) and composites realistic drifting clouds over the
//     sky region. The texture + clouds are the scene the glass refracts.
//   * The board + tiles are rounded-rect SDFs in aspect-corrected space and
//     refract the backdrop (offset by surface normal), with chromatic
//     dispersion, Fresnel, specular, and a colourless density tint by value.
//   * Numbers / HUD text are drawn by the crisp HTML/CSS overlay.
// =============================================================================

struct Uniforms {
    board: array<vec4<u32>, 4>,
    resolution: vec2<f32>,
    time: f32,
    score: u32,
    status: u32,
    anim: f32,        // cloud-drift toggle / speed (0 = static)
    horizon: f32,     // sky/ground split for the drifting cloud band
    cloud: f32,       // cloud opacity
    refract: f32,     // board/tile refraction (how much it bends the backdrop)
    dispersion: f32,  // chromatic dispersion spread
    fresnel: f32,     // edge rim-light strength
    specular: f32,    // specular highlight strength
    frost: f32,       // clear (0) <-> milky/frosted (high) tint
};

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var bgTex: texture_2d<f32>;
@group(0) @binding(2) var bgSamp: sampler;

fn tile(r: i32, c: i32) -> u32 {
    let row = U.board[r];
    if (c == 0) { return row.x; }
    if (c == 1) { return row.y; }
    if (c == 2) { return row.z; }
    return row.w;
}

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VsOut {
    var p = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -1.0),
        vec2<f32>(3.0, -1.0),
        vec2<f32>(-1.0, 3.0),
    );
    var out: VsOut;
    let xy = p[vi];
    out.pos = vec4<f32>(xy, 0.0, 1.0);
    out.uv = vec2<f32>((xy.x + 1.0) * 0.5, (1.0 - xy.y) * 0.5);
    return out;
}

fn hash21(p: vec2<f32>) -> f32 {
    let h = dot(p, vec2<f32>(127.1, 311.7));
    return fract(sin(h) * 43758.5453123);
}

fn vnoise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = hash21(i + vec2<f32>(0.0, 0.0));
    let b = hash21(i + vec2<f32>(1.0, 0.0));
    let c = hash21(i + vec2<f32>(0.0, 1.0));
    let d = hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm(p0: vec2<f32>) -> f32 {
    var p = p0;
    var v = 0.0;
    var a = 0.5;
    for (var i = 0; i < 5; i = i + 1) {
        v = v + a * vnoise(p);
        p = p * 2.02 + vec2<f32>(13.1, 7.3);
        a = a * 0.5;
    }
    return v;
}

// Background = imported photo / generated gradient texture, with realistic
// drifting clouds composited over the sky region. uv:[0,1], y down.
//   * Sampled with textureSampleLevel (explicit LOD) so it is legal to call
//     from the non-uniform tile-refraction loops in fs_main.
//   * Two fbm octaves scroll at slightly different rates → parallax cloud drift.
fn world(uv0: vec2<f32>) -> vec3<f32> {
    let t = U.time;
    let a = U.anim;
    let h = U.horizon;

    let suv = vec2<f32>(clamp(uv0.x, 0.0, 1.0), clamp(uv0.y, 0.0, 1.0));
    var col = textureSampleLevel(bgTex, bgSamp, suv, 0.0).rgb;

    // Sky mask: 1 well above the horizon, fading to 0 at the horizon line.
    let sky = clamp((h - uv0.y) / 0.34, 0.0, 1.0);

    let drift = t * 0.012 * a;
    let c1 = fbm(vec2<f32>(uv0.x * 2.3 + drift, uv0.y * 3.4 - drift * 0.12));
    let c2 = fbm(vec2<f32>(uv0.x * 5.1 + drift * 1.7 + 11.0, uv0.y * 6.0));
    let dens = clamp(c1 * 0.8 + c2 * 0.3 - 0.32, 0.0, 1.0);
    let puff = smoothstep(0.10, 0.62, dens) * sky * U.cloud;
    let shade = mix(vec3<f32>(0.80, 0.85, 0.93), vec3<f32>(1.0, 1.0, 1.0),
                    smoothstep(0.18, 0.72, dens));
    col = mix(col, shade, puff * 0.92);
    return col;
}

fn sd_rrect(p: vec2<f32>, c: vec2<f32>, b: vec2<f32>, r: f32) -> f32 {
    let q = abs(p - c) - b + vec2<f32>(r, r);
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0, 0.0))) - r;
}

fn rrect_normal(p: vec2<f32>, c: vec2<f32>, b: vec2<f32>, r: f32) -> vec2<f32> {
    let e = 0.0015;
    let dx = sd_rrect(p + vec2<f32>(e, 0.0), c, b, r) - sd_rrect(p - vec2<f32>(e, 0.0), c, b, r);
    let dy = sd_rrect(p + vec2<f32>(0.0, e), c, b, r) - sd_rrect(p - vec2<f32>(0.0, e), c, b, r);
    return normalize(vec2<f32>(dx, dy) + vec2<f32>(1e-6, 1e-6));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let res = U.resolution;
    let ar = res.x / max(res.y, 1.0);
    let uv = in.uv;
    let pc = vec2<f32>((uv.x - 0.5) * ar, uv.y - 0.5);

    var color = world(uv);

    // board layout (height units) — matches the Figma mockup proportions.
    // `fit` shrinks the board to fit the width on narrow/portrait viewports so
    // it never overflows the screen (board half-width px = board_half*height).
    let fit = min(1.0, 1.40625 * ar);
    let center = vec2<f32>(0.0, 0.04 * fit);
    let board_half = 0.32 * fit;
    let inner = board_half - 0.02 * fit;
    let step = (inner * 2.0) / 4.0;
    let gap = 0.012 * fit;
    let corner = 0.022 * fit;
    let tray_r = 0.05 * fit;
    let light = normalize(vec2<f32>(-0.5, -0.7));

    let tray_d = sd_rrect(pc, center, vec2<f32>(board_half, board_half), tray_r);
    if (tray_d < 0.0) {
        let n = rrect_normal(pc, center, vec2<f32>(board_half, board_half), tray_r);
        let edge = smoothstep(0.0, 0.05, -tray_d);
        let off = vec2<f32>(n.x / ar, n.y) * (1.0 - edge) * 0.04 * U.refract;
        var w = world(uv + off);
        w = mix(w, vec3<f32>(0.78, 0.80, 0.84), 0.10 * U.frost);
        let fres = pow(1.0 - edge, 3.0) * 0.4 * U.fresnel;
        color = mix(color, w + vec3<f32>(fres), 0.8);
    }

    let tile_half = vec2<f32>(step * 0.5 - gap, step * 0.5 - gap);
    for (var r: i32 = 0; r < 4; r = r + 1) {
        for (var c: i32 = 0; c < 4; c = c + 1) {
            let v = tile(r, c);
            let cc = vec2<f32>(
                center.x - inner + step * (f32(c) + 0.5),
                center.y - inner + step * (f32(r) + 0.5),
            );
            let d = sd_rrect(pc, cc, tile_half, corner);

            if (v == 0u) {
                if (d < 0.0) {
                    color = mix(color, color * 0.85 + vec3<f32>(0.03), 0.4);
                }
                continue;
            }

            if (d < 0.0) {
                let n = rrect_normal(pc, cc, tile_half, corner);
                let edge = smoothstep(0.0, 0.06, -d);
                let bend = 1.0 - edge;
                let lv = log2(f32(v));
                let dens = clamp(lv / 11.0, 0.0, 1.0);
                let ior = (0.05 + dens * 0.06) * U.refract;
                let base = vec2<f32>(n.x / ar, n.y) * bend * ior;
                let rC = world(uv + base * 1.00).r;
                let gC = world(uv + base * (1.0 + 0.12 * U.dispersion)).g;
                let bC = world(uv + base * (1.0 + 0.26 * U.dispersion)).b;
                var glass = vec3<f32>(rC, gC, bC);
                glass = (glass
                    + world(uv + base + vec2<f32>(0.004, 0.0))
                    + world(uv + base - vec2<f32>(0.0, 0.004))) / 3.0;
                let tint = mix(0.95, 0.16, dens);
                glass = mix(glass, vec3<f32>(tint), clamp(0.40 * U.frost, 0.0, 1.0));
                let fres = pow(1.0 - edge, 4.0);
                let spec = pow(max(0.0, dot(n, light)), 24.0) * smoothstep(0.0, 0.045, -d);
                glass += vec3<f32>(fres * 0.55 * U.fresnel + spec * 0.85 * U.specular);
                color = glass;
            }
        }
    }

    if (U.status == 2u) { color = mix(color, vec3<f32>(1.0, 1.0, 0.92), 0.10); }
    if (U.status == 3u) { color = color * 0.6; }

    let vig = smoothstep(1.2, 0.4, length(pc));
    color *= mix(0.82, 1.0, vig);

    return vec4<f32>(pow(clamp(color, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(0.92)), 1.0);
}
