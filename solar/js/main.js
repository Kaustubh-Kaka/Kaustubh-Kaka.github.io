// Solar System Explorer: real-time physically based renderer + UI.
import * as E from "./ephem.js";
import * as S from "./shaders.js";
import { v3, m3, DEG, AU } from "./ephem.js";

const $ = (s) => document.querySelector(s);
const DATA = "data/";
const qs = new URLSearchParams(location.search);
// Surface observer. Earth: geodetic (WGS84) latitude and height (km) above the ellipsoid; elsewhere
// planetocentric latitude and east longitude (IAU), standing on the reference ellipsoid.
const site = { body: "earth", name: "Pachmarhi, Madhya Pradesh", lat: 22.4675, lon: 78.4336, h: 1.067 };
const IST = 5.5 / 24;
const ECL = 23.4392911 * DEG;
const R_ECL = m3.rx(ECL);                      // ICRF -> ecliptic (rows)

// ------------------------------------------------------------------ GL setup
const canvas = $("#gl");
const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, premultipliedAlpha: false, powerPreference: "high-performance" });
if (!gl) { $("#loadmsg").textContent = "WebGL2 is not available."; throw new Error("webgl2"); }
gl.getExtension("EXT_color_buffer_float");
gl.getExtension("OES_texture_float_linear");
const ANISO = gl.getExtension("EXT_texture_filter_anisotropic");

function compile(vs, fs) {
  const mk = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      console.error(log, src.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n"));
      throw new Error(log);
    }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const cache = {};
  const loc = (n) => (n in cache ? cache[n] : (cache[n] = gl.getUniformLocation(p, n)));
  return {
    p, use() { gl.useProgram(p); return this; },
    f(n, ...v) { const l = loc(n); if (l) gl[`uniform${v.length}f`](l, ...v); return this; },
    fv(n, a) { const l = loc(n); if (l) gl[`uniform${a.length}fv`](l, a); return this; },
    v4a(n, a) { const l = loc(n); if (l) gl.uniform4fv(l, a); return this; },
    i(n, v) { const l = loc(n); if (l) gl.uniform1i(l, v); return this; },
    m3(n, m) { const l = loc(n); if (l) gl.uniformMatrix3fv(l, false, m3.T(m)); return this; },
    tex(n, unit, t, target = gl.TEXTURE_2D) { const l = loc(n); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t); if (l) gl.uniform1i(l, unit); return this; },
  };
}
function makeTex(w, h, ifmt, fmt, type, data = null, filter = gl.LINEAR, wrap = gl.CLAMP_TO_EDGE) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter === gl.LINEAR_MIPMAP_LINEAR ? gl.LINEAR : filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
function makeFbo(w, h, ifmt = gl.RGBA16F, filter = gl.LINEAR) {
  const t = makeTex(w, h, ifmt, ifmt === gl.R16F || ifmt === gl.R32F ? gl.RED : gl.RGBA, gl.FLOAT, null, filter);
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
  return { t, f, w, h };
}
const grey = makeTex(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([128, 128, 128, 255]));
function loadImageTex(url, onload, raw = false) {
  const t = { tex: grey, ready: false, mean: [0.5, 0.5, 0.5] };
  const img = new Image();
  img.onload = () => {
    const tx = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tx);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    // data maps (relief) must reach the shader byte for byte
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, raw ? gl.NONE : gl.BROWSER_DEFAULT_WEBGL);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (ANISO) gl.texParameterf(gl.TEXTURE_2D, ANISO.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    // mean colour (linear) for point rendering
    const c = document.createElement("canvas"); c.width = 16; c.height = 8;
    const x = c.getContext("2d"); x.drawImage(img, 0, 0, 16, 8);
    const d = x.getImageData(0, 0, 16, 8).data; const m = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) m[k] += Math.pow(d[i + k] / 255, 2.2);
    t.mean = m.map((v) => v / (d.length / 4));
    t.tex = tx; t.ready = true; onload && onload();
  };
  img.onerror = () => { t.failed = true; t.ready = true; console.warn("texture failed", url); };
  img.src = url;
  return t;
}

// ------------------------------------------------------------------ programs
const P = {
  trans: compile(S.FULL_VS, S.TRANS_FS), ms: compile(S.FULL_VS, S.MS_FS),
  sky: compile(S.FULL_VS, S.SKY_FS), star: compile(S.STAR_VS, S.STAR_FS),
  body: compile(S.BODY_VS, S.BODY_FS), point: compile(S.BODY_VS, S.POINT_FS),
  line: compile(S.LINE_VS, S.LINE_FS),
  skyline: compile(S.SKYLINE_VS, S.SKYLINE_FS), grid: compile(S.FULL_VS, S.GRID_FS),
  corona: compile(S.BODY_VS, S.CORONA_FS), cork: compile(S.BODY_VS, S.CORK_FS), cortex: compile(S.FULL_VS, S.CORTEX_FS),
  lum: compile(S.FULL_VS, S.LUM_FS), adapt: compile(S.FULL_VS, S.ADAPT_FS),
  down: compile(S.FULL_VS, S.DOWN_FS), up: compile(S.FULL_VS, S.UP_FS), tone: compile(S.FULL_VS, S.TONE_FS),
};
const vaoEmpty = gl.createVertexArray();
function fullscreen() { gl.bindVertexArray(vaoEmpty); gl.drawArrays(gl.TRIANGLES, 0, 3); }
// the corona's angular structure on the Sun's rotating frame: a cube map baked once (see CORTEX_FS)
const corTex = (() => {
  const n = 512, t = gl.createTexture(), f = gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, t);
  gl.texStorage2D(gl.TEXTURE_CUBE_MAP, Math.log2(n) + 1, gl.RGBA8, n, n);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.viewport(0, 0, n, n);
  P.cortex.use();
  for (let i = 0; i < 6; i++) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, t, 0);
    P.cortex.i("uFace", i); fullscreen();
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(f);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, t); gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
  return t;
})();

// atmosphere LUTs (once)
const lutT = makeFbo(256, 64), lutMS = makeFbo(32, 32);
gl.disable(gl.BLEND);
gl.bindFramebuffer(gl.FRAMEBUFFER, lutT.f); gl.viewport(0, 0, 256, 64);
P.trans.use().f("uSize", 256, 64); fullscreen();
gl.bindFramebuffer(gl.FRAMEBUFFER, lutMS.f); gl.viewport(0, 0, 32, 32);
P.ms.use().f("uSize", 32, 32).tex("uTrans", 0, lutT.t); fullscreen();

// ------------------------------------------------------------------ data
const prog = $("#loading .bar div");
let nLoaded = 0; const nTotal = 8;
const step = (msg) => { nLoaded++; prog.style.width = `${(100 * nLoaded) / nTotal}%`; $("#loadmsg").textContent = msg; };
const fetchBin = async (u) => (await fetch(DATA + u)).arrayBuffer();
const fetchJson = async (u) => (await fetch(DATA + u)).json();
const [emeta, ebuf, BODIES, starBuf, starNames, mwBuf, ringBuf] = await Promise.all([
  fetchJson("ephem.json").then((x) => (step("ephemeris"), x)), fetchBin("ephem.bin").then((x) => (step("simulation tables"), x)),
  fetchJson("bodies.json").then((x) => (step("bodies"), x)), fetchBin("stars.bin").then((x) => (step("112,000 stars"), x)),
  fetchJson("stars_names.json").then((x) => (step("star names"), x)), fetchBin("milkyway.bin").then((x) => (step("Milky Way"), x)),
  fetchBin("rings.bin").then((x) => (step("Saturn's rings"), x)),
]);
const RELIEF_META = await fetchJson("relief.json").then((x) => (step("relief"), x)).catch(() => ({}));
const eph = new E.Ephemeris(emeta, ebuf);
const KEYS = Object.keys(BODIES);
const [JD_MIN, JD_MAX] = eph.range().map((j) => j - E.TT_UTC / 86400);
const clampJd = (j) => Math.max(JD_MIN, Math.min(JD_MAX, j));
const JD_EPOCH = emeta.jd0_utc;

const starArr = new Float32Array(starBuf);
const NSTAR = starArr.length / 6;
const starVao = gl.createVertexArray();
gl.bindVertexArray(starVao);
const sb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, sb); gl.bufferData(gl.ARRAY_BUFFER, starArr, gl.STATIC_DRAW);
gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0);
gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 16);
gl.bindVertexArray(null);

const mwTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, mwTex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, 2048, 1024, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, new Uint32Array(mwBuf));
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
const ringTex = makeTex(2048, 1, gl.RGBA16F, gl.RGBA, gl.FLOAT, new Float32Array(ringBuf), gl.LINEAR);

// textures: load everything with a map in the background, the focus first
const TEX = {};
for (const k of KEYS) if (BODIES[k].tex) TEX[k] = loadImageTex(DATA + BODIES[k].tex);
const EARTHX = { clouds: loadImageTex(DATA + "tex/earth_clouds.jpg"), lights: loadImageTex(DATA + "tex/earth_lights.jpg"), ocean: loadImageTex(DATA + "tex/earth_ocean.jpg") };
const HMI = loadImageTex(DATA + "tex/sun_hmi.png", null, true);
// relief maps (Moon: LRO LOLA, Mars: MGS MOLA) are large; fetched the first time the body is close
const RELIEF = {};
function reliefFor(k, diskPx) {
  const m = RELIEF_META[k];
  if (!m || !opt.relief) return null;
  if (!RELIEF[k] && diskPx > 60) RELIEF[k] = loadImageTex(DATA + m.tex, null, true);
  return RELIEF[k] && RELIEF[k].ready && !RELIEF[k].failed ? RELIEF[k] : null;
}
// horizon maps: 6 RGB images -> one RGBA8 2D-array texture (16 directions, 3 per layer)
const HOR = {};
const dummyArr = (() => {
  const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  return t;
})();
function horFor(k, diskPx) {
  const m = RELIEF_META[k];
  if (!m || !m.hor || !opt.relief) return null;
  if (!HOR[k] && diskPx > 60) {
    const t = HOR[k] = { ready: false, tex: null };
    const imgs = m.hor.map((u) => { const im = new Image(); im.src = DATA + u; return im; });
    Promise.all(imgs.map((im) => im.decode())).then(() => {
      const w = imgs[0].width, h = imgs[0].height, lv = Math.floor(Math.log2(Math.max(w, h))) + 1;
      const tx = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, tx);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, lv, gl.RGBA8, w, h, imgs.length);
      imgs.forEach((im, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, im));
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (ANISO) gl.texParameterf(gl.TEXTURE_2D_ARRAY, ANISO.TEXTURE_MAX_ANISOTROPY_EXT, 8);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
      t.tex = tx; t.ready = true;
    }).catch((e) => { t.failed = true; t.ready = true; console.warn("horizon maps failed", k, e); });
  }
  return HOR[k] && HOR[k].ready && !HOR[k].failed ? HOR[k] : null;
}
// higher-resolution colour maps, fetched when the body first fills the screen
const TEXHI = {};
function texFor(k, diskPx) {
  if (BODIES[k].texhi && !TEXHI[k] && diskPx > 350) TEXHI[k] = loadImageTex(DATA + BODIES[k].texhi);
  return TEXHI[k] && TEXHI[k].ready && !TEXHI[k].failed ? TEXHI[k] : TEX[k];
}

// Haze shells, rendered in single scattering above the surface / cloud deck (BODY_FS haze()):
// H scale height km, tau vertical optical depth at the base, g Henyey-Greenstein asymmetry, w single-
// scattering albedo; l2 = optional Gaussian layer [altitude km, sigma km, tau, g] with albedo w2;
// ball = height of the visible deck above the solid radius (Venus cloud tops, Titan's opaque haze).
//  Mars: dust, northern spring (Ls ~40 deg in Dec 2026), clear season tau ~0.3-0.5 (MER/MSL), H 11 km,
//        g 0.65 (Wolff et al. 2009); w is an effective single-scattering albedo that folds in the
//        reddening of multiple scattering (the butterscotch sky); water-ice haze near 45 km.
//  Venus: sub-micron upper haze above the ~70 km cloud tops, H 4.5 km (Wilquet et al. 2009).
//  Titan: main haze H ~65 km above an opaque level ~120 km up; detached haze near 500 km
//        (Cassini ISS, West et al. 2011), bluer (smaller particles).
//  Pluto: blue haze, H ~50 km, line-of-sight tau ~0.15 near the limb (New Horizons, Gladstone 2016).
//  Giants: thin stratospheric hazes that soften and brighten the limb at high phase.
const HAZE = {
  mars: { H: 11, tau: 0.3, g: 0.65, w: [0.95, 0.62, 0.35], l2: [45, 8, 0.015, 0.6], w2: [0.95, 0.97, 1.0], n: 24 },
  venus: { ball: 70, H: 4.5, tau: 0.15, g: 0.72, w: [1.0, 0.97, 0.9], n: 16 },
  titan: { ball: 120, H: 65, tau: 0.35, g: 0.65, w: [0.95, 0.75, 0.45], l2: [380, 25, 0.008, 0.5], w2: [0.7, 0.8, 1.0], n: 40 },
  pluto: { H: 50, tau: 0.012, g: 0.65, w: [0.55, 0.75, 1.0], n: 24 },
  jupiter: { H: 25, tau: 0.06, g: 0.6, w: [0.95, 0.9, 0.82], n: 16 },
  saturn: { H: 50, tau: 0.06, g: 0.6, w: [0.97, 0.93, 0.82], n: 16 },
  uranus: { H: 40, tau: 0.05, g: 0.6, w: [0.85, 0.95, 1.0], n: 16 },
  neptune: { H: 40, tau: 0.05, g: 0.6, w: [0.8, 0.9, 1.0], n: 16 },
};
for (const k in HAZE) {
  const h = HAZE[k];
  h.l2 = h.l2 || [0, 1, 0, 0]; h.w2 = h.w2 || [0, 0, 0]; h.ball = h.ball || 0;
  h.top = Math.max(6 * h.H, h.l2[0] + 3 * h.l2[1]);
  // the maps / photometric albedos were measured through the haze: undo the nadir round trip
  const T0 = Math.exp(-h.tau - h.l2[2]), wb = (h.w[0] + h.w[1] + h.w[2]) / 3;
  h.comp = 1 / ((T0 + (1 - T0) * 0.6 * wb) * T0);
}
const visRadii = (k) => { const b = BODIES[k], h = HAZE[k]; return h ? b.radii.map((r) => r + h.ball) : b.radii; };
// SDO/HMI "latest" image time: the download (2026-12-17 ~23:20 UTC); solar features then rotate with the Sun
const JD_HMI = 2461392.472;

// ------------------------------------------------------------------ state
const opt = { orbits: true, labels: true, stars: true, milkyway: true, atmo: true, lights: true, bloom: true, autoexp: true, eye: true, relief: true, corona: true,
  cons: false, bounds: false, eqgrid: false, azgrid: false, ecl: false };
// Eye exposure: a star of V = LIM_MAG peaks at 3% of display white before tone mapping (about
// 2% after the ACES toe, ~45/255 on screen: just visible) for a reference pixel (50 deg field on
// 900 px). Zooming in (smaller pixels) shows fainter stars, as binoculars do.
const LIM_MAG = 6.5;
const REF_PIX = (2 * Math.tan(25 * DEG)) / 900;
const EYE_E = (0.03 * REF_PIX ** 2) / (1361 * 10 ** (-0.4 * (LIM_MAG + 26.74)) / (2 * Math.PI * 0.75 * 0.75));
const st = {
  jd: qs.has("jd") ? +qs.get("jd") : JD_EPOCH, rate: 0, playing: false,
  focus: qs.get("focus") || "earth", dist: 42000, yaw: -1.2, pitch: 0.25, fov: 50 * DEG,
  tgt: null, flight: null, ground: qs.has("ground"), gAz: 80 * DEG, gAlt: 35 * DEG, gFov: 70 * DEG,
  ev: 0, scale: 1, selected: null, T: {},
};
const RATE_P = [1, 10, 60, 600, 3600, 21600, 86400, 604800, 2629800, 31557600];
const RATES = [...RATE_P.map((r) => -r).reverse(), 0, ...RATE_P], RATE0 = RATE_P.length;
let rateIdx = RATE0;
const rateName = (r) => {
  if (r === 0) return "paused";
  const a = Math.abs(r), s = r < 0 ? "-" : "";
  if (a === 1) return r < 0 ? "reverse real time" : "real time";
  const n = [[31557600, "year"], [2629800, "month"], [604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
  for (const [v, nm] of n) if (a >= v) { const k = a / v; return `${s}${k} ${nm}${k === 1 ? "" : "s"} / s`; }
  return `${r}x`;
};

// ------------------------------------------------------------------ physics helpers
let SV = null;      // current barycentric states {key: {p, v}}
const jdTdb = () => st.jd + E.TT_UTC / 86400;
function orientation(k) { return E.bodyMatrix(k, jdTdb()); }
function lunarPhaseFactor(aDeg) { return Math.pow(10, -0.4 * (0.026 * aDeg + 4e-9 * Math.pow(aDeg, 4))); }
function lambertPhase(a) { return (Math.sin(a) + (Math.PI - a) * Math.cos(a)) / Math.PI; }
function bodyAlbedoScale(b) {
  if (b.style === "gas" || b.style === "venus") return b.albedo * (2 * b.minnaert + 1) / 2;
  if (b.style === "titan") return b.albedo * (2 * 0.95 + 1) / 2;
  return b.albedo;       // lunar-Lambert with L = 1 at opposition: p = A
}
// disk-integrated irradiance (W/m2, per channel) at the observer from body k
function bodyFlux(k, obs) {
  const b = BODIES[k];
  if (k === "sun") { const d = v3.len(v3.sub(SV.sun.p, obs)); return [1, 1, 1].map((c) => c * 1361 * (AU / d) ** 2); }
  const toSun = v3.sub(SV.sun.p, SV[k].p), toObs = v3.sub(obs, SV[k].p);
  const rs = v3.len(toSun), ro = v3.len(toObs);
  const a = Math.acos(Math.max(-1, Math.min(1, v3.dot(toSun, toObs) / (rs * ro))));
  const Es = 1361 * (AU / rs) ** 2;
  const phi = b.style === "gas" || b.style === "venus" || b.style === "titan" || b.style === "earth" ? lambertPhase(a) : lunarPhaseFactor(a / DEG);
  const F = Es * b.albedo * phi * (b.r_mean / ro) ** 2;
  const m = TEX[k] && TEX[k].ready ? TEX[k].mean : k === "venus" ? [1, 0.96, 0.86] : k === "earth" ? [0.55, 0.62, 0.8] : [1, 1, 1];
  const l = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
  return m.map((c) => (F * c) / l);
}
const vmag = (F) => -26.74 - 2.5 * Math.log10((0.2126 * F[0] + 0.7152 * F[1] + 0.0722 * F[2]) / 1361);

// ------------------------------------------------------------------ camera
const cam = { p: [0, 0, 0], r: [1, 0, 0], u: [0, 1, 0], f: [0, 0, 1], fov: 50 * DEG, beta: [0, 0, 0], up: [0, 0, 1], camRAtm: 0, inAtmo: false };
function eclDir(yaw, pitch) {             // direction in ICRF from ecliptic yaw/pitch
  const e = [Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch)];
  return m3.tmulv(R_ECL, e);
}
// observer frame (ICRF): position relative to the body's centre, local up / east / north
function siteFrame(jd = st.jd) {
  const k = site.body, la = site.lat * DEG, lo = site.lon * DEG;
  let M, posB, upB;
  if (k === "earth") {
    M = E.earthMatrix(jd);                          // ICRF -> ITRS
    posB = E.geodeticToItrs(site.lat, site.lon, site.h + 0.0015);
    upB = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  } else {
    M = E.bodyMatrix(k, jd + E.TT_UTC / 86400);    // ICRF -> body-fixed (IAU)
    const r = BODIES[k].radii, u = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
    const p = v3.mul(u, 1 / Math.hypot(u[0] / r[0], u[1] / r[1], u[2] / r[2]));
    upB = v3.norm([p[0] / r[0] ** 2, p[1] / r[1] ** 2, p[2] / r[2] ** 2]);
    posB = v3.add(p, v3.mul(upB, (site.h || 0) + 0.0017));
  }
  const e0 = [-Math.sin(lo), Math.cos(lo), 0];
  const eastB = v3.norm(v3.sub(e0, v3.mul(upB, v3.dot(e0, upB)))), northB = v3.cross(upB, eastB);
  return { pos: m3.tmulv(M, posB), up: m3.tmulv(M, upB), east: m3.tmulv(M, eastB), north: m3.tmulv(M, northB), M };
}
const obsKey = () => (st.ground ? site.body : null);
const earthSky = () => st.ground && site.body === "earth" && opt.atmo;
// standing under a bright sky (Earth, Mars): the eye adapts to sky and ground (background layer). On an
// airless (or nearly airless) body the sky stays black: the ground is metered like any lit body and the
// stars keep the dark-adapted exposure, as in space.
const skyObs = () => st.ground && opt.atmo && (site.body === "earth" || site.body === "mars");
const siteShort = () => site.name.split(",")[0];
// local solar time at the observer (hours): the Sun's hour angle, in the sense the body turns
function localSolarTime() {
  // the Sun's longitude east of the site meridian, about the body's axis
  const lo = site.lon * DEG, mer = [Math.cos(lo), Math.sin(lo), 0], east = [-Math.sin(lo), Math.cos(lo), 0];
  const sun = (jd) => {
    const s = siteFrame(jd), sv = eph.states(jd + E.TT_UTC / 86400);
    const d = m3.mulv(s.M, v3.sub(sv.sun.p, sv[site.body].p));
    return Math.atan2(v3.dot(d, east), v3.dot(d, mer));
  };
  const h0 = sun(st.jd), h1 = sun(st.jd + 1 / 1440);
  const turn = Math.atan2(Math.sin(h1 - h0), Math.cos(h1 - h0)) < 0 ? 1 : -1;   // Sun moves west: prograde
  return (((12 - turn * h0 / DEG / 15) % 24) + 24) % 24;
}
function focusPos(k) { return SV[k].p; }
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const ease = (x) => x * x * x * (x * (x * 6 - 15) + 10);             // smootherstep: C2, no jerk
function slerp(a, b, t) {
  let d = clamp(v3.dot(a, b), -1, 1);
  if (d < -0.9999) { b = v3.norm(v3.add(b, v3.mul(v3.norm(v3.cross(a, [0.3, 0.5, 0.8])), 0.02))); d = v3.dot(a, b); }
  const th = Math.acos(d);
  if (th < 1e-6) return a;
  const sn = Math.sin(th);
  return v3.add(v3.mul(a, Math.sin((1 - t) * th) / sn), v3.mul(b, Math.sin(t * th) / sn));
}
const ECL_N = m3.tmulv(R_ECL, [0, 0, 1]);
function setBasis(f, up) { cam.f = v3.norm(f); cam.r = v3.norm(v3.cross(cam.f, up)); cam.u = v3.cross(cam.r, cam.f); cam.up = up; }
function yawPitchOf(dir) { const e = m3.mulv(R_ECL, dir); return [Math.atan2(e[1], e[0]), Math.asin(clamp(e[2], -1, 1))]; }
function updateCamera(dt) {
  const k = 1 - Math.exp(-dt * 11);                 // damping of mouse / wheel input
  const T = st.T;
  if (st.ground) {
    st.gAz += (T.gAz - st.gAz) * k; st.gAlt += (T.gAlt - st.gAlt) * k;
    st.gFov = Math.exp(Math.log(st.gFov) + (Math.log(T.gFov) - Math.log(st.gFov)) * k);
    const s = siteFrame();
    cam.p = v3.add(SV[site.body].p, s.pos);
    const f = v3.add(v3.add(v3.mul(s.north, Math.cos(st.gAlt) * Math.cos(st.gAz)), v3.mul(s.east, Math.cos(st.gAlt) * Math.sin(st.gAz))), v3.mul(s.up, Math.sin(st.gAlt)));
    setBasis(f, s.up);
    cam.fov = st.gFov;
    // observer velocity for aberration: the body's barycentric velocity + its rotation at the site
    const vrot = v3.mul(v3.sub(siteFrame(st.jd + 0.5 / 86400).pos, siteFrame(st.jd - 0.5 / 86400).pos), 1);
    cam.beta = v3.mul(v3.add(SV[site.body].v, vrot), 1 / E.C_KM_S);
    return;
  }
  cam.beta = [0, 0, 0];
  if (st.flight) {
    // spiral in on the target: distance falls exponentially (the target grows at a steady rate),
    // the viewing side swings toward the lit hemisphere, and the view turns to the target first
    const F = st.flight;
    F.t = Math.min(1, F.t + dt / F.dur);
    const u = F.t;
    const sMove = ease(clamp((u - 0.1) / 0.9, 0, 1)), sDir = ease(u), sLook = ease(clamp(u / 0.32, 0, 1));
    const tp = SV[F.to].p;
    const dir = slerp(F.dir0, F.dir1, sDir);
    const r = Math.exp(Math.log(F.r0) + (Math.log(F.r1) - Math.log(F.r0)) * sMove);
    st.dist = r;
    cam.p = v3.add(tp, v3.mul(dir, r));
    setBasis(slerp(F.f0, v3.mul(dir, -1), sLook), ECL_N);
    cam.fov = st.fov;
    if (u >= 1) endFlight();
    return;
  }
  st.yaw += (T.yaw - st.yaw) * k; st.pitch += (T.pitch - st.pitch) * k;
  const minD = BODIES[st.focus].radii[0] * 1.05 + 0.5;
  T.dist = Math.max(T.dist, minD);
  st.dist = Math.max(minD, Math.exp(Math.log(st.dist) + (Math.log(T.dist) - Math.log(st.dist)) * k));
  st.fov = Math.exp(Math.log(st.fov) + (Math.log(T.fov) - Math.log(st.fov)) * k);
  const dir = eclDir(st.yaw, st.pitch);
  cam.p = v3.add(SV[st.focus].p, v3.mul(dir, st.dist));
  setBasis(v3.mul(dir, -1), ECL_N);
  cam.fov = st.fov;
}
function endFlight() {
  // hand over to the orbit camera exactly where the flight is
  const F = st.flight;
  if (!F) return;
  const rel = v3.sub(cam.p, SV[F.to].p), r = v3.len(rel);
  st.focus = F.to; st.flight = null;
  [st.yaw, st.pitch] = yawPitchOf(v3.mul(rel, 1 / r));
  st.dist = r;
  if (v3.dot(cam.f, v3.mul(rel, -1 / r)) < 0.99999) { /* grabbed mid-turn: keep looking at the target */ }
  syncT();
}
function syncT() { Object.assign(st.T, { yaw: st.yaw, pitch: st.pitch, dist: st.dist, fov: st.fov, gAz: st.gAz, gAlt: st.gAlt, gFov: st.gFov }); }
function viewDist(k, close = false) {
  const b = BODIES[k];
  return close ? b.radii[0] * 3.2 : Math.max(b.radii[0] * 6, k === "sun" ? 4e6 : b.rings ? b.rings.r1 * 3.5 : 0);
}
function flyTo(k, close = false) {
  if (st.ground) setGround(false);
  if (st.flight) endFlight();
  const tp = SV[k].p;
  const rel0 = v3.sub(cam.p, tp), r0 = Math.max(v3.len(rel0), 1);
  const dir0 = v3.mul(rel0, 1 / r0);
  const r1 = viewDist(k, close);
  // arrive on the side we come from, swung toward the Sun so the lit face shows, a little above the ecliptic
  let dir1 = dir0;
  if (k !== "sun") {
    const sun = v3.norm(v3.sub(SV.sun.p, tp));
    dir1 = v3.norm(v3.add(v3.add(dir0, v3.mul(sun, 1.1)), v3.mul(ECL_N, 0.35)));
  }
  const turn = Math.acos(clamp(v3.dot(cam.f, v3.mul(dir0, -1)), -1, 1));
  const dur = clamp(1.3 + 0.28 * Math.abs(Math.log(r0 / r1)) + 0.7 * turn / Math.PI, 1.4, 6.5);
  st.flight = { to: k, t: 0, dur, r0, r1, dir0, dir1, f0: cam.f.slice() };
  select(k);
}

// sky-view LUT for the observer's own atmosphere / haze (BODY_FS skyLut): L and T, two targets
const LUT_W = 256, LUT_H = 128;
const skyLutF = (() => {
  const mk = () => { const t = makeTex(LUT_W, LUT_H, gl.RGBA16F, gl.RGBA, gl.FLOAT, null, gl.LINEAR, gl.REPEAT); return t; };
  const t0 = mk(), t1 = mk(), f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t0, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, t1, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { f, t0, t1 };
})();

// ------------------------------------------------------------------ framebuffers
let W = 0, H = 0, hdr, corK, lumF, bloomF = [], adaptF = [makeFbo(1, 1, gl.RGBA32F, gl.NEAREST), makeFbo(1, 1, gl.RGBA32F, gl.NEAREST)], adaptI = 0;
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5) * st.scale;
  const w = Math.max(64, Math.round(innerWidth * dpr)), h = Math.max(64, Math.round(innerHeight * dpr));
  if (w === W && h === H) return;
  W = w; H = h; canvas.width = w; canvas.height = h;
  for (const x of [hdr, corK, lumF, ...bloomF]) if (x) { gl.deleteTexture(x.t); gl.deleteFramebuffer(x.f); }
  hdr = makeFbo(W, H);
  corK = makeFbo(Math.max(1, W >> 1), Math.max(1, H >> 1));
  lumF = makeFbo(256, 256, gl.RGBA16F, gl.LINEAR_MIPMAP_LINEAR);
  bloomF = [];
  let bw = W >> 1, bh = H >> 1;
  for (let i = 0; i < 6 && bw > 8 && bh > 8; i++) { bloomF.push(makeFbo(bw, bh)); bw >>= 1; bh >>= 1; }
}

// ------------------------------------------------------------------ orbits
const orbitCache = {};
// Orbit lines: the osculating conic (instantaneous Keplerian ellipse relative to the parent),
// which always passes through the body; sampled uniformly in eccentric anomaly so eccentric
// orbits stay smooth near periapsis. Rebuilt whenever simulated time moves.
function orbitFor(k) {
  const b = BODIES[k], parent = b.parent;
  if (!parent || !SV[parent]) return null;
  const c = orbitCache[k];
  if (c && c.jd === st.jd) return c;
  const r = v3.sub(SV[k].p, SV[parent].p), v = v3.sub(SV[k].v, SV[parent].v);
  const mu = BODIES[parent].gm + b.gm;
  const rn = v3.len(r), a = 1 / (2 / rn - v3.dot(v, v) / mu);
  if (!(a > 0)) return null;
  const h = v3.cross(r, v);
  const ev = v3.sub(v3.mul(v3.cross(v, h), 1 / mu), v3.mul(r, 1 / rn));
  const e = Math.min(v3.len(ev), 0.999);
  const Pd = e > 1e-6 ? v3.mul(ev, 1 / v3.len(ev)) : v3.mul(r, 1 / rn);
  const Qd = v3.norm(v3.cross(v3.norm(h), Pd));
  const N = 360, pts = c ? c.pts : new Float32Array(N * 3), bb = Math.sqrt(1 - e * e);
  for (let i = 0; i < N; i++) {
    const E = (2 * Math.PI * i) / (N - 1);
    const x = Math.cos(E) - e, y = bb * Math.sin(E);       // in units of a
    for (let j = 0; j < 3; j++) pts[3 * i + j] = x * Pd[j] + y * Qd[j];
  }
  const buf = c ? c.buf : gl.createBuffer(), vao = c ? c.vao : gl.createVertexArray();
  gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, pts, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0); gl.bindVertexArray(null);
  return (orbitCache[k] = { jd: st.jd, buf, vao, pts, n: N, scale: a, a, e });
}

// ------------------------------------------------------------------ frame
let lastT = performance.now(), fpsAvg = 60, frameN = 0;
const lbl = {};
function project(pw) {        // world point -> [px x, px y (top-left origin), depth], null if behind
  const d = v3.sub(pw, cam.p);
  const z = v3.dot(d, cam.f);
  if (z <= 0) return null;
  const th = Math.tan(cam.fov / 2), asp = W / H;
  const x = v3.dot(d, cam.r) / (z * th * asp), y = v3.dot(d, cam.u) / (z * th);
  return [(x * 0.5 + 0.5) * innerWidth, (0.5 - y * 0.5) * innerHeight, z, x, y];
}
// ?prof=1: per-pass wall time (CPU + GPU: gl.finish() after each pass), averaged in window.__prof.
// Firefox has no GPU timer queries; the syncs slow the frame, so read the split, not the total.
const PROF = qs.has("prof") ? { acc: {}, n: 0, t: 0 } : null;
function mark(name) {
  if (!PROF) return;
  gl.finish();
  const t = performance.now();
  if (name) PROF.acc[name] = (PROF.acc[name] || 0) + t - PROF.t;
  PROF.t = t;
}
function frame(now) {
  const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
  fpsAvg = fpsAvg * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
  if (st.playing) st.jd = clampJd(st.jd + (RATES[rateIdx] * dt) / 86400);
  else if (TL.vel) { // fling of the time ruler
    st.jd = clampJd(st.jd + TL.vel * dt);
    TL.vel *= Math.exp(-dt * 3.5);
    if (st.jd <= JD_MIN || st.jd >= JD_MAX || (Math.abs(TL.vel) * 86400) / TL.span < 0.02) TL.vel = 0;
  }
  if (PROF) { PROF.n++; mark(null); }
  SV = eph.states(jdTdb());
  // light-time + aberration for the ground observer (apparent places)
  updateCamera(dt);
  if (st.ground) {
    const obs = cam.p;
    // light time: one ephemeris evaluation per system, at its primary's light time, then each body
    // corrected by its own (small) difference with its velocity: < 1 m error for the moons
    const S2 = {};
    const prim = (k) => (BODIES[k].kind === "moon" && k !== "moon" ? BODIES[k].parent : k);
    const byPrim = {};
    for (const k of KEYS) (byPrim[prim(k)] ||= []).push(k);
    for (const [pk, ks] of Object.entries(byPrim)) {
      const lt0 = v3.len(v3.sub(SV[pk].p, obs)) / E.C_KM_S;
      const s2 = eph.states(jdTdb() - lt0 / 86400);
      for (const k of ks) {
        const dlt = v3.len(v3.sub(SV[k].p, obs)) / E.C_KM_S - lt0;
        S2[k] = { p: v3.sub(s2[k].p, v3.mul(s2[k].v, dlt)), v: s2[k].v };
      }
    }
    // apparent places: annual + diurnal aberration (first order), then refraction
    const up = cam.up, refr = earthSky();
    for (const k of KEYS) {
      if (k === site.body) continue;
      const rel = v3.sub(S2[k].p, obs), d = v3.len(rel);
      let u = v3.norm(v3.add(v3.mul(rel, 1 / d), cam.beta));
      const s = v3.dot(u, up), alt = Math.asin(Math.max(-1, Math.min(1, s)));
      if (refr && alt > -2 * DEG) {
        const hor = v3.norm(v3.sub(u, v3.mul(up, s))), a2 = alt + E.refraction(alt);
        u = v3.add(v3.mul(hor, Math.cos(a2)), v3.mul(up, Math.sin(a2)));
      }
      SV[k] = { p: v3.add(obs, v3.mul(u, d)), v: S2[k].v };
    }
  }
  // dynamic resolution
  frameN++;
  if (frameN % 30 === 0 && !qs.has("scale")) {
    if (fpsAvg < 40 && st.scale > 0.5) { st.scale = Math.max(0.5, st.scale - 0.1); }
    else if (fpsAvg > 57 && st.scale < 1) { st.scale = Math.min(1, st.scale + 0.05); }
  }
  if (qs.has("scale")) st.scale = +qs.get("scale");
  resize();
  mark("cpu: ephemeris, camera");
  render(dt);
  updateUi();
  mark("cpu: labels, UI");
  if (PROF && PROF.n % 120 === 0) {
    window.__prof = Object.fromEntries(Object.entries(PROF.acc).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, +(v / PROF.n).toFixed(2)]));
  }
  requestAnimationFrame(frame);
}

// pre-exposure: layer 0 = resolved bodies, 1 = background (see EXP in shaders.js)
function setExp(p, ch) { p.tex("uExpT", 9, adaptF[adaptI].t).i("uExpCh", ch); }
function setCommon(p) {
  const th = Math.tan(cam.fov / 2);
  p.fv("uCamR", cam.r).fv("uCamU", cam.u).fv("uCamF", cam.f).f("uTan", th * W / H, th).f("uView", W, H);
}

function render(dt) {
  const th = Math.tan(cam.fov / 2);
  const pix = (2 * th) / H;                         // rad / px at the centre
  // Point sources (stars, unresolved bodies) are drawn with a PSF of 0.75 CSS px and scaled per
  // CSS pixel, so render scale and screen density do not change how bright they look. A field
  // wider than the eye reference (50 deg on 900 px) counts as the naked eye, not as a reducer;
  // a narrower one magnifies and shows fainter stars, as binoculars do.
  const kCss = innerHeight / H;
  const pixSr = (Math.min((2 * th) / innerHeight, REF_PIX) * kCss) ** 2;
  cam.sigPt = Math.max(0.6, 0.75 / kCss);
  // Earth atmosphere geometry for the camera
  const q = m3.mulv(E.earthMatrix(st.jd), v3.sub(cam.p, SV.earth.p)), rad = BODIES.earth.radii;
  const qn = v3.len(q), hCam = qn * (1 - 1 / Math.hypot(q[0] / rad[0], q[1] / rad[1], q[2] / rad[2]));
  cam.camRAtm = 6371.0 + Math.max(hCam, 0.001);
  const ground = earthSky() ? 1 : 0;              // inside Earth's air: extinction, refraction, sky
  cam.groundI = ground;
  const obsK = obsKey();

  gl.bindFramebuffer(gl.FRAMEBUFFER, hdr.f); gl.viewport(0, 0, W, H);
  gl.disable(gl.BLEND);
  mark("cpu: setup");
  // sky
  P.sky.use(); setCommon(P.sky);
  P.sky.tex("uMW", 0, mwTex).tex("uTrans", 1, lutT.t).f("uMWScale", opt.milkyway ? 1 : 0).fv("uBeta", cam.beta)
    .i("uGround", ground).fv("uUp", cam.up).f("uCamRAtm", cam.camRAtm);
  setExp(P.sky, 1);
  fullscreen();
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
  mark("sky");
  if (opt.stars) {
    P.star.use(); setCommon(P.star);
    P.star.fv("uBeta", cam.beta).f("uFluxScale", 1361 * Math.pow(10, -0.4 * 26.74)).f("uMinFlux", 1361 * Math.pow(10, -0.4 * (26.74 + 10.5)))
      .i("uGround", ground).fv("uUp", cam.up).f("uRefr", 1).f("uCamRAtm", cam.camRAtm).f("uSigma", cam.sigPt).f("uPixSr", pixSr)
      .f("uDet", opt.eye ? 0.02 : 0).tex("uTrans", 0, lutT.t);
    setExp(P.star, 1);
    gl.bindVertexArray(starVao); gl.drawArrays(gl.POINTS, 0, NSTAR); gl.bindVertexArray(null);
  }
  mark("stars");
  // orbits
  if (opt.orbits && !st.ground) drawOrbits();
  mark("orbits");
  // bodies, far to near
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const list = [];
  for (const k of KEYS) {
    const b = BODIES[k];
    const rel = v3.sub(SV[k].p, cam.p);
    const dist = v3.len(rel);
    const hz = HAZE[k];
    const bound = k === "earth" ? b.radii[0] + 100 : b.rings ? b.rings.r1 : b.radii[0] + (hz ? hz.ball + hz.top : 0);
    list.push({ k, b, rel, dist, bound, angR: Math.asin(Math.min(1, b.radii[0] / dist)) });
  }
  list.sort((a, b) => b.dist - a.dist);
  // how much the body layer gets its own exposure: ramps with the largest resolved body's on-screen
  // radius (3 -> 12 px); below that, bodies share the background's (they look like bright stars)
  cap.s = 0;
  for (const it of list) {
    if (it.k === obsK) continue;
    const rpx = it.angR / pix;
    if (rpx < 3 || !project(SV[it.k].p)) continue;
    const sgt = Math.min(1, (rpx - 3) / 9);
    cap.s = Math.max(cap.s, sgt * sgt * (3 - 2 * sgt));
  }
  if (obsK && !skyObs()) cap.s = Math.max(cap.s, clamp(-(st.gAlt - st.gFov / 2) / (0.15 * st.gFov), 0, 1));
  for (const it of list) {
    if (it.k === obsK) continue;
    if (it.k === "sun" && opt.corona) drawCorona(it, pix);
    // on the ground, a body wholly below the horizon (2 deg margin for refraction and terrain) is hidden
    if (obsK && v3.dot(it.rel, cam.up) < -it.dist * Math.sin(it.angR + 2 * DEG)) continue;
    drawBody(it, pix, pixSr);
    if (PROF && (it.angR / pix >= 0.7 || it.k === "sun")) mark(it.angR / pix >= 0.7 ? "body " + it.k : "point sun");
  }
  mark("points");
  if (obsK) {
    // the ground and sky glow belong to the background layer: clear body coverage under the ground
    if (skyObs()) gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
    drawBody(list.find((x) => x.k === obsK), pix, pixSr);
  }
  gl.disable(gl.BLEND);
  mark("observer ground");
  post(dt);
  drawGuides();
  mark("sky guides");
}

function drawOrbits() {
  P.line.use(); setCommon(P.line);
  gl.blendFunc(gl.ONE, gl.ONE);
  const focusSys = BODIES[st.focus] && (BODIES[st.focus].system || (KEYS.some((k) => BODIES[k].parent === st.focus) ? st.focus : null));
  for (const k of KEYS) {
    const b = BODIES[k];
    if (!b.parent) continue;
    const isMoon = b.kind === "moon";
    if (isMoon) {   // moon orbits only near their planet
      const dp = v3.len(v3.sub(SV[b.parent].p, cam.p));
      const o = orbitCache[k];
      if (dp > 300 * (o ? o.a : 2e6)) continue;
    }
    const o = orbitFor(k);
    if (!o) continue;
    const off = v3.mul(v3.sub(SV[b.parent].p, cam.p), 1 / o.scale);
    const brel = v3.mul(v3.sub(SV[k].p, cam.p), 1 / o.scale);
    const c = hexRgb(b.ui);
    const sel = k === st.selected || k === st.focus;
    const ratio = st.dist / o.a;
    const fade = Math.min(1, Math.max(0, (Math.log10(ratio) + 3.3) / 1.3));     // 0 below dist/a = 5e-4, 1 above 1e-2
    if (fade <= 0) continue;
    P.line.fv("uOff", off).fv("uBodyRel", brel).f("uColor", c[0], c[1], c[2], (sel ? 0.45 : isMoon ? 0.1 : 0.18) * fade);
    gl.bindVertexArray(o.vao); gl.drawArrays(gl.LINE_STRIP, 0, o.n);
  }
  gl.bindVertexArray(null);
}
const hexRgb = (h) => [1, 3, 5].map((i) => Math.pow(parseInt(h.slice(i, i + 2), 16) / 255, 2.2));

function occludersFor(k, M) {
  const b = BODIES[k];
  const cand = new Set();
  if (b.parent && b.parent !== "sun") cand.add(b.parent);
  for (const j of KEYS) if (BODIES[j].parent === k || (b.parent && b.parent !== "sun" && BODIES[j].parent === b.parent && j !== k)) cand.add(j);
  if (k === "earth") cand.add("moon");
  if (k === "moon") cand.add("earth");
  const sunDir = v3.norm(v3.sub(SV.sun.p, SV[k].p));
  const out = [];
  for (const j of cand) {
    const rel = v3.sub(SV[j].p, SV[k].p);
    const dd = v3.len(rel);
    if (v3.dot(rel, sunDir) <= 0) continue;
    const ang = Math.acos(Math.min(1, v3.dot(rel, sunDir) / dd));
    if (ang > Math.asin(Math.min(1, (BODIES[j].radii[0] + b.radii[0]) / dd)) + 0.02) continue;
    const q = m3.mulv(M, rel);
    out.push(q[0], q[1], q[2], BODIES[j].r_mean);
    if (out.length >= 32) break;
  }
  return out;
}

const HEADLIGHT = qs.has("headlight");
const STYLE = { rock: 0, gas: 1, venus: 2, titan: 3, earth: 4, star: 5 };
function drawBody(it, pix, pixSr) {
  const { k, b, rel, dist, bound } = it;
  const pr = project(SV[k].p);
  const radPx = Math.asin(Math.min(1, bound / dist)) / pix;
  const diskPx = it.angR / pix;
  const inside = dist < bound * 1.0001;
  if (diskPx < 0.7 && !inside) {
    // unresolved: PSF sprite with the disk-integrated flux
    if (!pr) return;
    const F = bodyFlux(k, cam.p);
    const altS = v3.dot(v3.norm(rel), cam.up);
    if (st.ground && altS < -0.02) return;
    // room for the glare halo of bright planets; the Sun's glare can fill the screen. The unresolved Sun
    // is exposed with the bodies (the eye stops down when it is in view), planets like the stars.
    const sig = cam.sigPt, ext = Math.ceil(40 * sig / 0.75), isSun = k === "sun";
    const cx = pr[0] / innerWidth * W, cy = (1 - pr[1] / innerHeight) * H;
    P.point.use();
    if (isSun) P.point.f("uRect", -1, -1, 1, 1);
    else P.point.f("uRect", ((cx - ext) / W) * 2 - 1, ((cy - ext) / H) * 2 - 1, ((cx + ext) / W) * 2 - 1, ((cy + ext) / H) * 2 - 1);
    P.point
      .f("uCenter", cx, cy).fv("uFlux", F).f("uSigma", sig).f("uPixSr", pixSr)
      .i("uGround", cam.groundI).f("uCamRAtm", cam.camRAtm).f("uAltS", altS).tex("uTrans", 0, lutT.t);
    setExp(P.point, isSun ? 0 : 1);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.bindVertexArray(vaoEmpty); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    return;
  }
  // screen rect of the bounding sphere
  let rect;
  const halfAng = Math.asin(Math.min(1, bound / dist)) * 1.15 + 2 * pix;
  if (inside || !pr || radPx > 3 * H || halfAng > 1.4) rect = [-1, -1, 1, 1];      // (tan blows up near 90 deg)
  else {
    const th = Math.tan(cam.fov / 2), z = pr[2];
    const rx = (Math.tan(halfAng) * dist / z) / (th * W / H) * (1 + Math.abs(pr[3]) * 0.6), ry = (Math.tan(halfAng) * dist / z) / th * (1 + Math.abs(pr[4]) * 0.6);
    rect = [pr[3] - rx, pr[4] - ry, pr[3] + rx, pr[4] + ry];
    if (rect[2] < -1 || rect[0] > 1 || rect[3] < -1 || rect[1] > 1) return;
  }
  const M = k === "sun" ? orientation("sun") : orientation(k);
  const O = m3.mulv(M, v3.mul(rel, -1));
  let toSun = v3.sub(SV.sun.p, SV[k].p);
  const ds = v3.len(toSun);
  if (HEADLIGHT && k !== "sun") toSun = v3.mul(v3.norm(rel), -ds);     // debug: lit from the camera
  const p = P.body.use(); setCommon(p);
  const isObs = k === obsKey();
  setExp(p, isObs && skyObs() ? 1 : 0);
  p.f("uRect", ...rect).m3("uToBody", M).fv("uO", O).fv("uRad", visRadii(k)).f("uBound", bound)
    .fv("uSun", k === "sun" ? [1, 0, 0] : m3.mulv(M, v3.mul(toSun, 1 / ds))).f("uSunAng", k === "sun" ? 0 : Math.asin(695700 / ds))
    .f("uEsun", k === "sun" ? 0 : 1361 * (AU / ds) ** 2).i("uStyle", STYLE[b.style] ?? 0)
    .f("uAlb", b.albedo ? bodyAlbedoScale(b) : 1).f("uMinn", b.minnaert || 0.9).f("uPix", pix)
    .f("uTexConv", b.u0, b.east).i("uGround", cam.groundI).fv("uUp", cam.up).f("uCamRAtm", cam.camRAtm);
  const T = texFor(k, diskPx);
  p.tex("uTex", 0, T && T.ready ? T.tex : grey).i("uHasTex", T && T.ready ? 1 : 0);
  const occ = k === "sun" ? [] : occludersFor(k, M);
  const occArr = new Float32Array(32); occArr.set(occ);
  p.v4a("uOcc", occArr).i("uNOcc", occ.length / 4);
  p.tex("uTrans", 1, lutT.t).tex("uMS", 2, lutMS.t);
  if (b.rings) p.tex("uRing", 3, ringTex).f("uRingR", b.rings.r0, b.rings.r1).i("uHasRing", 1); else p.tex("uRing", 3, ringTex).i("uHasRing", 0);
  if (k === "earth") {
    const toMoon = v3.sub(SV.moon.p, SV.earth.p);
    const Fm = bodyFlux("moon", SV.earth.p);
    p.fv("uMoonDir", m3.mulv(M, v3.norm(toMoon))).f("uEmoon", (Fm[0] + Fm[1] + Fm[2]) / 3)
      .tex("uClouds", 4, EARTHX.clouds.tex).tex("uLights", 5, EARTHX.lights.tex).tex("uOcean", 6, EARTHX.ocean.tex)
      .f("uCloudAmt", opt.atmo ? 1 : 0).f("uLightsAmt", opt.lights ? 1 : 0);
  } else p.fv("uMoonDir", [0, 0, 1]).f("uEmoon", 0).tex("uClouds", 4, grey).tex("uLights", 5, grey).tex("uOcean", 6, grey);
  if (k === "sun") {
    const hv = hmiFrame();
    p.tex("uHmi", 7, HMI.tex).fv("uHmiE", hv.E).fv("uHmiN", hv.N).fv("uHmiV", hv.V).f("uHmiOn", HMI.ready ? 1 : 0);
    const sp = sunSpots();
    p.v4a("uSpot", sp.a).v4a("uSpotB", sp.b).i("uNSpot", sp.n);
  } else p.tex("uHmi", 7, grey).f("uHmiOn", 0).i("uNSpot", 0);
  // relief
  const RL = k === "sun" ? null : reliefFor(k, diskPx);
  if (RL) p.tex("uRelief", 8, RL.tex).i("uHasRelief", 1).f("uRelief3", RELIEF_META.smax, RELIEF_META[k].hmin, RELIEF_META[k].hmax);
  else p.tex("uRelief", 8, grey).i("uHasRelief", 0);
  const HR = RL ? horFor(k, diskPx) : null;
  p.tex("uHor", 10, HR ? HR.tex : dummyArr, gl.TEXTURE_2D_ARRAY).i("uHasHor", HR ? 1 : 0)
    .f("uHorEnc", RELIEF_META.hor_min ?? -10, RELIEF_META.hor_span ?? 50).i("uAtmoOn", opt.atmo ? 1 : 0);
  // planetshine from the primary (disk-integrated, Lambert-sphere phase law of bodyFlux)
  const par = b.parent;
  if (par && par !== "sun" && k !== "sun") {
    const Fp = bodyFlux(par, SV[k].p);
    p.fv("uPsDir", m3.mulv(M, v3.norm(v3.sub(SV[par].p, SV[k].p)))).fv("uPsE", Fp);
  } else p.fv("uPsDir", [0, 0, 1]).fv("uPsE", [0, 0, 0]);
  // haze
  const hz = HAZE[k];
  if (hz && opt.atmo) {
    p.i("uHzN", isObs ? 48 : hz.n).f("uHz", hz.H, hz.tau, hz.g, hz.top).fv("uHzW", hz.w).f("uHz2", ...hz.l2).fv("uHz2W", hz.w2).f("uHzComp", hz.comp);
  } else p.i("uHzN", 0).f("uHz", 1, 0, 0, 0).fv("uHzW", [0, 0, 0]).f("uHz2", 0, 1, 0, 0).fv("uHz2W", [0, 0, 0]).f("uHzComp", hz ? hz.comp : 1);
  p.i("uPolarHood", k === "uranus" ? 1 : 0).f("uMeterA", k === "sun" && (st.focus !== "sun" || st.ground) ? 1e-3 : 1);
  // standing under air or haze: march it once into the sky-view LUT, then every pixel looks it up
  const lut = isObs && opt.atmo && (k === "earth" || !!hz);
  p.tex("uLutL", 11, grey).tex("uLutT", 12, grey).i("uSkyLut", 0).f("uLutSize", LUT_W, LUT_H);
  gl.bindVertexArray(vaoEmpty);
  if (lut) {
    const blendOn = gl.isEnabled(gl.BLEND);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, skyLutF.f); gl.viewport(0, 0, LUT_W, LUT_H);
    p.i("uSkyLutPass", 1).f("uRect", -1, -1, 1, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, hdr.f); gl.viewport(0, 0, W, H);
    if (blendOn) gl.enable(gl.BLEND);
    p.f("uRect", ...rect).tex("uLutL", 11, skyLutF.t0).tex("uLutT", 12, skyLutF.t1).i("uSkyLut", 1);
  }
  p.i("uSkyLutPass", 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}
// The Sun's outer atmosphere: K and F corona and chromosphere (CORK_FS, CORONA_FS), additive light
// in the background layer, drawn just before the disk. Shown radially graded (as the eye or an eclipse
// composite sees it), never brighter than its physical light at the background exposure, so it stays
// invisible against a daytime sky, as it does outside a total eclipse.
const RSUN = 695700, COR_RMAX = 6;
function drawCorona(it, pix) {
  const { rel, dist } = it;
  const bound = COR_RMAX * RSUN, ang = Math.asin(Math.min(1, bound / dist)), inside = dist < bound;
  if (!inside && ang / pix < 6) return;
  if (st.ground && v3.dot(rel, cam.up) < -dist * Math.sin(ang + 2 * DEG)) return;
  const pr = project(SV.sun.p);
  let rect;
  const halfAng = ang * 1.15 + 2 * pix;
  if (inside || !pr || ang / pix > 3 * H || halfAng > 1.4) rect = [-1, -1, 1, 1];
  else {
    const th = Math.tan(cam.fov / 2), z = pr[2];
    const rx = (Math.tan(halfAng) * dist / z) / (th * W / H) * (1 + Math.abs(pr[3]) * 0.6), ry = (Math.tan(halfAng) * dist / z) / th * (1 + Math.abs(pr[4]) * 0.6);
    rect = [pr[3] - rx, pr[4] - ry, pr[3] + rx, pr[4] + ry];
    if (rect[2] < -1 || rect[0] > 1 || rect[3] < -1 || rect[1] > 1) return;
  }
  const M = orientation("sun"), O = v3.mul(m3.mulv(M, v3.mul(rel, -1)), 1 / RSUN);
  // the smooth K corona at half resolution
  const blendOn = gl.isEnabled(gl.BLEND);
  gl.disable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, corK.f); gl.viewport(0, 0, corK.w, corK.h);
  const k = P.cork.use(); setCommon(k);
  k.f("uView", corK.w, corK.h).f("uRect", ...rect).m3("uToBody", M).fv("uO", O).f("uPix", pix * 2).f("uRmax", COR_RMAX)
    .tex("uCor", 0, corTex, gl.TEXTURE_CUBE_MAP);
  gl.bindVertexArray(vaoEmpty); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  if (PROF) mark("corona: K, half res");
  gl.bindFramebuffer(gl.FRAMEBUFFER, hdr.f); gl.viewport(0, 0, W, H);
  if (blendOn) gl.enable(gl.BLEND);
  const p = P.corona.use(); setCommon(p);
  p.f("uRect", ...rect).m3("uToBody", M).fv("uO", O)
    .f("uLsun", 1361 / 6.795e-5).tex("uCorK", 0, corK.t).f("uPix", pix).f("uRmax", COR_RMAX)
    .tex("uExpT", 1, adaptF[adaptI].t)
    .i("uGround", cam.groundI).fv("uUp", cam.up).f("uCamRAtm", cam.camRAtm).tex("uTrans", 2, lutT.t);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.bindVertexArray(vaoEmpty); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  if (PROF) mark("corona: composite");
}
// sunspots measured on the HMI image (assets.py sun_spots): image position -> body-frame direction
let SPOTS = null, spotCache = null;
fetch(DATA + "sun_spots.json").then((r) => r.json()).then((j) => { SPOTS = j.spots; spotCache = null; }).catch(() => {});
function sunSpots() {
  if (spotCache) return spotCache;
  const a = new Float32Array(64), b = new Float32Array(64), n = SPOTS ? Math.min(16, SPOTS.length) : 0;
  if (!SPOTS) return { a, b, n: 0 };
  const h = hmiFrame();
  for (let i = 0; i < n; i++) {
    const [u, v, rp, ru, mn] = SPOTS[i], x = 2 * u - 1, y = 1 - 2 * v, z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
    const d = v3.norm(v3.add(v3.add(v3.mul(h.E, x), v3.mul(h.N, y)), v3.mul(h.V, z)));
    a.set([...d, rp], 4 * i); b.set([ru, mn, 13.7 * i + 3.1, 0], 4 * i);
  }
  return (spotCache = { a, b, n });
}
let hmiCache = null;
const cap = { s: 0 };
function hmiFrame() {
  // image axes at the image time, expressed in the Sun's rotating body frame (fixed thereafter)
  if (hmiCache) return hmiCache;
  const jd = JD_HMI + E.TT_UTC / 86400;
  const s = eph.states(jd);
  const M = E.bodyMatrix("sun", jd);
  const V = v3.norm(v3.sub(s.earth.p, s.sun.p));            // toward the observer (SDO ~ Earth)
  const pole = [M[6], M[7], M[8]];                            // solar north (ICRF)
  const N = v3.norm(v3.sub(pole, v3.mul(V, v3.dot(pole, V))));
  const Wd = v3.cross(N, V);                                  // image right = solar west
  hmiCache = { E: m3.mulv(M, Wd), N: m3.mulv(M, N), V: m3.mulv(M, V) };
  return hmiCache;
}

function post(dt) {
  // centre-weighted log-average luminance -> adapted exposure
  gl.bindFramebuffer(gl.FRAMEBUFFER, lumF.f); gl.viewport(0, 0, 256, 256);
  P.lum.use().tex("uSrc", 0, hdr.t).tex("uExpT", 1, adaptF[adaptI].t); fullscreen();
  gl.bindTexture(gl.TEXTURE_2D, lumF.t); gl.generateMipmap(gl.TEXTURE_2D);
  const prev = adaptF[adaptI], next = adaptF[1 - adaptI]; adaptI = 1 - adaptI;
  gl.bindFramebuffer(gl.FRAMEBUFFER, next.f); gl.viewport(0, 0, 1, 1);
  P.adapt.use().tex("uLum", 0, lumF.t).tex("uPrev", 1, prev.t).f("uDt", dt).f("uCapS", cap.s)
    .i("uEyeMode", !opt.eye ? 0 : skyObs() ? 2 : 1).f("uEyeE", EYE_E).f("uMode", opt.autoexp ? 1 : 0).f("uManual", 4e-3)
    .f("uKey", st.focus === "sun" && !st.ground ? 0.7 : 0.45);      // a light source looks brilliant, not grey
  fullscreen();
  mark("post: metering");
  // bloom
  let src = hdr;
  for (let i = 0; i < bloomF.length; i++) {
    const d = bloomF[i];
    gl.bindFramebuffer(gl.FRAMEBUFFER, d.f); gl.viewport(0, 0, d.w, d.h);
    P.down.use().tex("uSrc", 0, src.t).f("uTexel", 1 / src.w, 1 / src.h).i("uFirst", i === 0 ? 1 : 0); fullscreen();
    src = d;
  }
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
  for (let i = bloomF.length - 1; i > 0; i--) {
    const s = bloomF[i], d = bloomF[i - 1];
    gl.bindFramebuffer(gl.FRAMEBUFFER, d.f); gl.viewport(0, 0, d.w, d.h);
    // coarser levels added with decreasing weight: a compact core with a faint wide halo
    P.up.use().tex("uSrc", 0, s.t).f("uTexel", 1 / s.w, 1 / s.h).f("uGain", 0.6); fullscreen();
  }
  gl.disable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
  mark("post: bloom");
  P.tone.use().tex("uHdr", 0, hdr.t).tex("uBloom", 1, bloomF[0].t)
    .f("uBloomAmt", opt.bloom ? 0.03 : 0).f("uEV", st.ev);
  fullscreen();
  mark("post: tone map");
}

// ------------------------------------------------------------------ UI
const tree = $("#tree");
const ORDER = ["sun", "mercury", "venus", "earth", "mars", "ceres", "jupiter", "saturn", "uranus", "neptune", "pluto"];
const expanded = new Set(["earth"]);
function buildTree(filter = "") {
  tree.innerHTML = "";
  const f = filter.trim().toLowerCase();
  for (const k of ORDER) {
    const b = BODIES[k];
    const moons = KEYS.filter((j) => BODIES[j].parent === k && BODIES[j].kind === "moon");
    const match = !f || b.name.toLowerCase().includes(f);
    const mm = moons.filter((j) => !f || BODIES[j].name.toLowerCase().includes(f));
    if (!match && !mm.length) continue;
    tree.appendChild(nodeEl(k, false, moons.length ? (expanded.has(k) || f ? "▾" : "▸") : ""));
    if (expanded.has(k) || f) for (const j of mm) tree.appendChild(nodeEl(j, true, ""));
  }
}
function nodeEl(k, moon, tw) {
  const b = BODIES[k];
  const el = document.createElement("div");
  el.className = "node" + (moon ? " moon" : "") + (st.selected === k ? " sel" : "");
  el.innerHTML = `<span class="tw">${tw}</span><span class="dot" style="color:${b.ui};background:${b.ui}"></span><span>${b.name}</span><span class="k">${moon ? "" : kindName(b)}</span>`;
  el.onclick = (e) => {
    if (e.target.classList.contains("tw") && tw) { expanded.has(k) ? expanded.delete(k) : expanded.add(k); buildTree($("#search").value); return; }
    expanded.add(k); select(k);                 // flying is the card's button
  };
  return el;
}
const kindName = (b) => ({ star: "star", planet: "planet", dwarf: "dwarf planet", moon: "moon" })[b.kind];
$("#search").oninput = (e) => buildTree(e.target.value);
$("#search").onkeydown = (e) => {
  if (e.key === "Enter") {
    const f = e.target.value.trim().toLowerCase();
    const k = KEYS.find((j) => BODIES[j].name.toLowerCase().startsWith(f)) || KEYS.find((j) => BODIES[j].name.toLowerCase().includes(f));
    if (k) { select(k); e.target.blur(); }
    else {
      const hit = Object.entries(starNames).find(([, n]) => n.toLowerCase().startsWith(f)) || Object.entries(starNames).find(([, n]) => n.toLowerCase().includes(f));
      if (hit) { selectStar(+hit[0]); if (st.ground) lookAtDir(starApparent(starDir(+hit[0]))); e.target.blur(); }
    }
  }
  if (e.key === "Escape") e.target.blur();
};

function select(k) {
  st.selected = k; st.star = null;
  $("#info").classList.toggle("hide", !k);
  buildTree($("#search").value);
  infoStatic(k);
}
function fmt(x, d = 3) {
  if (x == null || !isFinite(x)) return "-";
  const a = Math.abs(x);
  if (a >= 1e6 || (a < 1e-3 && a > 0)) { const e = Math.floor(Math.log10(a)); return `${(x / 10 ** e).toFixed(2)} × 10<sup>${e}</sup>`; }
  return x.toLocaleString(undefined, { maximumFractionDigits: d });
}
function dur(h) {
  if (h == null) return "synchronous (tidally locked)";
  const a = Math.abs(h), r = h < 0 ? " (retrograde)" : "";
  if (a < 48) { const hh = Math.floor(a), mm = Math.round((a - hh) * 60); return `${hh} h ${mm} min${r}`; }
  return `${(a / 24).toFixed(2)} days${r}`;
}
function infoStatic(k) {
  if (!k) return;
  const b = BODIES[k];
  const moons = KEYS.filter((j) => BODIES[j].parent === k && BODIES[j].kind === "moon").map((j) => BODIES[j].name);
  const parentName = b.parent ? BODIES[b.parent].name : "";
  $("#info").innerHTML = `
    <div class="head">
      <h2><span class="dot" style="background:${b.ui}"></span>${b.name}<button class="close" title="Close (Esc)">&#10005;</button></h2>
      <div class="kind">${kindName(b)}${b.kind === "moon" ? " of " + parentName : b.kind !== "star" ? " orbiting the Sun" : ""}</div>
      <div class="desc">${b.info}</div>
    </div>
    <div class="acts">
      <button id="aFly">Fly to</button><button id="aClose">Close-up</button>
      ${k !== "sun" && k !== site.body ? `<button id="aSky" title="Turn the view from ${siteShort()} toward it">From ${siteShort()}</button>` : ""}
    </div>
    <div class="sect"><div class="hdr">Now</div><table id="live"></table></div>
    <div class="sect"><div class="hdr">Orbit (osculating)</div><table id="orb"></table></div>
    <div class="sect"><div class="hdr">Physical</div><table>
      <tr><td>Radius</td><td>${b.radii[0] === b.radii[2] ? fmt(b.radii[0], 1) + " km" : `${fmt(b.radii[0], 1)} × ${fmt(b.radii[1], 1)} × ${fmt(b.radii[2], 1)} km`}</td></tr>
      <tr><td>Mass</td><td>${fmt(b.mass_kg)} kg</td></tr>
      <tr><td>Density</td><td>${fmt(b.density, 2)} g/cm³</td></tr>
      <tr><td>Surface gravity</td><td>${fmt(b.gravity, 3)} m/s² (${fmt(b.gravity / 9.80665, 3)} g)</td></tr>
      <tr><td>Escape speed</td><td>${fmt(b.v_esc, 2)} km/s</td></tr>
      <tr><td>Rotation period</td><td>${k === "hyperion" ? "chaotic tumbling" : dur(b.rot_h)}</td></tr>
      ${b.albedo ? `<tr><td>Geometric albedo</td><td>${b.albedo}</td></tr>` : ""}
      ${b.tilt != null && b.kind !== "moon" ? `<tr><td>Axial tilt</td><td>${b.tilt}°</td></tr>` : ""}
      ${moons.length ? `<tr><td>Major moons</td><td>${moons.join(", ")}</td></tr>` : ""}
    </table></div>`;
  $("#info .close").onclick = () => select(null);
  $("#aFly").onclick = () => flyTo(k);
  $("#aClose").onclick = () => flyTo(k, true);
  if ($("#aSky")) $("#aSky").onclick = () => lookFromGround(k);
}
function osculating(k) {
  const b = BODIES[k];
  if (!b.parent) return null;
  const par = b.parent;
  const r = v3.sub(SV[k].p, SV[par].p), v = v3.sub(SV[k].v, SV[par].v);
  const mu = (BODIES[par].gm || 0) + (b.gm || 0);
  // reference plane: ecliptic for heliocentric orbits, parent's equator for moons
  const Mref = par === "sun" ? R_ECL : orientation(par);
  const rr = m3.mulv(Mref, r), vv = m3.mulv(Mref, v);
  const h = v3.cross(rr, vv), rn = v3.len(rr), v2 = v3.dot(vv, vv);
  const a = 1 / (2 / rn - v2 / mu);
  const ev = v3.sub(v3.mul(v3.cross(vv, h), 1 / mu), v3.mul(rr, 1 / rn));
  const e = v3.len(ev), i = Math.acos(h[2] / v3.len(h)) / DEG;
  const P = 2 * Math.PI * Math.sqrt(Math.abs(a) ** 3 / mu);
  return { a, e, i, P, dist: rn, speed: Math.sqrt(v2), plane: par === "sun" ? "ecliptic" : `${BODIES[par].name}'s equator` };
}
function raDec(v) { const r = v3.norm(v); return [((Math.atan2(r[1], r[0]) / DEG + 360) % 360) / 15, Math.asin(r[2]) / DEG]; }
const hhmm = (h) => { const m = Math.floor(h * 60 + 1e-6) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
const hms = (h) => { const H = Math.floor(h), m = Math.floor((h - H) * 60), s = ((h - H) * 60 - m) * 60; return `${H}h ${String(m).padStart(2, "0")}m ${s.toFixed(0).padStart(2, "0")}s`; };
const dms = (d) => { const s = d < 0 ? "−" : "+", a = Math.abs(d), D = Math.floor(a), m = Math.floor((a - D) * 60), x = ((a - D) * 60 - m) * 60; return `${s}${D}° ${String(m).padStart(2, "0")}′ ${x.toFixed(0).padStart(2, "0")}″`; };
function infoLive() {
  if (st.star != null) return starLive();
  const k = st.selected;
  if (!k || !$("#live")) return;
  const b = BODIES[k];
  const earth = SV.earth.p;
  const sf = siteFrame();
  const obs = v3.add(SV[site.body].p, sf.pos);
  const toB = v3.sub(SV[k].p, earth);
  const dE = v3.len(toB), dS = v3.len(v3.sub(SV[k].p, SV.sun.p)), dC = v3.len(v3.sub(SV[k].p, cam.p));
  const lt = dE / E.C_KM_S;
  const rows = [];
  const dist = (x) => (x > 0.02 * AU ? `${(x / AU).toFixed(4)} AU (${fmt(x / 1e6, 1)} million km)` : `${fmt(Math.round(x), 0)} km`);
  if (k !== "earth") {
    rows.push(["From Earth", dist(dE)]);
    rows.push(["Light travel time", lt < 120 ? `${lt.toFixed(2)} s` : lt < 7200 ? `${(lt / 60).toFixed(1)} min` : `${(lt / 3600).toFixed(2)} h`]);
  }
  if (k !== "sun") rows.push(["From the Sun", dist(dS)]);
  rows.push(["From the camera", dist(dC)]);
  if (k !== "earth") {
    const F = bodyFlux(k, earth);
    rows.push(["Apparent magnitude", vmag(F).toFixed(2)]);
    if (k !== "sun") {
      const a = Math.acos(v3.dot(v3.norm(v3.sub(SV.sun.p, SV[k].p)), v3.norm(v3.sub(earth, SV[k].p))));
      rows.push(["Phase angle / lit", `${(a / DEG).toFixed(1)}° / ${(50 * (1 + Math.cos(a))).toFixed(0)}%`]);
    }
    const [ra, de] = raDec(toB);
    rows.push(["RA / Dec (ICRF)", `${hms(ra)} / ${dms(de)}`]);
  }
  if (k !== site.body) {
    const rel = v3.norm(v3.sub(SV[k].p, obs));
    const alt = Math.asin(v3.dot(rel, sf.up)) / DEG;
    const az = (Math.atan2(v3.dot(rel, sf.east), v3.dot(rel, sf.north)) / DEG + 360) % 360;
    rows.push([`From ${siteShort()}`, alt > 0 ? `alt ${alt.toFixed(1)}°, az ${az.toFixed(1)}° (up)` : `below horizon (alt ${alt.toFixed(1)}°)`]);
  } else rows.push(["You are here", `${siteShort()}, local solar time ${hhmm(localSolarTime())}`]);
  $("#live").innerHTML = rows.map(([a, c]) => `<tr><td>${a}</td><td>${c}</td></tr>`).join("");
  const o = osculating(k);
  if (o && $("#orb")) {
    const helio = b.parent === "sun";
    $("#orb").innerHTML = [
      ["Semi-major axis", helio ? `${(o.a / AU).toFixed(5)} AU` : `${fmt(o.a, 0)} km`],
      ["Eccentricity", o.e.toFixed(5)], [`Inclination (${o.plane})`, `${o.i.toFixed(3)}°`],
      ["Period", o.P / 86400 > 800 ? `${(o.P / 86400 / 365.25).toFixed(3)} years` : `${(o.P / 86400).toFixed(4)} days`],
      ["Orbital speed", `${o.speed.toFixed(3)} km/s`],
    ].map(([a, c]) => `<tr><td>${a}</td><td>${c}</td></tr>`).join("");
  } else if ($("#orb")) $("#orb").innerHTML = `<tr><td>Barycentric speed</td><td>${(v3.len(SV.sun.v) * 1000).toFixed(2)} m/s (wobble from the planets)</td></tr>`;
}
// turn the surface view toward direction u (ICRF); returns the altitude (rad)
function lookAtDir(u, fov, instant = false) {
  const s = siteFrame();
  st.T.gAlt = clamp(Math.asin(clamp(v3.dot(u, s.up), -1, 1)), -0.2, Math.PI / 2 - 0.001);
  const az = Math.atan2(v3.dot(u, s.east), v3.dot(u, s.north));
  st.T.gAz = st.gAz + Math.atan2(Math.sin(az - st.gAz), Math.cos(az - st.gAz));
  st.T.gFov = fov || st.T.gFov || st.gFov;
  if (instant) { st.gAz = st.T.gAz; st.gAlt = st.T.gAlt; st.gFov = st.T.gFov; }
  return Math.asin(clamp(v3.dot(u, s.up), -1, 1));
}
function lookFromGround(k, instant = false) {
  if (k === site.body) { toast(`You are standing on ${BODIES[k].name}`); return; }
  setGround(true);
  const s = siteFrame();
  const rel = v3.sub(SV[k].p, v3.add(SV[site.body].p, s.pos)), d = v3.len(rel);
  const ang = 2 * Math.asin(Math.min(1, BODIES[k].radii[0] / d));
  const fov = ang > 2 * DEG ? clamp(ang * 2.2, 20 * DEG, 100 * DEG) : BODIES[k].kind === "moon" && k !== "moon" ? 3 * DEG : 40 * DEG;
  if (lookAtDir(v3.mul(rel, 1 / d), fov, instant) < 0) toast(`${BODIES[k].name} is below the horizon at ${siteShort()} right now`);
}

// labels
const labelsEl = $("#labels");
for (const k of KEYS) {
  const el = document.createElement("div");
  el.className = "lbl" + (BODIES[k].kind === "moon" ? " moon" : "");
  el.textContent = BODIES[k].name;
  el.style.color = BODIES[k].ui;
  el.addEventListener("pointerdown", (e) => beginDrag(e, () => select(k)));   // a drag from a label still turns the view
  labelsEl.appendChild(el);
  lbl[k] = el;
}
const named = Object.entries(starNames).slice(0, 60);     // brightest named stars (sorted by V)
const starLbl = named.map(([i, n]) => { const el = document.createElement("div"); el.className = "lbl star"; el.textContent = n; el.addEventListener("pointerdown", (e) => beginDrag(e, () => selectStar(+i))); labelsEl.appendChild(el); return [+i, el]; });
// apparent direction of a catalogue star, as the star shader draws it (aberration, then refraction)
function starApparent(d) {
  if (!st.ground) return d;
  let u = v3.norm(v3.add(d, cam.beta));
  if (!earthSky()) return u;
  const sn = v3.dot(u, cam.up), alt = Math.asin(clamp(sn, -1, 1));
  if (alt > -0.03) {
    const hor = v3.norm(v3.sub(u, v3.mul(cam.up, sn))), a2 = alt + E.refraction(alt);
    u = v3.add(v3.mul(hor, Math.cos(a2)), v3.mul(cam.up, Math.sin(a2)));
  }
  return u;
}
// ------------------------------------------------------------------ stars: identify on click
const CON = {
  And: ["Andromeda", "Andromedae"], Ant: ["Antlia", "Antliae"], Aps: ["Apus", "Apodis"], Aql: ["Aquila", "Aquilae"], Aqr: ["Aquarius", "Aquarii"],
  Ara: ["Ara", "Arae"], Ari: ["Aries", "Arietis"], Aur: ["Auriga", "Aurigae"], Boo: ["Boötes", "Boötis"], CMa: ["Canis Major", "Canis Majoris"],
  CMi: ["Canis Minor", "Canis Minoris"], CVn: ["Canes Venatici", "Canum Venaticorum"], Cae: ["Caelum", "Caeli"], Cam: ["Camelopardalis", "Camelopardalis"],
  Cap: ["Capricornus", "Capricorni"], Car: ["Carina", "Carinae"], Cas: ["Cassiopeia", "Cassiopeiae"], Cen: ["Centaurus", "Centauri"], Cep: ["Cepheus", "Cephei"],
  Cet: ["Cetus", "Ceti"], Cha: ["Chamaeleon", "Chamaeleontis"], Cir: ["Circinus", "Circini"], Cnc: ["Cancer", "Cancri"], Col: ["Columba", "Columbae"],
  Com: ["Coma Berenices", "Comae Berenices"], CrA: ["Corona Australis", "Coronae Australis"], CrB: ["Corona Borealis", "Coronae Borealis"],
  Crt: ["Crater", "Crateris"], Cru: ["Crux", "Crucis"], Crv: ["Corvus", "Corvi"], Cyg: ["Cygnus", "Cygni"], Del: ["Delphinus", "Delphini"],
  Dor: ["Dorado", "Doradus"], Dra: ["Draco", "Draconis"], Equ: ["Equuleus", "Equulei"], Eri: ["Eridanus", "Eridani"], For: ["Fornax", "Fornacis"],
  Gem: ["Gemini", "Geminorum"], Gru: ["Grus", "Gruis"], Her: ["Hercules", "Herculis"], Hor: ["Horologium", "Horologii"], Hya: ["Hydra", "Hydrae"],
  Hyi: ["Hydrus", "Hydri"], Ind: ["Indus", "Indi"], LMi: ["Leo Minor", "Leonis Minoris"], Lac: ["Lacerta", "Lacertae"], Leo: ["Leo", "Leonis"],
  Lep: ["Lepus", "Leporis"], Lib: ["Libra", "Librae"], Lup: ["Lupus", "Lupi"], Lyn: ["Lynx", "Lyncis"], Lyr: ["Lyra", "Lyrae"], Men: ["Mensa", "Mensae"],
  Mic: ["Microscopium", "Microscopii"], Mon: ["Monoceros", "Monocerotis"], Mus: ["Musca", "Muscae"], Nor: ["Norma", "Normae"], Oct: ["Octans", "Octantis"],
  Oph: ["Ophiuchus", "Ophiuchi"], Ori: ["Orion", "Orionis"], Pav: ["Pavo", "Pavonis"], Peg: ["Pegasus", "Pegasi"], Per: ["Perseus", "Persei"],
  Phe: ["Phoenix", "Phoenicis"], Pic: ["Pictor", "Pictoris"], PsA: ["Piscis Austrinus", "Piscis Austrini"], Psc: ["Pisces", "Piscium"],
  Pup: ["Puppis", "Puppis"], Pyx: ["Pyxis", "Pyxidis"], Ret: ["Reticulum", "Reticuli"], Scl: ["Sculptor", "Sculptoris"], Sco: ["Scorpius", "Scorpii"],
  Sct: ["Scutum", "Scuti"], Ser: ["Serpens", "Serpentis"], Sex: ["Sextans", "Sextantis"], Sge: ["Sagitta", "Sagittae"], Sgr: ["Sagittarius", "Sagittarii"],
  Tau: ["Taurus", "Tauri"], Tel: ["Telescopium", "Telescopii"], TrA: ["Triangulum Australe", "Trianguli Australis"], Tri: ["Triangulum", "Trianguli"],
  Tuc: ["Tucana", "Tucanae"], UMa: ["Ursa Major", "Ursae Majoris"], UMi: ["Ursa Minor", "Ursae Minoris"], Vel: ["Vela", "Velorum"], Vir: ["Virgo", "Virginis"],
  Vol: ["Volans", "Volantis"], Vul: ["Vulpecula", "Vulpeculae"],
};
const GREEK = { Alp: "α", Bet: "β", Gam: "γ", Del: "δ", Eps: "ε", Zet: "ζ", Eta: "η", The: "θ", Iot: "ι", Kap: "κ", Lam: "λ", Mu: "μ", Nu: "ν", Xi: "ξ",
  Omi: "ο", Pi: "π", Rho: "ρ", Sig: "σ", Tau: "τ", Ups: "υ", Phi: "φ", Chi: "χ", Psi: "ψ", Ome: "ω" };
const SUPS = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const starInfo = {};                       // chunk -> promise of rows (see precompute/assets.py stars())
const starRow = (i) => (starInfo[i >> 13] ||= fetchJson(`stars_info/${i >> 13}.json`).catch(() => [])).then((r) => r[i & 8191] || []);
const bvTemp = (bv) => 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62));       // Ballesteros 2012
function tempCss(T) {                       // blackbody colour for the card's dot (same fit as the star shader)
  const t = clamp(T, 1500, 40000) / 100;
  const r = t <= 66 ? 1 : clamp(1.29293618 * (t - 60) ** -0.1332047592, 0, 1);
  const g = t <= 66 ? clamp(0.39008158 * Math.log(t) - 0.63184144, 0, 1) : clamp(1.12989086 * (t - 60) ** -0.0755148492, 0, 1);
  const b = t >= 66 ? 1 : t <= 19 ? 0 : clamp(0.54320679 * Math.log(t - 10) - 1.19625409, 0, 1);
  return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
}
function spectWords(sp) {                   // "M2Ib" -> "red supergiant"
  const m = /^([OBAFGKM])/.exec(sp || "");
  if (!m) return /^D/.test(sp || "") ? "white dwarf" : "star";
  const col = { O: "blue", B: "blue-white", A: "white", F: "yellow-white", G: "yellow", K: "orange", M: "red" }[m[1]];
  const lc = /(Ia|Ib|Iab|0|II|III|IV|V)(?![IV])/.exec(sp.slice(1).replace(/^[\d.]+/, ""));
  const cls = !lc ? "star" : { Ia: "supergiant", Ib: "supergiant", Iab: "supergiant", 0: "hypergiant", II: "bright giant", III: "giant", IV: "subgiant", V: "main-sequence star" }[lc[1]];
  return `${col} ${cls}`;
}
function starDesig(i, row) {
  const [hd, hr, gl, bayer, flam, con] = row;
  const gen = con && CON[con] ? CON[con][1] : con;
  const out = [];
  if (bayer) { const [g, n] = bayer.split("-"); out.push(`${GREEK[g] || g}${n ? [...n].map((c) => SUPS[+c]).join("") : ""} ${gen}`); }
  if (flam) out.push(`${flam} ${gen}`);
  const hip = starArr[6 * i + 5];
  if (hr) out.push(`HR ${hr}`);
  if (hd) out.push(`HD ${hd}`);
  if (hip) out.push(`HIP ${hip}`);
  if (gl) out.push(gl);
  return out;
}
const starDir = (i) => [starArr[6 * i], starArr[6 * i + 1], starArr[6 * i + 2]];
async function selectStar(i) {
  st.selected = null; st.star = i;
  buildTree($("#search").value);
  const row = await starRow(i);
  if (st.star !== i) return;
  const V = starArr[6 * i + 3], bv = starArr[6 * i + 4];
  const [, , , , , con, spect, dist, absmag, lum, vr, vmin, vmax, base] = row;
  const ds = starDesig(i, row);
  const name = starNames[i] || ds[0] || `Star ${i}`;
  const T = bvTemp(bv), ly = dist * 3.261564;
  const conName = con && CON[con] ? CON[con][0] : "";
  const variable = vr ? `${/^[A-Z][a-z]{1,2}(-\d)?$/.test(vr) && GREEK[vr.split("-")[0]] ? GREEK[vr.split("-")[0]] + " " + CON[con][1] : vr + " " + (CON[con] ? CON[con][1] : con)}` : "";
  const rows = [
    ["Apparent magnitude", `${V.toFixed(2)} (V)`],
    ["Colour index B−V", bv.toFixed(2)],
    ["Spectral type", spect || "-"],
    ["Surface temperature", `≈ ${Math.round(T / 50) * 50} K (from B−V)`],
    ["Distance", dist ? `${ly < 100 ? ly.toFixed(2) : fmt(Math.round(ly), 0)} light years (${dist < 10 ? dist.toFixed(3) : dist.toFixed(1)} pc)${dist > 500 ? ", uncertain" : ""}` : "unknown (no reliable parallax)"],
    dist ? ["The light we see left it", ly < 1 ? "-" : `${ly > 2026 ? Math.round(ly - 2026.96) + " BCE" : "in " + Math.round(2026.96 - ly) + " CE"} (${fmt(Math.round(ly), 0)} years ago)`] : null,
    dist && lum ? ["Luminosity (visual)", `${lum >= 100 ? fmt(Math.round(lum), 0) : lum.toPrecision(3)} × the Sun`] : null,
    dist && absmag != null ? ["Absolute magnitude", absmag.toFixed(2)] : null,
    variable ? ["Variable star", `${variable}${vmin || vmax ? `, V ${Math.min(vmin, vmax).toFixed(2)} to ${Math.max(vmin, vmax).toFixed(2)}` : ""}`] : null,
    base ? ["Multiple system", base] : null,
  ].filter(Boolean);
  $("#info").innerHTML = `
    <div class="head">
      <h2><span class="dot" style="background:${tempCss(T)}"></span>${name}<button class="close" title="Close (Esc)">&#10005;</button></h2>
      <div class="kind">${spectWords(spect)}${conName ? " in " + conName : ""}</div>
      <div class="desc">${ds.filter((x) => x !== name).join(" · ")}</div>
    </div>
    <div class="acts"><button id="aLook" title="Turn the view from ${siteShort()} toward it">${st.ground ? "Centre view" : "Look from " + siteShort()}</button></div>
    <div class="sect"><div class="hdr">Now</div><table id="live"></table></div>
    <div class="sect"><div class="hdr">Star</div><table>${rows.map(([a, c]) => `<tr><td>${a}</td><td>${c}</td></tr>`).join("")}</table></div>
    <div class="sect" style="color:var(--dim);font-size:11.5px">HYG 4.1 catalogue (Hipparcos, Yale Bright Star, Gliese); positions for Dec 2026 with proper motion.</div>`;
  $("#info").classList.remove("hide");
  $("#info .close").onclick = () => select(null);
  $("#aLook").onclick = () => {
    const gFov = st.ground ? st.gFov : 40 * DEG;
    setGround(true);
    if (lookAtDir(starApparent(starDir(i)), Math.min(gFov, 40 * DEG)) < 0) toast(`${name} is below the horizon at ${siteShort()} right now`);
  };
  starLive();
}
function starLive() {
  const i = st.star;
  if (i == null || !$("#live")) return;
  const d = starDir(i);
  const [ra, de] = raDec(d);
  const sf = siteFrame(), u = st.ground ? starApparent(d) : d;
  const alt = Math.asin(v3.dot(u, sf.up)) / DEG, az = (Math.atan2(v3.dot(u, sf.east), v3.dot(u, sf.north)) / DEG + 360) % 360;
  $("#live").innerHTML = [
    ["RA / Dec (ICRS)", `${hms(ra)} / ${dms(de)}`],
    [`From ${siteShort()}`, alt > 0 ? `alt ${alt.toFixed(1)}°, az ${az.toFixed(1)}° (up)` : `below horizon (alt ${alt.toFixed(1)}°)`],
  ].map(([a, c]) => `<tr><td>${a}</td><td>${c}</td></tr>`).join("");
}
// background exposure of the last frame (for what the eye can see)
function bgExposure() {
  const a = new Float32Array(4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, adaptF[adaptI].f); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, a); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return a[1] > 0 ? a[1] : EYE_E;
}
// the star under the cursor: among those drawn visibly (PSF peak as the star shader computes it),
// not behind a body or below the horizon, nearest the click with a preference for bright ones
function pickStar(x, y) {
  if (!opt.stars) return -1;
  const th = Math.tan(cam.fov / 2), asp = W / H, kCss = innerHeight / H;
  const pixSr = (Math.min((2 * th) / innerHeight, REF_PIX) * kCss) ** 2;
  const k0 = 1361 * 10 ** (-0.4 * 26.74) * bgExposure() * 2 ** st.ev / pixSr / (2 * Math.PI * cam.sigPt ** 2), uDet = opt.eye ? 0.02 : 0;
  const disks = [];
  for (const k of KEYS) {
    if (k === obsKey()) continue;
    const pr = project(SV[k].p);
    if (!pr) continue;
    const rpx = Math.asin(Math.min(1, BODIES[k].radii[0] / v3.len(v3.sub(SV[k].p, cam.p)))) / ((2 * th) / innerHeight);
    if (rpx > 1.5) disks.push([pr[0], pr[1], rpx]);
  }
  let best = -1, bs = 1e9;
  for (let i = 0; i < NSTAR; i++) {
    const pk = k0 * 10 ** (-0.4 * starArr[6 * i + 3]);
    const vis = (pk * pk * pk) / (pk * pk + uDet * uDet);
    if (vis < 0.004) break;                                    // sorted brightest first
    const d = starApparent(starDir(i));
    const z = v3.dot(d, cam.f);
    if (z <= 0) continue;
    const sx = ((v3.dot(d, cam.r) / (z * th * asp)) * 0.5 + 0.5) * innerWidth, sy = (0.5 - (v3.dot(d, cam.u) / (z * th)) * 0.5) * innerHeight;
    const r = Math.hypot(sx - x, sy - y);
    if (r > 12) continue;
    if (st.ground && v3.dot(d, cam.up) < 0) continue;
    if (disks.some(([cx, cy, rr]) => Math.hypot(sx - cx, sy - cy) < rr)) continue;
    const sc = r - 3 * Math.log10(vis / 0.004);
    if (sc < bs) { bs = sc; best = i; }
  }
  return best;
}
const starMark = document.createElement("div");
starMark.className = "smark"; starMark.innerHTML = "<span></span>";
labelsEl.appendChild(starMark);
function updateLabels() {
  const placed = [];
  const th = Math.tan(cam.fov / 2), pixAng = (2 * th) / innerHeight;
  for (const k of KEYS) lbl[k].style.display = "none";
  for (const [, el] of starLbl) el.style.display = "none";
  if (!opt.labels) return;
  // on-screen disks (for label occlusion)
  const disks = [];
  const items = [];
  for (const k of KEYS) {
    if (k === obsKey()) continue;
    const pr = project(SV[k].p);
    if (!pr) continue;
    const rpx = Math.asin(Math.min(1, BODIES[k].radii[0] / v3.len(v3.sub(SV[k].p, cam.p)))) / pixAng;
    if (rpx > 2) disks.push([pr[0], pr[1], rpx, pr[2], k]);
    items.push({ k, pr, rpx, b: BODIES[k] });
  }
  const hidden = (x, y, depth, self) => disks.some(([cx, cy, r, z, k]) => k !== self && z < depth && Math.hypot(x - cx, y - cy) < r);
  const prio = (x) => (x.k === st.focus || x.k === st.selected ? 0 : x.b.kind === "star" ? 1 : x.b.kind === "planet" ? 2 : x.b.kind === "dwarf" ? 3 : 4);
  items.sort((a, b) => prio(a) - prio(b) || a.pr[2] - b.pr[2]);
  for (const x of items) {
    const { k, pr, b, rpx } = x;
    if (pr[0] < -50 || pr[0] > innerWidth + 50 || pr[1] < -20 || pr[1] > innerHeight + 20) continue;
    if (rpx > 60) continue;                                     // big on screen: obvious, no label
    if (st.ground && v3.dot(v3.norm(v3.sub(SV[k].p, cam.p)), cam.up) < 0) continue;
    if (hidden(pr[0], pr[1], pr[2], k)) continue;
    // moons: only when separated from their planet on screen
    if (b.kind === "moon" && k !== st.focus && k !== st.selected) {
      const pp = project(SV[b.parent].p);
      if (pp && Math.hypot(pp[0] - pr[0], pp[1] - pr[1]) < 26 + Math.max(0, rpx)) continue;
    }
    // small: the marker circle sits on the body; resolved: the name sits off the upper-right limb
    const big = rpx > 4;
    const lx = big ? pr[0] + rpx * 0.72 + 4 : pr[0], ly = big ? pr[1] - rpx * 0.72 : pr[1];
    lbl[k].classList.toggle("nodot", big);
    if (placed.some(([px, py]) => Math.abs(px - lx) < 70 && Math.abs(py - ly) < 14)) continue;
    placed.push([lx, ly]);
    const el = lbl[k];
    el.style.display = "block"; el.style.left = `${lx}px`; el.style.top = `${ly}px`;
  }
  starMark.style.display = "none";
  if (st.star != null) {
    const d = starApparent(starDir(st.star));
    const pr = (!st.ground || v3.dot(d, cam.up) > 0) && project(v3.add(cam.p, v3.mul(d, 1e15)));
    if (pr && pr[0] > -20 && pr[0] < innerWidth + 20 && pr[1] > -20 && pr[1] < innerHeight + 20) {
      starMark.style.display = "block"; starMark.style.left = `${pr[0]}px`; starMark.style.top = `${pr[1]}px`;
      starMark.firstChild.textContent = starNames[st.star] || "";
      placed.push([pr[0] + 30, pr[1]]);
    }
  }
  if (!opt.stars) return;
  for (const [i, el] of starLbl) {
    const d = starApparent([starArr[6 * i], starArr[6 * i + 1], starArr[6 * i + 2]]);
    if (st.ground && v3.dot(d, cam.up) < 0.02) continue;
    const pr = project(v3.add(cam.p, v3.mul(d, 1e15)));
    if (!pr || pr[0] < 0 || pr[0] > innerWidth || pr[1] < 0 || pr[1] > innerHeight) continue;
    if (hidden(pr[0], pr[1], Infinity, null)) continue;
    if (placed.some(([px, py]) => Math.abs(px - pr[0]) < 60 && Math.abs(py - pr[1]) < 14)) continue;
    placed.push([pr[0], pr[1]]);
    el.style.display = "block"; el.style.left = `${pr[0]}px`; el.style.top = `${pr[1]}px`;
  }
}

// ------------------------------------------------------------------ sky guides
// Constellation figures and IAU boundaries (J2000 / ICRS, from d3-celestial), the equatorial grid of
// date (true equator and equinox: apparent RA / Dec), the ecliptic of date, and the local horizon grid
// on the ground. Drawn over the tone-mapped image, behind bodies and above the horizon.
const GUIDE = { fig: null, bnd: null, names: [], sp: null, eqM: null, eclM: null, horM: null, fN: -1 };
const unitRaDec = (ra, de) => { const a = ra * DEG, d = de * DEG; return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)]; };
function guideVao(arr) {
  const vao = gl.createVertexArray(), buf = gl.createBuffer();
  gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW);
  for (const [i, n, off] of [[0, 3, 0], [1, 3, 12], [2, 2, 24]]) {
    gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 32, off); gl.vertexAttribDivisor(i, 1);
  }
  gl.bindVertexArray(null);
  return { vao, n: arr.length / 8 };
}
fetch(DATA + "constellations.json").then((r) => r.json()).then((c) => {
  // polylines -> instanced segments (a, b, star flags), at most 1 deg long so refraction can bend them
  const segs = (list, stars) => {
    const out = [];
    for (const flat of list) {
      const pts = [];
      for (let i = 0; i < flat.length; i += 2) pts.push(unitRaDec(flat[i], flat[i + 1]));
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i], b = pts[i + 1], ang = Math.acos(clamp(v3.dot(a, b), -1, 1)), s = Math.sin(ang);
        const n = Math.max(1, Math.ceil(ang / DEG));
        let q0 = a;
        for (let j = 1; j <= n; j++) {
          const t = j / n, q1 = j === n || s < 1e-9 ? b : v3.add(v3.mul(a, Math.sin((1 - t) * ang) / s), v3.mul(b, Math.sin(t * ang) / s));
          out.push(...q0, ...q1, stars && j === 1 ? 1 : 0, stars && j === n ? 1 : 0);
          q0 = q1;
        }
      }
    }
    return out;
  };
  GUIDE.fig = guideVao(segs(c.lines.map((x) => x[1]), true));
  GUIDE.bnd = guideVao(segs(c.bounds, false));
  GUIDE.names = c.names.map(([ab, name, , ra, de, rank]) => {
    const el = document.createElement("div");
    el.className = "glbl cname"; el.textContent = name; el.style.display = "none";
    labelsEl.appendChild(el);
    return { ab, u: unitRaDec(ra, de), rank, el };
  });
}).catch((e) => console.warn("constellations", e));
const DEC_STEPS = [0.25, 0.5, 1, 2, 5, 10, 15, 30];
const RA_STEPS = [0.25, 0.5, 1.25, 2.5, 5, 7.5, 15, 30];           // 1m, 2m, 5m, 10m, 20m, 30m, 1h, 2h
const AZ_STEPS = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 45];
function guideFrames() {
  if (GUIDE.fN === frameN) return;
  GUIDE.fN = frameN;
  GUIDE.eqM = E.trueEquatorMatrix(st.jd);
  GUIDE.eclM = E.eclipticOfDateMatrix(st.jd);
  if (st.ground) { const s = siteFrame(); GUIDE.horM = [...s.north, ...s.east, ...s.up]; } else GUIDE.horM = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  // line spacing: about 80 CSS px at the centre of the view; meridians allow for their convergence there
  const want = ((2 * Math.tan(cam.fov / 2)) / innerHeight / DEG) * 80;
  const pick = (L, w) => L.find((x) => x >= w) || L[L.length - 1];
  const fe = m3.mulv(GUIDE.eqM, cam.f), fh = m3.mulv(GUIDE.horM, cam.f);
  GUIDE.sp = {
    eq: [pick(RA_STEPS, want / Math.max(0.1, Math.hypot(fe[0], fe[1]))), pick(DEC_STEPS, want)],
    hor: [pick(AZ_STEPS, want / Math.max(0.1, Math.hypot(fh[0], fh[1]))), pick(DEC_STEPS, want)],
  };
}
const azOn = () => opt.azgrid && st.ground;
function drawGuides() {
  const grids = opt.eqgrid || opt.ecl || azOn(), lines = (opt.cons && GUIDE.fig) || (opt.bounds && GUIDE.bnd);
  if (!grids && !lines) return;
  guideFrames();
  const k = W / innerWidth, refr = earthSky() ? 1 : 0, hor = st.ground ? 1 : 0;   // device px per CSS px
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  if (grids) {
    const sp = GUIDE.sp;
    P.grid.use(); setCommon(P.grid);
    P.grid.fv("uUp", cam.up).fv("uBeta", cam.beta).i("uRefr", refr).i("uHorizon", hor)
      .m3("uEq", GUIDE.eqM).m3("uEcl", GUIDE.eclM).m3("uHor", GUIDE.horM)
      .f("uOn", opt.eqgrid ? 1 : 0, opt.ecl ? 1 : 0, azOn() ? 1 : 0)
      .f("uEqSp", sp.eq[0] * DEG, sp.eq[1] * DEG).f("uHorSp", sp.hor[0] * DEG, sp.hor[1] * DEG)
      .f("uHalfW", 0.5 * k).f("uMinPx", 40 * k).tex("uHdr", 0, hdr.t);
    fullscreen();
  }
  if (lines) {
    P.skyline.use(); setCommon(P.skyline);
    P.skyline.fv("uBeta", cam.beta).fv("uUp", cam.up).i("uRefr", refr).i("uHorizon", hor).tex("uHdr", 0, hdr.t);
    if (opt.bounds && GUIDE.bnd) {
      P.skyline.f("uHalfW", 0.45 * k).f("uGap", 0).f("uColor", 0.9, 0.62, 0.36, 0.4);
      gl.bindVertexArray(GUIDE.bnd.vao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, GUIDE.bnd.n);
    }
    if (opt.cons && GUIDE.fig) {
      P.skyline.f("uHalfW", 0.6 * k).f("uGap", 6 * k).f("uColor", 0.5, 0.7, 1.0, 0.55);
      gl.bindVertexArray(GUIDE.fig.vao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, GUIDE.fig.n);
    }
    gl.bindVertexArray(null);
  }
  gl.disable(gl.BLEND);
}
// labels: constellation names, grid values along the parallel and meridian nearest the view centre
const gPool = [];
function updateGuideLabels() {
  let used = 0;
  for (const c of GUIDE.names) c.el.style.display = "none";
  const grids = opt.eqgrid || azOn();
  if (opt.cons || grids) {
    guideFrames();
    const th = Math.tan(cam.fov / 2), pixAng = (2 * th) / innerHeight, disks = [];
    for (const k of KEYS) {
      if (k === obsKey()) continue;
      const pr = project(SV[k].p);
      const rpx = pr && Math.asin(Math.min(1, BODIES[k].radii[0] / v3.len(v3.sub(SV[k].p, cam.p)))) / pixAng;
      if (pr && rpx > 2) disks.push([pr[0], pr[1], rpx]);
    }
    const onScreen = (u, m = 0) => {   // apparent ICRF direction -> screen point, or null
      if (st.ground && v3.dot(u, cam.up) < 0.003) return null;
      const pr = project(v3.add(cam.p, v3.mul(u, 1e15)));
      if (!pr || pr[0] < m || pr[0] > innerWidth - m || pr[1] < m || pr[1] > innerHeight - m) return null;
      return disks.some(([x, y, r]) => Math.hypot(pr[0] - x, pr[1] - y) < r) ? null : pr;
    };
    const refract = (u) => {                                   // apparent (aberrated) -> refracted
      if (!earthSky()) return u;
      const sn = v3.dot(u, cam.up), alt = Math.asin(clamp(sn, -1, 1));
      if (alt <= -0.03) return u;
      const hz = v3.norm(v3.sub(u, v3.mul(cam.up, sn))), a2 = alt + E.refraction(alt);
      return v3.add(v3.mul(hz, Math.cos(a2)), v3.mul(cam.up, Math.sin(a2)));
    };
    const put = (pr, txt, cls) => {
      let el = gPool[used];
      if (!el) { el = document.createElement("div"); labelsEl.appendChild(el); gPool.push(el); }
      used++;
      if (el._t !== txt) { el.textContent = txt; el._t = txt; }
      if (el._c !== cls) { el.className = cls; el._c = cls; }
      el.style.display = "block"; el.style.left = `${pr[0]}px`; el.style.top = `${pr[1]}px`;
    };
    if (opt.cons) {
      const fovDeg = cam.fov / DEG;
      for (const c of GUIDE.names) {
        if (c.rank > (fovDeg > 100 ? 1 : fovDeg > 60 ? 2 : 3)) continue;
        const pr = onScreen(starApparent(c.u), 20);
        if (!pr) continue;
        c.el.style.display = "block"; c.el.style.left = `${pr[0]}px`; c.el.style.top = `${pr[1]}px`;
      }
    }
    // a grid's labels: longitudes along the parallel nearest the view centre, latitudes along the meridian
    const gridLabels = (M, sp, toDir, lonTxt, latTxt, cls) => {
      const f = m3.mulv(M, cam.f), lat0 = Math.asin(clamp(f[2], -1, 1)) / DEG, lon0 = Math.atan2(f[1], f[0]) / DEG;
      const halfDiag = Math.atan(th * Math.hypot(innerWidth / innerHeight, 1)) / DEG;
      const latL = clamp(Math.round(lat0 / sp[1]) * sp[1], -90 + sp[1], 90 - sp[1]);
      const nLon = Math.min(Math.ceil(180 / sp[0]), Math.ceil(halfDiag / (sp[0] * Math.max(0.05, Math.cos(latL * DEG)))) + 1);
      const lonC = Math.round(lon0 / sp[0]) * sp[0];
      const seen = new Set();
      for (let i = -nLon; i <= nLon && used < 160; i++) {
        const lon = Math.round(((((lonC + i * sp[0]) % 360) + 360) % 360) * 1000) / 1000 % 360;
        if (seen.has(lon)) continue;
        seen.add(lon);
        const pr = onScreen(toDir(m3.tmulv(M, unitRaDec(lon, latL))), 12);
        if (pr) put(pr, lonTxt(lon), cls);
      }
      const nLat = Math.ceil(halfDiag / sp[1]) + 1;
      for (let i = -nLat; i <= nLat && used < 160; i++) {
        const lat = Math.round(lat0 / sp[1]) * sp[1] + i * sp[1];
        if (Math.abs(lat) > 90 || lat === latL) continue;
        const pr = onScreen(toDir(m3.tmulv(M, unitRaDec(lonC, lat))), 12);
        if (pr) put(pr, latTxt(lat), cls);
      }
    };
    const dms = (x, unit) => {   // 12.5 -> "12°30′"
      const a = Math.abs(x), d = Math.floor(a + 1e-9), m = Math.round((a - d) * 60);
      return `${x < 0 ? "−" : x > 0 && unit === "°" ? "+" : ""}${d}${unit}${m ? m + "′" : ""}`;
    };
    if (opt.eqgrid) {
      gridLabels(GUIDE.eqM, GUIDE.sp.eq, refract, (ra) => {
        const mins = Math.round((ra / 15) * 60), h = Math.floor(mins / 60) % 24, m = mins % 60;
        return m ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`;
      }, (de) => dms(de, "°"), "glbl geq");
    }
    if (azOn()) {
      const CARD = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };
      gridLabels(GUIDE.horM, GUIDE.sp.hor, (u) => u, (az) => CARD[az] || dms(az, "°").replace("+", ""),
        (alt) => dms(alt, "°").replace("+", ""), "glbl ghor");
    }
  }
  for (let i = used; i < gPool.length; i++) if (gPool[i].style.display !== "none") gPool[i].style.display = "none";
}

function updateUi() {
  updateLabels();
  updateGuideLabels();
  drawRuler();
  if (frameN % 6 === 0) {
    const d = new Date(Math.round(E.dateFromJd(st.jd + IST).getTime() / 1000) * 1000);
    const pad = (x) => String(x).padStart(2, "0");
    const big = `${d.getUTCDate()} ${d.toLocaleString("en", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} IST`;
    const u = new Date(Math.round(E.dateFromJd(st.jd).getTime() / 1000) * 1000);
    if (!TL.edit) $("#clock .big").textContent = big;
    $("#clock .utc").textContent = `${u.toISOString().slice(0, 19).replace("T", " ")} UTC · ${st.ground ? `${siteShort()}${site.body !== "earth" ? ", " + BODIES[site.body].name : ""}, local solar time ${hhmm(localSolarTime())}` : "focus: " + BODIES[st.focus].name}`;
    $("#rate").textContent = st.playing ? rateName(RATES[rateIdx]) : "paused";
    $("#tPlay").innerHTML = st.playing ? "&#10074;&#10074;" : "&#9654;";
    drawOverview();
    infoLive();
    $("#stats").textContent = `${fpsAvg.toFixed(0)} fps · ${W}×${H} (${Math.round(st.scale * 100)}%)`;
  }
}

// ------------------------------------------------------------------ time controls
const setRate = (i) => { rateIdx = Math.max(0, Math.min(RATES.length - 1, i)); st.playing = RATES[rateIdx] !== 0; TL.vel = 0; };
$("#tPlay").onclick = () => { if (!st.playing && RATES[rateIdx] === 0) rateIdx = RATE0 + 1; st.playing = !st.playing; TL.vel = 0; };
$("#tFwd").onclick = () => setRate(rateIdx + 1);
$("#tBack").onclick = () => setRate(rateIdx - 1);
$("#tNow").onclick = () => { st.jd = JD_EPOCH; TL.vel = 0; toast("Back to the start: 19 Dec 2026, 00:00 IST"); };

// Time ruler: a strip of IST wall-clock time centred on "now" (the needle). Drag it like a map
// (with a fling), scroll over it to change the scale from about a minute to twenty years.
const YR = 365.25 * 86400, MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const TL = { span: 86400, vel: 0, drag: null, edit: null, key: "", maj: null, mnr: null, el: $("#ruler"), cv: $("#ruler canvas") };
const SPAN_MIN = 30, SPAN_MAX = 20 * YR;
const TICKS = [["s", 1], ["s", 2], ["s", 5], ["s", 10], ["s", 15], ["s", 30], ["m", 1], ["m", 2], ["m", 5], ["m", 10], ["m", 15], ["m", 30],
  ["h", 1], ["h", 2], ["h", 3], ["h", 6], ["h", 12], ["d", 1], ["d", 2], ["w", 1], ["M", 1], ["M", 2], ["M", 3], ["M", 6],
  ["y", 1], ["y", 2], ["y", 5], ["y", 10], ["y", 20], ["y", 50]];
const USEC = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, M: YR / 12, y: YR };
const tickSec = ([u, n]) => USEC[u] * n;
// whether every boundary of tick b is also a boundary of tick a (a can subdivide b)
const divides = (a, b) => {
  if (b[0] === "y") return a[0] === "y" ? b[1] % a[1] === 0 : a[0] === "M" ? 12 % a[1] === 0 : a[0] !== "w" && 86400 % tickSec(a) === 0;
  if (b[0] === "M") return a[0] === "M" ? b[1] % a[1] === 0 : a[0] !== "w" && 86400 % tickSec(a) === 0;
  return a[0] !== "M" && a[0] !== "y" && tickSec(b) % tickSec(a) === 0;
};
const wallDate = (jd) => new Date(Math.round((jd + IST - 2440587.5) * 86400) * 1000); // IST wall clock in the UTC fields
const wallJd = (y, m, d = 1, h = 0, mi = 0, s = 0) => Date.UTC(y, m, d, h, mi, 0) / 86400000 + s / 86400 + 2440587.5 - IST;
function tickList([u, n], jdA, jdB) {
  const out = [];
  if (u === "M" || u === "y") { // calendar steps
    const d = wallDate(jdA);
    let y = d.getUTCFullYear(), m = 0;
    if (u === "y") y = Math.floor(y / n) * n; else m = Math.floor(d.getUTCMonth() / n) * n;
    for (let i = 0; i < 4000; i++) {
      const jd = wallJd(y, m);
      if (jd > jdB) break;
      if (jd >= jdA) out.push(jd);
      if (u === "y") y += n; else if ((m += n) >= 12) { m -= 12; y++; }
    }
    return out;
  }
  // fixed steps counted from a wall midnight (JD + 0.5 is a whole number there; JD 0 was a Monday)
  const S = (USEC[u] * n) / 86400;
  for (let k = Math.ceil((jdA + IST + 0.5) / S - 1e-9), i = 0; i < 4000; i++, k++) {
    const jd = k * S - IST - 0.5;
    if (jd > jdB) break;
    out.push(jd);
  }
  return out;
}
function tickLabel(u, jd) { // [text, emphasised]
  const d = wallDate(jd), pad = (x) => String(x).padStart(2, "0");
  const h = d.getUTCHours(), mi = d.getUTCMinutes(), s = d.getUTCSeconds(), day = d.getUTCDate(), mo = d.getUTCMonth(), y = d.getUTCFullYear();
  const midnight = !h && !mi && !s, newYear = midnight && day === 1 && mo === 0;
  if (u === "y" || newYear) return [`${y}`, u !== "y"];
  if (u === "M") return [MON[mo], false];
  if (u === "d" || u === "w") return [`${day} ${MON[mo]}`, day === 1];
  if (midnight) return [`${day} ${MON[mo]}`, true];
  return [u === "s" ? `${pad(h)}:${pad(mi)}:${pad(s)}` : `${pad(h)}:${pad(mi)}`, false];
}
function spanName(s) {
  for (const [v, nm] of [[YR, "year"], [YR / 12, "month"], [86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]]) {
    if (s < v * 0.999 && v > 1) continue;
    const k = s / v, x = k < 9.95 ? Math.round(k * 10) / 10 : Math.round(k);
    return `${x} ${nm}${x === 1 ? "" : "s"}`;
  }
}
const setSpan = (s) => { TL.span = Math.max(SPAN_MIN, Math.min(SPAN_MAX, s)); $("#spanTxt").textContent = spanName(TL.span); };
setSpan(TL.span);
function drawRuler() {
  const w = TL.el.clientWidth, h = TL.el.clientHeight, dpr = devicePixelRatio || 1;
  const key = `${st.jd}|${TL.span}|${w}|${h}|${dpr}`;
  if (key === TL.key || !w) return;
  TL.key = key;
  const cv = TL.cv;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const c = cv.getContext("2d");
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const spd = TL.span / 86400, pxd = w / spd, jdA = st.jd - spd / 2, jdB = st.jd + spd / 2;
  const X = (jd) => (jd - st.jd) * pxd + w / 2;
  // outside the ephemeris
  c.fillStyle = "rgba(0,0,0,0.5)";
  if (jdA < JD_MIN) c.fillRect(0, 0, X(JD_MIN), h);
  if (jdB > JD_MAX) c.fillRect(X(JD_MAX), 0, w - X(JD_MAX), h);
  // major ticks carry labels and need room; minor ticks are the finest subdivision that stays legible
  let maj = TICKS.findIndex((t) => (tickSec(t) / 86400) * pxd >= 86);
  if (maj < 0) maj = TICKS.length - 1;
  let mnr = maj;
  for (let i = maj - 1; i >= 0 && (tickSec(TICKS[i]) / 86400) * pxd >= 7; i--) if (divides(TICKS[i], TICKS[maj])) mnr = i;
  TL.maj = TICKS[maj]; TL.mnr = TICKS[mnr];
  c.fillStyle = "rgba(255,255,255,0.22)";
  if (mnr !== maj) for (const jd of tickList(TICKS[mnr], jdA, jdB)) c.fillRect(Math.round(X(jd)) - 0.5, h - 6, 1, 6);
  c.textAlign = "center"; c.textBaseline = "alphabetic";
  for (const jd of tickList(TICKS[maj], jdA - spd * 0.1, jdB + spd * 0.1)) {
    const x = Math.round(X(jd)) - 0.5, [txt, em] = tickLabel(TICKS[maj][0], jd);
    c.fillStyle = em ? "rgba(255,255,255,0.75)" : "rgba(255,255,255,0.45)";
    c.fillRect(x, h - 12, 1, 12);
    c.font = `${em ? 600 : 400} 11px system-ui, -apple-system, "Segoe UI", sans-serif`;
    c.fillStyle = em ? "#e8eaed" : "#aeb4bf";
    c.fillText(txt, x + 0.5, h - 17);
  }
  // fade the ends so labels slide in and out
  c.globalCompositeOperation = "destination-out";
  for (const [x0, x1] of [[0, 36], [w, w - 36]]) {
    const g = c.createLinearGradient(x0, 0, x1, 0);
    g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
    c.fillStyle = g; c.fillRect(Math.min(x0, x1), 0, 36, h);
  }
  c.globalCompositeOperation = "source-over";
  // needle
  c.fillStyle = "#8ab4f8";
  c.fillRect(Math.round(w / 2) - 1, 0, 2, h);
  c.beginPath(); c.moveTo(w / 2 - 5, 0); c.lineTo(w / 2 + 5, 0); c.lineTo(w / 2, 5); c.fill();
}
TL.el.addEventListener("pointerdown", (e) => {
  if (e.button) return;
  e.preventDefault();
  TL.el.setPointerCapture(e.pointerId);
  TL.drag = { x: e.clientX, jd: st.jd, play: st.playing, hist: [[performance.now(), st.jd]] };
  st.playing = false; TL.vel = 0;
  TL.el.classList.add("drag");
});
TL.el.addEventListener("pointermove", (e) => {
  const d = TL.drag;
  if (!d) return;
  st.jd = clampJd(d.jd - ((e.clientX - d.x) / TL.el.clientWidth) * (TL.span / 86400));
  const now = performance.now();
  d.hist.push([now, st.jd]);
  while (d.hist.length > 2 && now - d.hist[0][0] > 90) d.hist.shift();
});
const rulerUp = (e) => {
  const d = TL.drag;
  if (!d) return;
  TL.drag = null; TL.el.classList.remove("drag");
  st.playing = d.play;
  const now = performance.now(), [t0, j0] = d.hist[0], tl = d.hist[d.hist.length - 1][0];
  if (!d.play && e.type === "pointerup" && now - tl < 50 && now - t0 > 8) TL.vel = (st.jd - j0) / ((now - t0) / 1000);
};
TL.el.addEventListener("pointerup", rulerUp);
TL.el.addEventListener("pointercancel", rulerUp);
TL.el.addEventListener("wheel", (e) => {
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
  setSpan(TL.span * Math.exp(dy * 0.0025));
}, { passive: false });
const SPAN_STEPS = [60, 300, 900, 3600, 6 * 3600, 86400, 3 * 86400, 7 * 86400, YR / 12, YR / 4, YR, 3 * YR, 10 * YR, 20 * YR];
$("#zIn").onclick = () => setSpan([...SPAN_STEPS].reverse().find((s) => s < TL.span * 0.99) || SPAN_MIN);
$("#zOut").onclick = () => setSpan(SPAN_STEPS.find((s) => s > TL.span * 1.01) || SPAN_MAX);
function stepTime(dir, tick) { // one tick of the ruler, calendar-aware for months and years
  if (!tick) return;
  const [u, n] = tick;
  if (u === "M" || u === "y") {
    const d = wallDate(st.jd);
    st.jd = clampJd(wallJd(d.getUTCFullYear(), d.getUTCMonth() + dir * n * (u === "y" ? 12 : 1), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  } else st.jd = clampJd(st.jd + (dir * tickSec(tick)) / 86400);
  TL.vel = 0;
}
// overview of the whole ephemeris span: click or drag to jump
const OV = { el: $("#overview"), win: $("#overview .win"), mark: $("#overview .mark"), drag: false };
{
  const y0 = wallDate(JD_MIN).getUTCFullYear(), y1 = wallDate(JD_MAX).getUTCFullYear();
  const step = [1, 2, 5, 10, 20, 50].find((s) => (y1 - y0) / s <= 8) || 100, out = [];
  for (let y = Math.ceil((y0 + 1) / step) * step; y <= y1; y += step) {
    const f = (wallJd(y, 0) - JD_MIN) / (JD_MAX - JD_MIN);
    if (f > 0.03 && f < 0.97) out.push(`<span style="left:${(f * 100).toFixed(2)}%">${y}</span>`);
  }
  $("#overview .yrs").innerHTML = out.join("");
}
const ovJd = (e) => { const r = OV.el.getBoundingClientRect(); return JD_MIN + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (JD_MAX - JD_MIN); };
OV.el.addEventListener("pointerdown", (e) => { if (e.button) return; e.preventDefault(); OV.el.setPointerCapture(e.pointerId); OV.drag = true; TL.vel = 0; st.jd = ovJd(e); });
OV.el.addEventListener("pointermove", (e) => { if (OV.drag) st.jd = ovJd(e); });
for (const ev of ["pointerup", "pointercancel"]) OV.el.addEventListener(ev, () => { OV.drag = false; });
function drawOverview() {
  const R = JD_MAX - JD_MIN, f = (j) => ((clampJd(j) - JD_MIN) / R) * 100, half = TL.span / 86400 / 2;
  const a = f(st.jd - half), b = f(st.jd + half);
  OV.mark.style.left = `${f(st.jd)}%`;
  OV.win.style.left = `${a}%`; OV.win.style.width = `max(2px, ${b - a}%)`;
}
// click the date to type one (IST)
function parseIst(s) {
  s = s.trim().toLowerCase();
  if (s === "now") return E.jdFromDate(new Date());
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t,]+(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2}(?:\.\d*)?))?)?$/);
  return m ? wallJd(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) : null;
}
$("#clock .big").onclick = () => {
  if (TL.edit) return;
  const big = $("#clock .big"), inp = document.createElement("input"), d = wallDate(st.jd), pad = (x) => String(x).padStart(2, "0");
  inp.className = "dt"; inp.spellcheck = false;
  inp.value = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  inp.title = "YYYY-MM-DD HH:MM[:SS] in IST, or 'now'. Enter to go, Esc to cancel";
  big.style.display = "none"; big.after(inp); inp.focus(); inp.select();
  TL.edit = inp;
  const done = (go) => {
    if (TL.edit !== inp) return;
    if (go) {
      const jd = parseIst(inp.value);
      if (jd === null || isNaN(jd)) { toast("Use YYYY-MM-DD HH:MM (IST), or 'now'"); return; }
      if (jd < JD_MIN || jd > JD_MAX) toast(`Outside the ephemeris (${wallDate(JD_MIN).getUTCFullYear()} to ${wallDate(JD_MAX).getUTCFullYear()}); clamped`);
      st.jd = clampJd(jd); TL.vel = 0;
    }
    TL.edit = null; inp.remove(); big.style.display = ""; TL.key = "";
  };
  inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); };
  inp.onblur = () => done(false);
};
// debug: ?off=atmo,stars / ?on=cons,eqgrid set options before the checkboxes are synced
for (const o of (qs.get("off") || "").split(",")) if (o in opt) opt[o] = false;
for (const o of (qs.get("on") || "").split(",")) if (o in opt) opt[o] = true;
for (const b of document.querySelectorAll("[data-opt]")) { b.checked = opt[b.dataset.opt]; b.onchange = () => { opt[b.dataset.opt] = b.checked; }; }
$("#ev").oninput = (e) => { st.ev = +e.target.value; $("#evv").textContent = (st.ev > 0 ? "+" : "") + st.ev; };
$("#helpBtn").onclick = () => $("#help").classList.toggle("show");
const latLon = (la, lo) => `${Math.abs(la).toFixed(2)}° ${la < 0 ? "S" : "N"} ${(((lo % 360) + 360) % 360).toFixed(2)}° E`;
function setGround(on) {
  if (on && st.flight) endFlight();
  if (on) endPickSite();
  const was = st.ground;
  st.ground = on;
  $("#ground").classList.toggle("on", on);
  $("#obsSpace").classList.toggle("on", !on);
  if (on && !was) toast(`Standing at ${site.name}${site.body !== "earth" ? " on " + BODIES[site.body].name : ""} (${latLon(site.lat, site.lon)}${site.body === "earth" ? ", " + Math.round(site.h * 1000) + " m" : ""}), local solar time ${hhmm(localSolarTime())}`);
  if (st.selected) infoStatic(st.selected);
}
$("#ground").onclick = () => setGround(true);
$("#obsSpace").onclick = () => setGround(false);

// ---- observer anywhere: body, place presets, latitude / longitude, or a click on the globe
// No surface: the giants; Venus and Titan have one, but their cloud and haze decks hide the sky, and
// Hyperion (chaotic) and Nereid (pole unknown) have no rotation model to stand on.
const NO_SKY = { venus: "clouds hide the sky", titan: "haze hides the sky", hyperion: "tumbles chaotically", nereid: "rotation unknown" };
const SURF = ORDER.flatMap((k) => [k, ...KEYS.filter((j) => BODIES[j].parent === k && BODIES[j].kind === "moon")])
  .filter((k) => k !== "sun" && BODIES[k].style !== "gas");
const PRESETS = {
  earth: [["Pachmarhi, Madhya Pradesh", 22.4675, 78.4336, 1.067], ["Mauna Kea, Hawaii", 19.8207, -155.4681, 4.205],
    ["Cerro Paranal, Chile", -24.6272, -70.4044, 2.635], ["Greenwich, London", 51.4769, -0.0005, 0.046],
    ["North Pole", 90, 0, 0], ["South Pole station", -90, 0, 2.835]],
  moon: [["Tranquility Base (Apollo 11)", 0.6741, 23.473], ["Von Kármán crater (Chang'e 4, far side)", -45.4446, 177.5991], ["Lunar south pole", -89.9, 0]],
  mercury: [["Caloris basin", 30.5, 170.2], ["North pole", 89.9, 0]],
  mars: [["Jezero crater (Perseverance)", 18.4447, 77.4508], ["Gale crater (Curiosity)", -4.5895, 137.4417], ["Olympus Mons summit", 18.65, 226.2]],
  ceres: [["Occator crater", 19.82, 239.33]],
  pluto: [["Sputnik Planitia (Charon never rises)", 20, 175], ["Charon-facing hemisphere", 15, 15]],
  charon: [["Pluto-facing hemisphere", 10, 15]],
  phobos: [["Stickney crater", 1, 311]],
};
function presetsFor(k) {
  const b = BODIES[k], P = PRESETS[k] ? [...PRESETS[k]] : [];
  if (b.kind === "moon" && k !== "moon" && k !== "charon" && !NO_SKY[k]) {
    const par = BODIES[b.parent].name;
    P.push([`Facing ${par}`, 0, 25], [`Far side (${par} never rises)`, 0, 180]);
  }
  if (!P.length) P.push(["Equator, prime meridian", 0, 0]);
  return P;
}
const obsBody = $("#obsBody"), obsPreset = $("#obsPreset");
obsBody.innerHTML = SURF.map((k) => `<option value="${k}"${NO_SKY[k] ? " disabled" : ""}>${BODIES[k].kind === "moon" ? " " : ""}${BODIES[k].name}${NO_SKY[k] ? " (" + NO_SKY[k] + ")" : ""}</option>`).join("");
function fillPresets(k) {
  obsPreset.innerHTML = presetsFor(k).map(([n], i) => `<option value="${i}">${n}</option>`).join("") + `<option value="c">Custom</option>`;
}
function syncObsUi() {
  obsBody.value = site.body; fillPresets(site.body);
  const i = presetsFor(site.body).findIndex(([n, la, lo]) => n === site.name && la === site.lat && lo === site.lon);
  obsPreset.value = i >= 0 ? String(i) : "c";
  $("#obsLat").value = +site.lat.toFixed(4); $("#obsLon").value = +site.lon.toFixed(4);
  $("#obsNote").textContent = site.body === "earth" ? "geodetic latitude, longitude east (WGS84)" : "planetocentric latitude, longitude east (IAU)";
}
// stand somewhere; the first view looks at the parent planet if it is up, else away from the Sun
function land(k, name, lat, lon, h = 0) {
  if (NO_SKY[k]) { toast(`${BODIES[k].name}: ${NO_SKY[k]}`); return; }
  const moved = k !== site.body;
  Object.assign(site, { body: k, name, lat: clamp(lat, -90, 90), lon, h });
  syncObsUi();
  const wasGround = st.ground;
  st.ground = false; setGround(true);
  if (wasGround && !moved) return;
  const sf = siteFrame(), obs = v3.add(SV[k].p, sf.pos);
  const par = k === "pluto" ? "charon" : BODIES[k].parent;      // Pluto's companion hangs in its sky
  const dirTo = (j) => v3.norm(v3.sub(SV[j].p, obs));
  const altOf = (u) => Math.asin(v3.dot(u, sf.up));
  if (par && par !== "sun" && altOf(dirTo(par)) > 3 * DEG) {
    const d = v3.len(v3.sub(SV[par].p, obs)), ang = 2 * Math.asin(Math.min(1, BODIES[par].radii[0] / d));
    lookAtDir(dirTo(par), clamp(ang * 2.4, 30 * DEG, 100 * DEG), true);
  } else if (k === "earth") {
    lookAtDir(v3.add(v3.mul(sf.east, Math.cos(35 * DEG)), v3.mul(sf.up, Math.sin(35 * DEG))), 70 * DEG, true);
  } else {
    const su = dirTo("sun"), sAlt = altOf(su);
    let az = sAlt > -6 * DEG ? Math.atan2(v3.dot(su, sf.east), v3.dot(su, sf.north)) + Math.PI : lat >= 0 ? Math.PI : 0;
    const u = v3.add(v3.add(v3.mul(sf.north, Math.cos(az) * Math.cos(25 * DEG)), v3.mul(sf.east, Math.sin(az) * Math.cos(25 * DEG))), v3.mul(sf.up, Math.sin(25 * DEG)));
    lookAtDir(u, 75 * DEG, true);
  }
}
obsBody.onchange = () => { const k = obsBody.value, [n, la, lo, h] = presetsFor(k)[0]; land(k, n, la, lo, h || 0); };
obsPreset.onchange = () => {
  if (obsPreset.value === "c") return;
  const [n, la, lo, h] = presetsFor(site.body)[+obsPreset.value];
  land(site.body, n, la, lo, h || 0);
};
function goLatLon() {
  const la = parseFloat($("#obsLat").value), lo = parseFloat($("#obsLon").value);
  if (!isFinite(la) || !isFinite(lo)) { toast("Latitude and longitude in degrees, e.g. 18.4 and 77.5"); return; }
  land(site.body, latLon(la, lo), la, lo, 0);
}
$("#obsGo").onclick = goLatLon;
for (const id of ["#obsLat", "#obsLon"]) $(id).onkeydown = (e) => { if (e.key === "Enter") { goLatLon(); e.target.blur(); } e.stopPropagation(); };
// pick a spot: fly out to the body, then the next click on its disk is where you stand
$("#obsPick").onclick = () => {
  const k = site.body;
  if (st.ground) setGround(false);
  if (st.focus !== k || st.dist > viewDist(k) * 1.5) flyTo(k);
  st.pickSite = k; canvas.classList.add("pickmode"); $("#obsPick").classList.add("on");
  toast(`Click a spot on ${BODIES[k].name} to stand there (Esc cancels)`);
};
function endPickSite() { st.pickSite = null; canvas.classList.remove("pickmode"); $("#obsPick").classList.remove("on"); }
function pickSite(x, y) {
  const k = st.pickSite, th = Math.tan(cam.fov / 2);
  const nx = (x / innerWidth) * 2 - 1, ny = 1 - (y / innerHeight) * 2;
  const dw = v3.norm(v3.add(v3.add(cam.f, v3.mul(cam.r, nx * th * (W / H))), v3.mul(cam.u, ny * th)));
  const M = orientation(k), r = BODIES[k].radii;
  const o = m3.mulv(M, v3.sub(cam.p, SV[k].p)), d = m3.mulv(M, dw);
  const os = [o[0] / r[0], o[1] / r[1], o[2] / r[2]], ds = [d[0] / r[0], d[1] / r[1], d[2] / r[2]];
  const a = v3.dot(ds, ds), b = v3.dot(os, ds), c = v3.dot(os, os) - 1, disc = b * b - a * c;
  if (disc < 0 || -b - Math.sqrt(disc) < 0) { toast(`Missed: click on ${BODIES[k].name} itself`); return; }
  const q = v3.add(o, v3.mul(d, (-b - Math.sqrt(disc)) / a));
  let la = Math.asin(q[2] / v3.len(q)) / DEG;
  const lo = Math.atan2(q[1], q[0]) / DEG;
  if (k === "earth") la = Math.atan(Math.tan(la * DEG) / (1 - 1 / 298.257223563) ** 2) / DEG;    // geocentric -> geodetic
  endPickSite();
  land(k, latLon(la, lo), la, lo, 0);
}
syncObsUi();
let toastT = 0;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 3500); }

// mouse / touch: one drag for the canvas and the labels over it. preventDefault keeps the browser from
// starting a text selection (which used to sweep the labels and then the whole page); the drag is
// followed on window so it survives leaving the element it started on.
let drag = null;
function beginDrag(e, click) {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  e.preventDefault();
  if (st.flight) endFlight();          // grabbing the view ends a flight where it is
  drag = { x: e.clientX, y: e.clientY, moved: 0, id: e.pointerId, click };
  canvas.classList.add("drag");
}
canvas.addEventListener("pointerdown", (e) => beginDrag(e, (ev) => pick(ev.clientX, ev.clientY)));
addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY; drag.moved += Math.abs(dx) + Math.abs(dy);
  if (st.ground) {
    const k = st.gFov / innerHeight;
    st.T.gAz -= dx * k; st.T.gAlt = clamp(st.T.gAlt + dy * k, -0.2, Math.PI / 2 - 0.001);
  } else {
    st.T.yaw -= dx * 0.005; st.T.pitch = clamp(st.T.pitch + dy * 0.005, -1.55, 1.55);
  }
});
const endDrag = (e, cancel) => {
  if (!drag || e.pointerId !== drag.id) return;
  canvas.classList.remove("drag");
  const d = drag; drag = null;
  if (!cancel && d.moved < 4) d.click(e);
};
addEventListener("pointerup", (e) => endDrag(e, false));
addEventListener("pointercancel", (e) => endDrag(e, true));
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const f = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0018);
  if (st.ground) st.T.gFov = clamp(st.T.gFov * f, 0.2 * DEG, 100 * DEG);
  else if (e.shiftKey) st.T.fov = clamp(st.T.fov * f, 1 * DEG, 100 * DEG);
  else { if (st.flight) endFlight(); st.T.dist *= f; }
}, { passive: false });
function pick(x, y) {
  if (st.pickSite) return pickSite(x, y);
  let best = null, bd = 1e9;
  const th = Math.tan(cam.fov / 2), pixAng = (2 * th) / innerHeight;
  for (const k of KEYS) {
    if (k === obsKey()) continue;
    const pr = project(SV[k].p);
    if (!pr) continue;
    const rpx = Math.asin(Math.min(1, BODIES[k].radii[0] / v3.len(v3.sub(SV[k].p, cam.p)))) / pixAng;
    const d = Math.hypot(pr[0] - x, pr[1] - y);
    if (d < Math.max(rpx, 12) && d - rpx < bd) { bd = d - rpx; best = k; }
  }
  if (best) { select(best); return; }          // the card's Fly to / Close-up buttons travel
  const si = pickStar(x, y);
  if (si >= 0) selectStar(si);
}
addEventListener("keydown", (e) => {
  if (e.target.closest && e.target.closest("input, select, textarea")) return;
  if (e.key === " ") { e.preventDefault(); $("#tPlay").click(); }
  else if (e.key === ".") setRate(rateIdx + 1);
  else if (e.key === ",") setRate(rateIdx - 1);
  else if (e.key === "t" || e.key === "T") $("#tNow").click();
  else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); stepTime(e.key === "ArrowRight" ? 1 : -1, e.shiftKey ? TL.mnr : TL.maj); }
  else if (e.key === "/") { e.preventDefault(); $("#search").focus(); }
  else if (e.key === "g" || e.key === "G") setGround(!st.ground);
  else if (e.key === "o" || e.key === "O") document.querySelector('[data-opt="orbits"]').click();
  else if (e.key === "c" || e.key === "C") document.querySelector('[data-opt="cons"]').click();
  else if (e.key === "b" || e.key === "B") document.querySelector('[data-opt="bounds"]').click();
  else if (e.key === "e" || e.key === "E") document.querySelector('[data-opt="eqgrid"]').click();
  else if (e.key === "z" || e.key === "Z") document.querySelector('[data-opt="azgrid"]').click();
  else if (e.key === "k" || e.key === "K") document.querySelector('[data-opt="ecl"]').click();
  else if (e.key === "l" || e.key === "L") document.querySelector('[data-opt="labels"]').click();
  else if (e.key === "h" || e.key === "H" || e.key === "?") $("#helpBtn").click();
  else if (e.key === "Escape") { select(null); endPickSite(); $("#help").classList.remove("show"); }
});
addEventListener("resize", () => { W = 0; });

// ------------------------------------------------------------------ go
buildTree();
if (qs.has("ground")) setGround(true);
if (qs.has("site")) {
  SV = eph.states(jdTdb());
  const [k, la, lo] = qs.get("site").split(",");
  const pr = presetsFor(k).find(([, a, b]) => a === +la && b === +lo);
  if (la === undefined) { const [n, a, b, h] = presetsFor(k)[0]; land(k, n, a, b, h || 0); }
  else land(k, pr ? pr[0] : latLon(+la, +lo), +la, +lo, pr ? pr[3] || 0 : 0);
}
if (qs.has("look")) { SV = eph.states(jdTdb()); lookFromGround(qs.get("look"), true); }
st.dist = qs.has("dist") ? +qs.get("dist") : viewDist(st.focus);
if (qs.has("yaw")) st.yaw = +qs.get("yaw");
if (qs.has("pitch")) st.pitch = +qs.get("pitch");
if (qs.has("fov")) { st.fov = +qs.get("fov") * DEG; st.gFov = st.fov; }
if (qs.has("az")) st.gAz = +qs.get("az") * DEG;
if (qs.has("alt")) st.gAlt = +qs.get("alt") * DEG;
if (qs.has("play")) setRate(+qs.get("play"));
if (qs.has("at")) {       // debug: camera above planetocentric (east longitude, latitude) of the focus body
  const [lo, la] = qs.get("at").split(",").map((x) => +x * DEG);
  const M = orientation(st.focus);
  const e = m3.mulv(R_ECL, m3.tmulv(M, [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)]));
  st.yaw = Math.atan2(e[1], e[0]); st.pitch = Math.asin(e[2]);
}
if (qs.has("from")) {     // debug views: camera on the side of the parent ("parent") or ahead of the body ("lead")
  SV = eph.states(jdTdb());
  const k = st.focus, par = BODIES[k].parent;
  const dir = qs.get("from") === "parent" ? v3.norm(v3.sub(SV[par].p, SV[k].p)) : v3.norm(v3.sub(SV[k].v, SV[par].v));
  const e = m3.mulv(R_ECL, dir);
  st.yaw = Math.atan2(e[1], e[0]); st.pitch = Math.asin(e[2]);
}
if (qs.has("phase")) {    // debug views: camera at this phase angle (deg) from the Sun direction, in the ecliptic
  SV = eph.states(jdTdb());
  const k = st.focus, sd = v3.norm(v3.sub(SV.sun.p, SV[k].p));
  const ph = +qs.get("phase") * DEG, perp = v3.norm(v3.cross(ECL_N, sd));
  const e = m3.mulv(R_ECL, v3.add(v3.mul(sd, Math.cos(ph)), v3.mul(perp, Math.sin(ph))));
  st.yaw = Math.atan2(e[1], e[0]); st.pitch = Math.asin(e[2]);
}
if (qs.has("ui") && qs.get("ui") === "0") for (const id of ["#side", "#timebar", "#stats", "#labels", "#info", "#toast"]) $(id).style.display = "none";
select(qs.get("select") || null);
if (qs.has("star")) {
  const q = qs.get("star").toLowerCase(), e = Object.entries(starNames).find(([, n]) => n.toLowerCase() === q);
  const i = e ? +e[0] : +q;
  if (i >= 0 && i < NSTAR) { selectStar(i); if (st.ground) { SV = eph.states(jdTdb()); syncT(); updateCamera(0); lookAtDir(starApparent(starDir(i)), null, true); } }
}
syncT();
if (!qs.has("ui")) setTimeout(() => toast("Click a planet or moon to fly there, a star to identify it. Press H for help."), 900);
$("#loading").style.opacity = 0;
setTimeout(() => $("#loading").remove(), 700);
window.__solar = {
  st, opt, eph, BODIES, cam, site, GUIDE, TL, hmiFrame, get SV() { return SV; }, flyTo, select, selectStar, pickStar, land, setGround, frames: () => frameN,
  texReady: () => Object.values(TEX).concat(Object.values(EARTHX), [HMI], Object.values(RELIEF), Object.values(HOR), Object.values(TEXHI)).every((t) => t.ready),
  notReady: () => Object.entries({ ...TEX, ...EARTHX, hmi: HMI }).filter(([, t]) => !t.ready).map(([k]) => k),
};
requestAnimationFrame((t) => { lastT = t; frame(t); });
if (qs.has("fly")) setTimeout(() => flyTo(qs.get("fly")), 300);      // debug / demo
