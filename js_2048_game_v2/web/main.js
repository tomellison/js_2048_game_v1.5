// WebGPU host for the v2 "Liquid Glass" 2048, built to the Figma design
// framework: procedural animated Bliss backdrop refracted through a glass board
// (WebGPU), with crisp HTML/CSS chrome (title, score panel, status, numbers).

import { Game, Status, SIZE } from './game.js';

const statusEl = document.getElementById('status');
const scoreValEl = document.getElementById('scoreVal');
const titleEl = document.getElementById('title');
const titleBigEl = titleEl.querySelector('.big');
const titleSubEl = titleEl.querySelector('.sub');
const scorePanelEl = document.getElementById('scorePanel');
const scoreLabelEl = scorePanelEl.querySelector('.label');

function fail(msg) {
  if (statusEl) {
    statusEl.textContent = msg;
    statusEl.classList.add('err');
  }
  console.error(msg);
}

// Board layout — MUST match the constants in glass.wgsl (height units).
// All board scalars are scaled by `fit` (computed below) so the board fills
// the same screen region the shader draws, on any aspect ratio.
const L = { cx: 0.0, cy: 0.04, boardHalf: 0.32, inner: 0.30, step: 0.15, tileHalf: 0.063 };

// Mirror of the shader's `fit`: shrink the board to fit width when the viewport
// is narrower than the board's natural width (portrait / tall windows).
let canvas;
function fitScale() {
  const ar = canvas.clientWidth / Math.max(canvas.clientHeight, 1);
  return Math.min(1.0, 1.40625 * ar);
}

// Vertical gradient texture from up to 5 colour stops.
function makeGradientCanvas(colors) {
  const cvs = document.createElement('canvas');
  cvs.width = 16;
  cvs.height = 512;
  const g = cvs.getContext('2d');
  const grd = g.createLinearGradient(0, 0, 0, cvs.height);
  if (colors.length === 1) {
    grd.addColorStop(0, colors[0]);
    grd.addColorStop(1, colors[0]);
  } else {
    colors.forEach((c, i) => grd.addColorStop(i / (colors.length - 1), c));
  }
  g.fillStyle = grd;
  g.fillRect(0, 0, cvs.width, cvs.height);
  return cvs;
}

// Default Bliss-like backdrop (blue sky, soft clouds, green rolling hill).
// The shader composites animated drifting clouds on top of this.
function makeBlissCanvas() {
  const cvs = document.createElement('canvas');
  cvs.width = 1024;
  cvs.height = 640;
  const g = cvs.getContext('2d');
  const horizonPx = 350;

  const sky = g.createLinearGradient(0, 0, 0, horizonPx + 40);
  sky.addColorStop(0, '#2e6fd6');
  sky.addColorStop(0.65, '#74a9e8');
  sky.addColorStop(1, '#cfe6f7');
  g.fillStyle = sky;
  g.fillRect(0, 0, cvs.width, horizonPx + 40);

  // soft static cloud blobs (drifting clouds are added by the shader)
  g.save();
  g.globalAlpha = 0.5;
  g.fillStyle = '#ffffff';
  g.filter = 'blur(14px)';
  const blobs = [[180, 90, 120, 40], [300, 120, 160, 46], [620, 80, 150, 44], [760, 130, 200, 54], [880, 70, 110, 36]];
  for (const [x, y, rx, ry] of blobs) {
    g.beginPath();
    g.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();

  const grass = g.createLinearGradient(0, horizonPx - 20, 0, cvs.height);
  grass.addColorStop(0, '#9ccb53');
  grass.addColorStop(0.45, '#4e9a2e');
  grass.addColorStop(1, '#2c6418');
  g.fillStyle = grass;
  g.beginPath();
  g.moveTo(0, horizonPx);
  g.quadraticCurveTo(cvs.width * 0.5, horizonPx - 48, cvs.width, horizonPx + 6);
  g.lineTo(cvs.width, cvs.height);
  g.lineTo(0, cvs.height);
  g.closePath();
  g.fill();
  return cvs;
}

// Decode an image from a URL or data URL.
function loadImg(src) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('image decode failed'));
    im.src = src;
  });
}

// Draw an image/bitmap onto a 2D canvas, capped to `max` on the long edge.
function downscaleToCanvas(img, max) {
  let w = img.width || img.naturalWidth;
  let h = img.height || img.naturalHeight;
  const s = Math.min(1, max / Math.max(w, h));
  w = Math.max(1, Math.round(w * s));
  h = Math.max(1, Math.round(h * s));
  const cvs = document.createElement('canvas');
  cvs.width = w;
  cvs.height = h;
  cvs.getContext('2d').drawImage(img, 0, 0, w, h);
  return cvs;
}

const BG_STORAGE_KEY = 'lg_bg_v2';

async function main() {
  if (!navigator.gpu) {
    fail('WebGPU not available. Use Chrome/Edge 113+ over http://localhost.');
    return;
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    fail('No suitable GPU adapter found.');
    return;
  }
  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => fail('GPU error: ' + e.error.message));

  canvas = document.getElementById('gfx');
  const ctx = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();

  const overlay = document.getElementById('overlay');
  const game = new Game(null);
  let anim = 1.0;     // animated clouds on by default (toggle with B / settings)
  let horizon = 0.54; // sky/ground split for the drifting cloud band
  let cloud = 1.0;    // cloud opacity
  // Board (WebGPU) glass tuning — saved user defaults.
  let refract = 1.0, dispersion = 0.77, fresnel = 0.69, specular = 0.94, frost = 0.49;

  const tileLabels = [];
  for (let i = 0; i < SIZE * SIZE; i++) {
    const el = document.createElement('div');
    el.className = 'tile-label';
    el.style.display = 'none';
    overlay.appendChild(el);
    tileLabels.push(el);
  }

  function cellCenterPx(r, c) {
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    const ar = cw / Math.max(ch, 1);
    const f = fitScale();
    const inner = L.inner * f;
    const step = L.step * f;
    const cy = L.cy * f;
    const pcx = L.cx - inner + step * (c + 0.5);
    const pcy = cy - inner + step * (r + 0.5);
    return { x: (pcx / ar + 0.5) * cw, y: (pcy + 0.5) * ch, tilePx: 2 * L.tileHalf * f * ch };
  }

  // Anchor the HTML chrome to the board's on-screen bounding box (computed from
  // the same constants the shader uses) so it tracks the board on any device.
  function layoutChrome() {
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    const f = fitScale();
    const halfPx = L.boardHalf * f * ch;       // board is square in screen px
    const cxPx = 0.5 * cw;
    const cyPx = (L.cy * f + 0.5) * ch;
    const top = cyPx - halfPx;
    const bottom = cyPx + halfPx;
    const left = cxPx - halfPx;
    const right = cxPx + halfPx;

    // Title block: anchored to the board's top-left, sitting above the board.
    titleEl.style.left = left + 'px';
    titleEl.style.top = (top - 0.155 * ch) + 'px';
    titleBigEl.style.fontSize = (0.064 * ch) + 'px';
    titleSubEl.style.fontSize = (0.017 * ch) + 'px';

    // Score panel: anchored to the board's top-right.
    scorePanelEl.style.right = (cw - right) + 'px';
    scorePanelEl.style.top = (top - 0.145 * ch) + 'px';
    scorePanelEl.style.padding = (0.013 * ch) + 'px ' + (0.024 * ch) + 'px';
    scorePanelEl.style.minWidth = (0.16 * ch) + 'px';
    scoreLabelEl.style.fontSize = (0.0145 * ch) + 'px';
    scoreValEl.style.fontSize = (0.036 * ch) + 'px';

    // Status pill: centered below the board.
    statusEl.style.left = cxPx + 'px';
    statusEl.style.top = (bottom + 0.045 * ch) + 'px';
    statusEl.style.fontSize = (0.018 * ch) + 'px';
  }

  function layoutAndPaintLabels() {
    const board = game.getState();
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        const el = tileLabels[r * SIZE + c];
        const p = cellCenterPx(r, c);
        el.style.left = p.x + 'px';
        el.style.top = p.y + 'px';
        const v = board[r][c];
        if (v === 0) { el.style.display = 'none'; continue; }
        el.style.display = 'block';
        el.textContent = String(v);
        const digits = String(v).length;
        const scale = digits >= 4 ? 0.3 : digits === 3 ? 0.38 : 0.5;
        el.style.fontSize = p.tilePx * scale + 'px';
        const dens = Math.log2(v) / 11;
        el.style.color = dens > 0.5 ? 'rgba(255,255,255,0.97)' : 'rgba(15,16,20,0.92)';
      }
    }
  }

  function updateStatus() {
    scoreValEl.textContent = String(game.getScore());
    const s = game.getStatus();
    statusEl.textContent =
      s === Status.Idle ? 'Press Enter to start'
      : s === Status.Playing ? 'Playing'
      : s === Status.Win ? 'You win! — R to restart'
      : 'Game over — R to restart';
    statusEl.classList.remove('err');
  }

  function refresh() {
    layoutAndPaintLabels();
    updateStatus();
  }

  function resize() {
    // Fill the entire viewport with the WebGPU canvas — no letterbox bars.
    const cw = Math.max(1, window.innerWidth);
    const ch = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(cw * dpr);
    canvas.height = Math.floor(ch * dpr);
    ctx.configure({ device, format, alphaMode: 'opaque' });
    layoutChrome();
    layoutAndPaintLabels();
  }
  window.addEventListener('resize', resize);
  resize();

  const wgsl = await (await fetch('./glass.wgsl')).text();
  const module = device.createShaderModule({ code: wgsl });
  if (module.getCompilationInfo) {
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) {
      fail('Shader error: ' + errors.map((m) => `L${m.lineNum}: ${m.message}`).join(' | '));
      return;
    }
  }

  const ubuf = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });

  const bgSampler = device.createSampler({
    magFilter: 'linear', minFilter: 'linear',
    addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
  });
  let bgTexture = null;
  let bindGroup = null;

  function rebuildBindGroup() {
    bindGroup = device.createBindGroup({
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: ubuf } },
        { binding: 1, resource: bgTexture.createView() },
        { binding: 2, resource: bgSampler },
      ],
    });
  }

  // Upload an image source (canvas / ImageBitmap) as the background texture.
  function setBackground(source, w, h) {
    const tex = device.createTexture({
      size: [w, h],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture({ source }, { texture: tex }, [w, h]);
    if (bgTexture) bgTexture.destroy();
    bgTexture = tex;
    rebuildBindGroup();
  }

  // Synchronous fallback so the bind group is valid before the first frame…
  const blissCanvas = makeBlissCanvas();
  setBackground(blissCanvas, blissCanvas.width, blissCanvas.height);

  // …then asynchronously upgrade to the user's saved/default background.
  async function applySource(imgOrCanvas) {
    const cvs = downscaleToCanvas(imgOrCanvas, 2048);
    setBackground(cvs, cvs.width, cvs.height);
    return cvs;
  }
  async function loadDefaultBackground() {
    // 1) the user's previously imported image (persisted).
    try {
      const saved = localStorage.getItem(BG_STORAGE_KEY);
      if (saved) { await applySource(await loadImg(saved)); return; }
    } catch (e) { /* ignore */ }
    // 2) a background file dropped into the web folder.
    for (const name of ['background.jpg', 'background.png', 'background.jpeg', 'bliss.jpg']) {
      try {
        const head = await fetch('./' + name, { method: 'HEAD' });
        if (head.ok) { await applySource(await loadImg('./' + name)); return; }
      } catch (e) { /* ignore */ }
    }
    // 3) keep the generated Bliss fallback already set above.
  }
  loadDefaultBackground();

  const pipeline = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    vertex: { module, entryPoint: 'vs_main' },
    fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });

  window.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'ArrowLeft': e.preventDefault(); game.moveLeft(); break;
      case 'ArrowRight': e.preventDefault(); game.moveRight(); break;
      case 'ArrowUp': e.preventDefault(); game.moveUp(); break;
      case 'ArrowDown': e.preventDefault(); game.moveDown(); break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (game.getStatus() === Status.Idle) game.start();
        else game.restart();
        break;
      case 'r':
      case 'R': game.restart(); break;
      case 'b':
      case 'B':
        anim = anim > 0 ? 0 : 1;
        { const cb = document.getElementById('cloudsOn'); if (cb) cb.checked = anim > 0; }
        break;
      default: return;
    }
    refresh();
  });
  refresh();

  // --- settings panel (cogwheel, top-left) ---------------------------------
  const cog = document.getElementById('cog');
  const settings = document.getElementById('settings');
  const bgFile = document.getElementById('bgFile');
  const applyGrad = document.getElementById('applyGrad');
  const resetBg = document.getElementById('resetBg');
  const resetGlass = document.getElementById('resetGlass');
  const cloudsOn = document.getElementById('cloudsOn');
  const colorEls = Array.from(document.querySelectorAll('#swatches input[type="color"]'));
  const checkEls = Array.from(document.querySelectorAll('#swatches input[type="checkbox"]'));
  const root = document.documentElement;

  cog.addEventListener('click', () => settings.classList.toggle('open'));

  // "#rrggbb" -> "r, g, b"
  function hexTriplet(hex) {
    const n = parseInt(hex.replace('#', ''), 16);
    return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
  }

  bgFile.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const bmp = await createImageBitmap(file);
      const cvs = downscaleToCanvas(bmp, 2048);
      setBackground(cvs, cvs.width, cvs.height);
      // Persist (downscaled JPEG) so it becomes the default on reload.
      try {
        const store = downscaleToCanvas(bmp, 1600);
        localStorage.setItem(BG_STORAGE_KEY, store.toDataURL('image/jpeg', 0.85));
      } catch (e2) { /* storage full / blocked — non-fatal */ }
    } catch (err) {
      fail('Image load failed: ' + err.message);
    }
  });

  applyGrad.addEventListener('click', () => {
    const cols = colorEls.filter((el, i) => checkEls[i].checked).map((el) => el.value);
    if (cols.length === 0) return;
    const cvs = makeGradientCanvas(cols);
    setBackground(cvs, cvs.width, cvs.height);
    root.style.setProperty('--glass-tint-color', hexTriplet(cols[0]));
  });

  resetBg.addEventListener('click', () => {
    const cvs = makeBlissCanvas();
    setBackground(cvs, cvs.width, cvs.height);
    try { localStorage.removeItem(BG_STORAGE_KEY); } catch (e) { /* ignore */ }
  });

  cloudsOn.addEventListener('change', () => { anim = cloudsOn.checked ? 1 : 0; });

  // Generic slider → live value label + setter.
  function bindRange(id, fmt, set) {
    const input = document.getElementById(id);
    const out = document.getElementById(id + 'V');
    const apply = () => {
      const v = parseFloat(input.value);
      if (out) out.textContent = fmt(v);
      set(v);
    };
    input.addEventListener('input', apply);
    return { input, apply };
  }

  // Shader (board) glass.
  bindRange('horizon', (v) => v.toFixed(2), (v) => { horizon = v; });
  bindRange('refract', (v) => v.toFixed(2), (v) => { refract = v; });
  bindRange('dispersion', (v) => v.toFixed(2), (v) => { dispersion = v; });
  bindRange('fresnel', (v) => v.toFixed(2), (v) => { fresnel = v; });
  bindRange('specular', (v) => v.toFixed(2), (v) => { specular = v; });
  bindRange('frost', (v) => v.toFixed(2), (v) => { frost = v; });

  // CSS HUD-panel glass (live CSS variables).
  bindRange('pBlur', (v) => v + 'px', (v) => root.style.setProperty('--glass-blur', v + 'px'));
  bindRange('pTint', (v) => v.toFixed(2), (v) => root.style.setProperty('--glass-tint-alpha', v));
  bindRange('pRim', (v) => v.toFixed(2), (v) => root.style.setProperty('--glass-rim', v));
  bindRange('pGloss', (v) => v.toFixed(2), (v) => root.style.setProperty('--glass-gloss', v));

  resetGlass.addEventListener('click', () => {
    const defs = {
      horizon: 0.54, refract: 1, dispersion: 0.77, fresnel: 0.69, specular: 0.94, frost: 0.49,
      pBlur: 3, pTint: 0.1, pRim: 0.42, pGloss: 0.21,
    };
    for (const [id, val] of Object.entries(defs)) {
      const input = document.getElementById(id);
      input.value = val;
      input.dispatchEvent(new Event('input'));
    }
    root.style.setProperty('--glass-tint-color', '74, 121, 196');
  });

  const buf = new ArrayBuffer(128);
  const u32 = new Uint32Array(buf);
  const dv = new DataView(buf);

  function writeUniforms(timeSec) {
    const board = game.getState();
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) u32[r * 4 + c] = board[r][c];
    }
    dv.setFloat32(64, canvas.width, true);
    dv.setFloat32(68, canvas.height, true);
    dv.setFloat32(72, timeSec, true);
    dv.setUint32(76, Math.min(game.getScore(), 0xffffffff), true);
    dv.setUint32(80, game.getStatus(), true);
    dv.setFloat32(84, anim, true);    // cloud drift on/off (speed)
    dv.setFloat32(88, horizon, true); // sky/ground split
    dv.setFloat32(92, cloud, true);   // cloud opacity
    dv.setFloat32(96, refract, true);
    dv.setFloat32(100, dispersion, true);
    dv.setFloat32(104, fresnel, true);
    dv.setFloat32(108, specular, true);
    dv.setFloat32(112, frost, true);
    device.queue.writeBuffer(ubuf, 0, buf);
  }

  const t0 = performance.now();
  function frame() {
    writeUniforms((performance.now() - t0) / 1000);
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: ctx.getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    device.queue.submit([enc.finish()]);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

main().catch((e) => fail('Init error: ' + e.message));
