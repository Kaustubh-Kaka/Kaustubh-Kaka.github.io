// Binary neutron star inspiral viewer. Physics data: data/scene.js (nsgen/export_web.py).
// URL params: ?t=0..1&cam=close|waves|top&zoom=1&yaw=deg&pitch=deg&paused=1&scale=1&lensMode=0|1|2&aa=1|2|4&moving=0|1&adaptive=0|1
"use strict";

const S = window.SCENE;
const C_KM = 299792.458;
const HF = Math.atan(36 / (16 / 9) / 2 / 50);    // same 50 mm lens as Blender
const TAN_HF = Math.tan(HF);
const status = (window.__status = { ok: false, frames: 0, fps: 0, error: null });

const $ = (id) => document.getElementById(id);
const canvas = $("c");
const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });

function fail(msg) {
  status.error = msg;
  $("err").style.display = "block";
  $("err").textContent = msg;
  throw new Error(msg);
}
if (!gl) fail("WebGL2 not available");
addEventListener("error", (e) => { status.error = status.error || String(e.message); });

// ---------------------------------------------------------------- inspiral (CPU side)
const N_INSP = S.insp.length / 4;
const X_C = S.insp[4 * (N_INSP - 1) + 1];
function insp(t) {
  const x = Math.min(Math.max((t - S.insp_t0) / S.insp_dt, 0), N_INSP - 1.001);
  const i = Math.floor(x), f = x - i, a = S.insp;
  const g = (k) => a[4 * i + k] * (1 - f) + a[4 * (i + 1) + k] * f;
  return { phi: g(0), x: g(1), a: g(2), f: g(3) };
}

// ---------------------------------------------------------------- GL setup
const VERT = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail("shader compile error:\n" + gl.getShaderInfoLog(s));
  return s;
}

function floatTex(data, w, h) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
  for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
  return t;
}

let prog, U = {};
function uniforms() {
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(prog, i).name.replace(/\[0\]$/, "");
    U[name] = gl.getUniformLocation(prog, name);
  }
}
const u1 = (n, v) => U[n] && gl.uniform1f(U[n], v);
const u1v = (n, v) => U[n] && gl.uniform1fv(U[n], v);
const u3v = (n, v) => U[n] && gl.uniform3fv(U[n], v.flat());
const m3v = (n, v) => U[n] && gl.uniformMatrix3fv(U[n], false, v.flat());

function eulerXYZ([x, y, z]) {   // R = Rz Ry Rx (Blender Mapping node), column-major
  const [cx, sx, cy, sy, cz, sz] = [Math.cos(x), Math.sin(x), Math.cos(y), Math.sin(y), Math.cos(z), Math.sin(z)];
  const r = [[cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
             [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
             [-sy, cy * sx, cy * cx]];
  return [r[0][0], r[1][0], r[2][0], r[0][1], r[1][1], r[2][1], r[0][2], r[1][2], r[2][2]];
}

function init(fragSrc) {
  prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragSrc));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) fail("link error:\n" + gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  gl.bindVertexArray(gl.createVertexArray());
  uniforms();

  // textures: 0 inspiral, 1 deflection, 2 sky
  gl.activeTexture(gl.TEXTURE0);
  floatTex(new Float32Array(S.insp), N_INSP, 1);
  const nd = S.stars[0].defl.length, dd = new Float32Array(nd * 2 * 4);
  S.stars.forEach((s, k) => s.defl.forEach((v, i) => (dd[4 * (k * nd + i)] = v)));
  gl.activeTexture(gl.TEXTURE1);
  floatTex(dd, nd, 2);
  gl.activeTexture(gl.TEXTURE2);
  const sky = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, sky);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8, gl.RGB, gl.UNSIGNED_BYTE, $("sky"));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.uniform1i(U.uInsp, 0);
  gl.uniform1i(U.uDefl, 1);
  gl.uniform1i(U.uSky, 2);

  // constants
  gl.uniform1i(U.uInspN, N_INSP);
  gl.uniform1i(U.uDeflN, nd);
  u1("uInspT0", S.insp_t0); u1("uInspDT", S.insp_dt);
  m3v("uSkyRot", eulerXYZ(S.sky_rot_deg.map((d) => (d * Math.PI) / 180)));
  u1("uSkyScale", S.sky_scale);
  const st = S.stars;
  for (const [n, key] of [["uSRinf", "Rinf"], ["uSU", "u"], ["uSAlpha", "alpha"], ["uSChi", "chi"],
                          ["uSTpole", "Tpole"], ["uSTcap", "Tcap"], ["uSTeff", "Teff"]]) u1v(n, st.map((s) => s[key]));
  const caps = st.flatMap((s) => s.caps);
  u3v("uCapC", caps.map((c) => c.c)); u3v("uCapE1", caps.map((c) => c.e1)); u3v("uCapE2", caps.map((c) => c.e2));
  u1v("uCapF", caps.flatMap((c) => c.f));
  const kmax = Math.max(...st[0].rgb.flat());
  u3v("uRGB", st[0].rgb.map((c) => c.map((v) => v / kmax)));
  u1("uLogTLo", st[0].logT[0]); u1("uLogTHi", st[0].logT[st[0].logT.length - 1]); u1("uKmax", kmax);
  u1("uT0V", st[0].T0);
  u1("uXc", X_C);
  const Mt = st[0].M + st[1].M;
  u1v("uSFac", [st[1].M / Mt, -st[0].M / Mt]);
  u1v("uSM", st.map((s) => s.M * 1.476625));
  u1v("uSR", st.map((s) => s.R));
  u1v("uEpsC", st.map((s, k) => (1 + s.k2) * (st[1 - k].M / s.M) * s.R ** 3));
  u1v("uSP", st.map((s) => s.P));
  const lam0 = C_KM / S.f_start;
  u1("uLam0", lam0); u1("uRmax", S.gw.radius_lambda * lam0);
  u3v("uGWPos", S.gw.pos); u3v("uGWNeg", S.gw.neg); u1("uGWStrength", S.gw.strength);
  u1("uStarBright", S.star_brightness); u1("uMott", S.mottling);
  u1("uTanHF", TAN_HF);
  if (!gl.getExtension("EXT_color_buffer_float")) fail("EXT_color_buffer_float not available");
  accum.fb = gl.createFramebuffer();
  coarse.fb = gl.createFramebuffer();
}

// progressive anti-aliasing: when nothing changes, jittered frames are averaged in an fp16 target
const accum = { fb: null, tex: null, w: 0, h: 0, n: 0, key: "" };
function accumTarget() {
  if (accum.w === canvas.width && accum.h === canvas.height) return;
  accum.w = canvas.width; accum.h = canvas.height;
  if (accum.tex) gl.deleteTexture(accum.tex);
  accum.tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, accum.tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, accum.w, accum.h);
  gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, accum.tex, 0);
  accum.n = 0;
}

// adaptive traced mode: ray outcomes on a 4x-coarser grid of block corners (3 x RGBA32F, units 4-6)
const coarse = { fb: null, tex: [], w: 0, h: 0 };
function coarseTarget() {
  const w = Math.ceil(canvas.width / 4) + 1, h = Math.ceil(canvas.height / 4) + 1;
  if (coarse.w === w && coarse.h === h) return;
  coarse.w = w; coarse.h = h;
  coarse.tex.forEach((t) => gl.deleteTexture(t));
  gl.bindFramebuffer(gl.FRAMEBUFFER, coarse.fb);
  coarse.tex = [0, 1, 2].map((i) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE4 + i);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
    return t;
  });
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
}

function coSamplers(unit) {
  gl.uniform1i(U.uCo0, unit); gl.uniform1i(U.uCo1, unit + (unit === 4 ? 1 : 0)); gl.uniform1i(U.uCo2, unit + (unit === 4 ? 2 : 0));
}

// ---------------------------------------------------------------- camera
const lam0 = C_KM / S.f_start;
const CAMS = {   // directions + distances match blender/build_binary.py
  close: { dir: [0, -1, 0.55], dist: (1.4 * S.a_start) / TAN_HF },
  waves: { dir: [0, -1, 0.75], dist: (1.6 * lam0) / TAN_HF },
  top: { dir: [0, -0.02, 1], dist: (2.2 * lam0) / TAN_HF },
};
const REF_DIST = CAMS.waves.dist;
const cam = { yaw: 0, pitch: 0, dist: 1 };
function setCam(name) {
  const c = CAMS[name], [x, y, z] = c.dir;
  cam.yaw = Math.atan2(y, x);
  cam.pitch = Math.atan2(z, Math.hypot(x, y));
  cam.dist = c.dist;
}
function camState() {
  const cp = Math.cos(cam.pitch);
  const pos = [cam.dist * cp * Math.cos(cam.yaw), cam.dist * cp * Math.sin(cam.yaw), cam.dist * Math.sin(cam.pitch)];
  const f = pos.map((v) => -v / cam.dist);
  let r = [f[1], -f[0], 0];                         // f x z
  const rl = Math.hypot(r[0], r[1]) || 1;
  r = [r[0] / rl, r[1] / rl, 0];
  const up = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  return { pos, basis: [r, up, f] };
}

// ---------------------------------------------------------------- state / UI
const P = new URLSearchParams(location.search);
const T_SPAN = S.anim_seconds;          // animation seconds for the whole inspiral (Blender: 12 s)
const HOLD = 1.5;                       // pause at contact before looping
const ACC_MAX = 64;                     // progressive AA frames when static
const st = { tAnim: parseFloat(P.get("t") || "0") * T_SPAN, playing: P.get("paused") !== "1", speed: 1 };
setCam(P.get("cam") || "waves");
if (P.get("zoom")) cam.dist *= parseFloat(P.get("zoom"));
if (P.get("yaw")) cam.yaw += (parseFloat(P.get("yaw")) * Math.PI) / 180;
if (P.get("pitch")) cam.pitch = (parseFloat(P.get("pitch")) * Math.PI) / 180;
for (const k of ["scale", "lensMode", "aa"]) if (P.get(k)) $(k).value = P.get(k);
for (const k of ["moving", "adaptive"]) if (P.get(k)) $(k).checked = P.get(k) === "1";

const ui = {
  play: $("play"), time: $("time"), speed: $("speed"), amp: $("amp"), exposure: $("exposure"), scale: $("scale"),
  lensMode: $("lensMode"), moving: $("moving"), adaptive: $("adaptive"), aa: $("aa"), plane: $("plane"), grid: $("grid"), tides: $("tides"),
};
const togglePlay = () => { st.playing = !st.playing; ui.play.textContent = st.playing ? "Pause" : "Play"; };
ui.play.onclick = togglePlay;
ui.play.textContent = st.playing ? "Pause" : "Play";
ui.time.oninput = () => { st.tAnim = parseFloat(ui.time.value) * T_SPAN; };
document.querySelectorAll("[data-cam]").forEach((b) => (b.onclick = () => setCam(b.dataset.cam)));
addEventListener("keydown", (e) => {
  if (e.key === " ") { togglePlay(); e.preventDefault(); }
  if (e.key in { 1: 0, 2: 0, 3: 0 }) setCam(["close", "waves", "top"][+e.key - 1]);
  if (e.key === "h") $("panel").style.display = $("panel").style.display === "none" ? "" : "none";
});

let drag = null;
canvas.addEventListener("pointerdown", (e) => { drag = [e.clientX, e.clientY]; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointerup", () => (drag = null));
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  cam.yaw -= (e.clientX - drag[0]) * 0.005;
  cam.pitch = Math.min(Math.max(cam.pitch + (e.clientY - drag[1]) * 0.005, -1.55), 1.55);
  drag = [e.clientX, e.clientY];
});
canvas.addEventListener("wheel", (e) => {
  cam.dist = Math.min(Math.max(cam.dist * Math.exp(e.deltaY * 0.001), 3 * S.stars[0].Rinf / TAN_HF * 0.3), 4 * CAMS.top.dist);
  e.preventDefault();
}, { passive: false });

function resize() {
  const s = parseFloat(ui.scale.value);
  $("scalev").textContent = s.toFixed(2) + "x";
  const w = Math.round(canvas.clientWidth * s), h = Math.round(canvas.clientHeight * s);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
}

// ---------------------------------------------------------------- frame
let last = performance.now(), fpsAcc = 0, fpsN = 0;
function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  fpsAcc += dt; fpsN++;
  if (fpsAcc > 0.5) { status.fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }

  st.speed = Math.pow(10, parseFloat(ui.speed.value));
  $("speedv").textContent = (S.slowdown / st.speed).toFixed(0) + "x slow";
  if (st.playing) {
    st.tAnim += dt * st.speed;
    if (st.tAnim > T_SPAN + HOLD) st.tAnim = 0;
    ui.time.value = Math.min(st.tAnim / T_SPAN, 1);
  }
  draw();
  status.frames++;
  status.ok = true;
  requestAnimationFrame(frame);
}

function draw() {
  resize();
  gl.viewport(0, 0, canvas.width, canvas.height);
  const t = S.t_start + Math.min(st.tAnim, T_SPAN) / S.slowdown;   // real time rel. contact [s]
  const I = insp(t);
  const eps = S.stars.map((s, k) => (1 + s.k2) * (S.stars[1 - k].M / s.M) * Math.pow(s.R / I.a, 3));
  const c = camState();
  accumTarget();
  const spp = +ui.aa.value;
  const key = JSON.stringify([c.pos, t, ui.amp.value, ui.exposure.value, ui.lensMode.value, ui.moving.checked, ui.adaptive.checked,
                              ui.plane.checked, ui.grid.checked, ui.tides.checked, spp, canvas.width, canvas.height]);
  accum.n = key === accum.key ? Math.min(accum.n + 1, ACC_MAX) : 1;
  accum.key = key;
  const n = accum.n;
  if (n > 1 && n === ACC_MAX) return blit();          // converged: nothing to draw
  gl.uniform2f(U.uJitter, n > 1 ? Math.random() - 0.5 : 0, n > 1 ? Math.random() - 0.5 : 0);
  gl.uniform1i(U.uSpp, spp);
  gl.uniform1i(U.uLensMode, +ui.lensMode.value);
  u1("uMoving", +ui.moving.checked);
  u1("uPhi", I.phi); u1("uOmega", Math.PI * I.f); u1("uA", I.a);
  u1v("uSpin", S.stars.map((s) => (2 * Math.PI * (t - S.t_start)) / s.P));
  u1("uLamLoc", C_KM / I.f);

  gl.uniform2f(U.uRes, canvas.width, canvas.height);
  gl.uniform3fv(U.uCamPos, c.pos);
  m3v("uCamBasis", c.basis);
  u1("uT", t);
  u1("uAmp", S.gw.amp_km * parseFloat(ui.amp.value) * cam.dist / REF_DIST);
  u1("uLbar", C_KM / I.f / (2 * Math.PI));
  u1("uPlane", +ui.plane.checked); u1("uGrid", +ui.grid.checked); u1("uTides", +ui.tides.checked);
  u1("uExposure", parseFloat(ui.exposure.value));
  const adaptive = ui.adaptive.checked && ui.lensMode.value === "2";
  if (adaptive) {
    coarseTarget();
    gl.bindFramebuffer(gl.FRAMEBUFFER, coarse.fb);
    gl.viewport(0, 0, coarse.w, coarse.h);
    gl.uniform1i(U.uPass, 1);
    coSamplers(7);                                   // unbound unit: no feedback loop with the targets
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    coSamplers(4);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }
  gl.uniform1i(U.uPass, adaptive ? 2 : 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, accum.fb);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);   // running mean: new/n + old(1 - 1/n)
  gl.blendColor(0, 0, 0, 1 / n);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.BLEND);
  blit();

  const orbitsLeft = -I.phi / (2 * Math.PI);
  $("readout").textContent =
    `t - t_contact  ${(t * 1e3).toFixed(2)} ms\n` +
    `f_GW           ${I.f.toFixed(0)} Hz\n` +
    `separation     ${I.a.toFixed(1)} km\n` +
    `orbits left    ${orbitsLeft.toFixed(2)}\n` +
    `tidal stretch  ${(eps[0] * 100).toFixed(2)} % / ${(eps[1] * 100).toFixed(2)} %\n` +
    `fps            ${status.fps.toFixed(0)}  (${canvas.width}x${canvas.height})\n` +
    `AA samples     ${accum.n * spp}`;
}

function blit() {
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, accum.fb);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  gl.blitFramebuffer(0, 0, accum.w, accum.h, 0, 0, accum.w, accum.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
}

// ---------------------------------------------------------------- start
addEventListener("load", async () => {
  try {
    const src = await (await fetch("scene.frag")).text();
    init(src);
    requestAnimationFrame((n) => { last = n; frame(n); });
  } catch (e) {
    if (!status.error) fail(String(e && e.stack || e));
  }
});
