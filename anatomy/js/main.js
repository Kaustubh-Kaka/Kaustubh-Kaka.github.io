// Anatomy viewer — raw WebGL2, Z-Anatomy data prepared by tools/build_zanat.py
'use strict';
const $ = (s) => document.querySelector(s);
const T0 = performance.now();
const timings = { chunks: {} };

// ------------------------------------------------------------------ math
const V3 = {
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  len: (a) => Math.hypot(a[0], a[1], a[2]),
};
function mat4Mul(a, b, o = new Float32Array(16)) {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
function perspective(fovy, aspect, n, f) {
  const t = 1 / Math.tan(fovy / 2), o = new Float32Array(16);
  o[0] = t / aspect; o[5] = t; o[10] = (f + n) / (n - f); o[11] = -1; o[14] = 2 * f * n / (n - f);
  return o;
}
function lookAt(eye, fwd, right, up) {
  const o = new Float32Array(16);
  o[0] = right[0]; o[4] = right[1]; o[8] = right[2];
  o[1] = up[0]; o[5] = up[1]; o[9] = up[2];
  o[2] = -fwd[0]; o[6] = -fwd[1]; o[10] = -fwd[2];
  o[12] = -V3.dot(right, eye); o[13] = -V3.dot(up, eye); o[14] = V3.dot(fwd, eye); o[15] = 1;
  return o;
}

// ------------------------------------------------------------------ GL setup
// Datasets: exactly one is loaded per page (?ds=<id>, remembered); switching reloads the page, so sources never mix.
const DATASETS = [{ id: 'zanat', dir: 'data-zanat/', label: 'Z-Anatomy' },
  { id: 'zanskin', dir: 'data-zanskin/', label: 'Z-Anatomy skin & hair' }];
const DS = (() => {
  const want = new URLSearchParams(location.search).get('ds') || localStorage.getItem('anatomy-ds') || 'zanat';
  return DATASETS.find((d) => d.id === want) || DATASETS[0];
})();
const canvas = $('#gl');
const TOUCH = matchMedia('(pointer: coarse)').matches;   // primary input is a finger: touch wording, no hover UI
// phones (touch, short side <= 600 CSS px): render at most 1.5 device px per CSS px instead of 2 (~44 % fewer pixels;
// slightly softer edges, still antialiased)
const PHONE = TOUCH && Math.min(screen.width, screen.height) <= 600;
const DPR_MAX = PHONE ? 1.5 : 2;
if (TOUCH) $('#noSel').innerHTML = 'Tap a structure to select it.<br>Double-tap to focus.';
const gl = canvas.getContext('webgl2', {
  antialias: false, depth: true, stencil: false, alpha: false, powerPreference: 'high-performance',
  preserveDrawingBuffer: false,
});
function fatal(msg) {
  $('#err').style.display = 'flex'; $('#errmsg').textContent = msg; $('#load').style.display = 'none';
  console.error(msg);
  throw new Error(msg);
}
if (!gl) fatal('WebGL2 is not available in this browser.');
const timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
const MSAA_MAX = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
let MSAA = MSAA_MAX;
let renderScale = 1;            // <1: render into a sub-rect of the targets, composite upsamples (dynamic resolution)

function compile(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fatal('Shader error: ' + gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) fatal('Link error: ' + gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return { p, u };
}

const SCENE_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 a_pos;
layout(location=1) in uint a_id;
layout(location=2) in vec2 a_oct;
uniform mat4 u_vp;
uniform vec3 u_bmin, u_scale;
uniform highp usampler2D u_state, u_mat;
uniform highp sampler2D u_off;    // per part: explode offset (mm) + depth-priority level (w)
uniform vec3 u_eye;
uniform int u_pass;               // 0 solid, 1 ghost, 2 pick
uniform highp sampler2D u_bp;     // body paint: power distance f (mm^2) per vertex, < 0 painted (BP_W wide)
uniform int u_bpOn, u_vbase;      // u_vbase: first global vertex of the block being drawn
uniform vec3 u_bpC;               // origin for |x|^2 (body centre: keeps the float magnitudes small)
out vec3 v_pos; out vec3 v_n; out float v_bp; out float v_q;
flat out uvec2 v_im;              // x: part id | state flags << 16, y: material RGBA8 packed (fewer varyings: tiler bandwidth)
void main() {
  ivec2 tc = ivec2(int(a_id & 63u), int(a_id >> 6));
  uint st = texelFetch(u_state, tc, 0).r;
  uint mode = st & 3u;
  bool on = (u_pass == 1) ? (mode == 2u) : (mode == 1u);
  if (u_pass == 2 && (st & 16u) != 0u) on = false;   // not pickable (hair while body painting)
  if (!on) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }   // outside clip volume -> culled
  vec4 o = texelFetch(u_off, tc, 0);
  vec3 p = u_bmin + a_pos * u_scale + o.xyz;
  // z-fighting: parts with near-coincident surfaces get build-time levels (smaller part higher); each level moves the
  // part towards the eye by 2.5e-5 x its distance, a few depth-buffer steps at any zoom. Along the eye ray: no shift
  // on screen.
  p += (u_eye - p) * (o.w * 2.5e-5);
  vec2 e = a_oct * (1.0 / 32767.0);
  vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) n.xy = (1.0 - abs(n.yx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
  uvec4 mt = texelFetch(u_mat, tc, 0);
  v_n = n; v_pos = p;
  int vi = u_vbase + gl_VertexID;
  v_bp = (u_bpOn == 1 && u_pass == 0) ? texelFetch(u_bp, ivec2(vi & 2047, vi >> 11), 0).r : 1e9;
  v_q = dot(p - u_bpC, p - u_bpC);
  v_im = uvec2(a_id | (st << 16), mt.r | (mt.g << 8) | (mt.b << 16) | (mt.a << 24));
  gl_Position = u_vp * vec4(p, 1.0);
}`;

const SCENE_FS = `#version 300 es
precision highp float; precision highp int;
in vec3 v_pos; in vec3 v_n; in float v_bp; in float v_q;
flat in uvec2 v_im;
uniform int u_pass;
uniform vec4 u_bpCol;   // body paint colour (sRGB) + opacity
uniform vec3 u_bpC;
uniform vec3 u_eye, u_key, u_fill;
uniform float u_far, u_exposure;
uniform vec3 u_selColor;
#ifdef CLIP
uniform vec4 u_clip;   // cross-section: removed where dot(xyz, p) + w > 0
#endif
layout(location=0) out vec4 o_col;
layout(location=1) out vec4 o_nrm;   // pick pass only (second target)
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  uint v_id = v_im.x & 65535u, v_flags = v_im.x >> 16;
  vec4 v_mat = vec4(uvec4(v_im.y, v_im.y >> 8, v_im.y >> 16, v_im.y >> 24) & 255u) * (1.0 / 255.0);
  vec3 P = v_pos, Nv = v_n;
  bool cap = false;
#ifdef CLIP
  // Cut face: with back faces drawn, a closed part's inside shows exactly where the plane opened it, and the nearest
  // inner surface behind the plane belongs to the part that contains the cut point (so it wins the depth test with
  // its own depth). It is shaded as the plane point on the same eye ray (position + normal: flat). Open parts: hollow.
  if (dot(u_clip.xyz, P) + u_clip.w > 0.0) discard;
  if (!gl_FrontFacing && u_pass != 1) {
    if ((v_flags & 32u) != 0u) discard;
    vec3 d = P - u_eye;
    float t = -(dot(u_clip.xyz, u_eye) + u_clip.w) / dot(u_clip.xyz, d);
    if (!(t > 0.0 && t < 1.0)) discard;   // the plane is not between the eye and this inner surface
    P = u_eye + d * t; Nv = u_clip.xyz; cap = true;
  }
#endif
  if (u_pass == 2) {   // id + distance for picking
    uint id = v_id + 1u;
    uint q = uint(clamp(length(P - u_eye) / u_far, 0.0, 1.0) * 16777215.0);   // 24-bit distance
    o_col = vec4(float(id & 255u), float(id >> 8), float((q >> 8) & 255u), float(q >> 16)) * (1.0 / 255.0);
    vec3 pn = normalize(Nv);
    if (dot(pn, u_eye - P) < 0.0) pn = -pn;
    o_nrm = vec4(round((pn * 0.5 + 0.5) * 255.0), float(q & 255u)) * (1.0 / 255.0);
    return;
  }
  vec3 V = normalize(u_eye - P);
  vec3 N = normalize(Nv);
  if (dot(N, V) < 0.0) N = -N;                 // two-sided
  float nv = clamp(dot(N, V), 0.0, 1.0);
  vec3 albedo = pow(v_mat.rgb, vec3(2.2)) * (cap ? 0.8 : 1.0);   // cut faces a little darker than the surface
  // body paint: f(x) = interpolated f + (|x|^2 - interpolated |v|^2) is exact on the triangle for a sphere brush
  // (f = |x - c|^2 - r^2: its only non-linear part is |x|^2); painted where f < 0, ~1 px antialiased edge
  vec3 bd = P - u_bpC;
  float bf = v_bp + (dot(bd, bd) - v_q), bpw = fwidth(bf);   // derivatives outside the branch (uniform control flow)
  if (v_bp < 1e8) {
    float a = clamp(0.5 - bf / max(bpw, 1e-6), 0.0, 1.0) * u_bpCol.a;
    albedo = mix(albedo, pow(u_bpCol.rgb, vec3(2.2)), a);
  }
  bool sel = (v_flags & 4u) != 0u, hov = (v_flags & 8u) != 0u;
  if (u_pass == 1) {   // x-ray ghost: fresnel-weighted, premultiplied alpha
    float f = 1.0 - nv;
    float a = (sel ? 0.25 : 0.03) + 0.22 * f * f * f;
    vec3 c = mix(albedo, vec3(0.85, 0.9, 1.0), 0.35) * (0.6 + 0.8 * f);
    if (hov) { c += u_selColor * 0.6; a += 0.12; }
    o_col = vec4(pow(c, vec3(1.0 / 2.2)) * a, a);
    return;
  }
  float gloss = v_mat.a;
  // soft wrap diffuse (tissue), hemisphere ambient, camera-relative key + fill
  float k = dot(N, u_key), fl = dot(N, u_fill);
  float dk = max((k + 0.1) / 1.1, 0.0);
  float df = max(fl, 0.0);
  vec3 hemi = mix(vec3(0.075, 0.07, 0.068), vec3(0.25, 0.27, 0.31), N.z * 0.5 + 0.5);
  vec3 H = normalize(u_key + V);
  float shin = mix(10.0, 90.0, gloss);
  float F = 0.04 + 0.96 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  float spec = pow(max(dot(N, H), 0.0), shin) * (shin + 8.0) / 25.13 * F * mix(0.25, 0.9, gloss) * max(k, 0.0);
  vec3 col = albedo * (hemi + dk * vec3(1.0, 0.96, 0.9) * 1.65 + df * vec3(0.45, 0.52, 0.65) * 0.36)
           + spec * vec3(1.0, 0.97, 0.93);
  if (!cap) col += pow(1.0 - nv, 3.0) * 0.10 * vec3(0.55, 0.65, 0.85);   // cool rim for silhouettes
  if (sel) col += u_selColor * 0.18 * pow(1.0 - nv, 3.0);
  if (hov) col += vec3(0.04) + u_selColor * 0.30 * pow(1.0 - nv, 2.0);
  col = aces(col * u_exposure);
  // alpha = selection mask (for the outline): 0 selected, 1 not; cut faces 1/255 and 254/255 (no AO: their depth is
  // the inner surface's)
  o_col = vec4(pow(col, vec3(1.0 / 2.2)), cap ? (sel ? 1.0 : 254.0) / 255.0 : sel ? 0.0 : 1.0);
}`;

const FS_TRI_VS = `#version 300 es
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

const AO_FS = `#version 300 es
precision highp float;
uniform highp sampler2D u_depth;
uniform vec2 u_texel, u_tanHalf;
uniform float u_near, u_far, u_radius, u_projScale, u_intensity, u_rs;   // u_rs = render scale (sub-rect)
out vec4 o;
float linZ(float d) { float z = d * 2.0 - 1.0; return 2.0 * u_near * u_far / (u_far + u_near - z * (u_far - u_near)); }
vec3 vpos(vec2 uv) {
  uv = min(uv, vec2(u_rs) - u_texel * 0.5);
  float z = linZ(texture(u_depth, uv).r);
  return vec3((uv / u_rs * 2.0 - 1.0) * u_tanHalf * z, -z);
}
void main() {
  vec2 uv = (floor(gl_FragCoord.xy) * 2.0 + 0.5) * u_texel;   // half-res AO: one sample per 2x2 block (lower-left px)
  float d = texture(u_depth, uv).r;
  if (d >= 1.0) { o = vec4(1.0); return; }
  vec3 P = vpos(uv);
  vec3 pr = vpos(uv + vec2(u_texel.x, 0.0)), pl = vpos(uv - vec2(u_texel.x, 0.0));
  vec3 pu = vpos(uv + vec2(0.0, u_texel.y)), pd = vpos(uv - vec2(0.0, u_texel.y));
  vec3 dx = abs(pr.z - P.z) < abs(P.z - pl.z) ? pr - P : P - pl;
  vec3 dy = abs(pu.z - P.z) < abs(P.z - pd.z) ? pu - P : P - pd;
  vec3 N = normalize(cross(dx, dy));
  float r = u_radius, r2 = r * r;
  float ssR = min(u_projScale * r / -P.z, 120.0);
  float ang0 = 6.2831853 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float sum = 0.0;
  const int NS = 16;
  for (int i = 0; i < NS; i++) {
    float a = (float(i) + 0.5) / float(NS);
    float ang = ang0 + float(i) * 2.3999632;
    vec2 off = vec2(cos(ang), sin(ang)) * max(a * ssR, 1.0) * u_texel;
    vec3 v = vpos(uv + off) - P;
    float vv = dot(v, v), vn = dot(v, N);
    float f = max(r2 - vv, 0.0);
    sum += f * f * f * max((vn - 0.015 * r) / (vv + 0.01 * r2), 0.0);
  }
  float A = max(0.0, 1.0 - sum * u_intensity * 5.0 / (r2 * r2 * r2 * float(NS)));
  o = vec4(A, 0.0, 0.0, 1.0);
}`;

const BLUR_FS = `#version 300 es
precision highp float;
uniform highp sampler2D u_ao, u_depth;
uniform vec2 u_texel, u_dir, u_aoTexel;   // u_texel: full-res depth texel; u_aoTexel: AO texture texel
uniform float u_near, u_far, u_rs;
out vec4 o;
float linZ(float d) { float z = d * 2.0 - 1.0; return 2.0 * u_near * u_far / (u_far + u_near - z * (u_far - u_near)); }
vec2 duv(vec2 p) { return (floor(p) * 2.0 + 0.5) * u_texel; }   // AO px -> uv of its full-res depth pixel
void main() {
  vec2 p0 = gl_FragCoord.xy, pmax = vec2(u_rs) / u_texel * 0.5 - 0.5;
  float z0 = linZ(texture(u_depth, duv(p0)).r);
  float s = 0.0, w = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 p = min(p0 + u_dir * float(i) * 1.5, pmax);
    float z = linZ(texture(u_depth, duv(p)).r);
    float wi = exp(-float(i * i) / 18.0) * max(0.0, 1.0 - abs(z - z0) / (0.015 * z0));
    s += texture(u_ao, p * u_aoTexel).r * wi; w += wi;
  }
  o = vec4(w > 0.0 ? s / w : 1.0, 0.0, 0.0, 1.0);
}`;

const COMP_FS = `#version 300 es
precision highp float;
uniform highp sampler2D u_color, u_ao, u_depth;
uniform vec2 u_texel;          // 1 / canvas size
uniform float u_aoOn, u_outline, u_rs, u_near, u_far;
uniform vec3 u_selColor, u_bg;
uniform ivec2 u_aoMax;   // last valid AO texel (half-res AO)
out vec4 o;
float linZ(float d) { float z = d * 2.0 - 1.0; return 2.0 * u_near * u_far / (u_far + u_near - z * (u_far - u_near)); }
float aoAt(vec2 uv, float d0) {   // half-res AO upsample: bilinear weights x depth similarity
  float z0 = linZ(d0);
  vec2 pa = uv * vec2(textureSize(u_depth, 0)) * 0.5 - 0.25;   // AO texel k holds full-res pixel 2k
  vec2 b = floor(pa), f = pa - b;
  float s = 0.0, w = 0.0, best = 1e9, bestA = 1.0;
  for (int j = 0; j < 4; j++) {
    ivec2 o2 = ivec2(j & 1, j >> 1), t = clamp(ivec2(b) + o2, ivec2(0), u_aoMax);
    float a = texelFetch(u_ao, t, 0).r, dz = abs(linZ(texelFetch(u_depth, t * 2, 0).r) - z0);
    float wi = (o2.x == 1 ? f.x : 1.0 - f.x) * (o2.y == 1 ? f.y : 1.0 - f.y) * max(0.0, 1.0 - dz / (0.015 * z0));
    s += a * wi; w += wi;
    if (dz < best) { best = dz; bestA = a; }
  }
  return w > 1e-4 ? s / w : bestA;
}
float outline(vec2 uv) {   // selection mask lives in colour alpha (0 = selected); antialiased by the MSAA resolve
  if (u_outline <= 0.0) return 0.0;
  float c = 1.0 - texture(u_color, uv).a, mx = c, mn = c;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982;
    float v = 1.0 - texture(u_color, uv + vec2(cos(a), sin(a)) * u_outline * u_texel * u_rs).a;
    mx = max(mx, v); mn = min(mn, v);
  }
  return clamp((mx - mn) * 1.5, 0.0, 1.0) * mx;
}
void main() {
  vec2 uv = gl_FragCoord.xy * u_texel * u_rs;   // sample the rendered sub-rect
  float d = texture(u_depth, uv).r;
  gl_FragDepth = d;
  float ol = outline(uv);
  if (d >= 1.0) {
    o = vec4(mix(u_bg, u_selColor, ol), 1.0);   // flat, matches page --bg
    return;
  }
  vec4 cc = texture(u_color, uv);
  vec3 c = cc.rgb;
  float ma = cc.a * 255.0;
  if (u_aoOn > 0.5 && abs(ma - 254.0) > 0.5 && abs(ma - 1.0) > 0.5) {
    float ao = aoAt(uv, d);
    c = pow(pow(c, vec3(2.2)) * mix(1.0, ao, 0.9), vec3(1.0 / 2.2));
  }
  o = vec4(mix(c, u_selColor, ol), 1.0);
}`;

const sceneN = compile(SCENE_VS, SCENE_FS);
const sceneC = compile(SCENE_VS, SCENE_FS.replace('#version 300 es', '#version 300 es\n#define CLIP'));   // cross-section on
let scene = sceneN;
const aoProg = compile(FS_TRI_VS, AO_FS);
const blurProg = compile(FS_TRI_VS, BLUR_FS);
const compProg = compile(FS_TRI_VS, COMP_FS);
const emptyVao = gl.createVertexArray();

// ------------------------------------------------------------------ render targets
const RT = { w: 0, h: 0 };
function tex(fmt, ifmt, type, w, h, filter = gl.NEAREST) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
function fbo(color, depth, depthIsRb = false) {
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  if (color) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
  if (depth) {
    if (depthIsRb) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    else gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  }
  const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (st !== gl.FRAMEBUFFER_COMPLETE) fatal('Framebuffer incomplete: 0x' + st.toString(16));
  return f;
}
function freeRT() {
  for (const k of ['msColor', 'msDepth']) if (RT[k]) gl.deleteRenderbuffer(RT[k]);
  for (const k of ['colorTex', 'depthTex', 'aoTex', 'aoTex2']) if (RT[k]) gl.deleteTexture(RT[k]);
  for (const k of ['msFbo', 'resFbo', 'aoFbo', 'aoFbo2']) if (RT[k]) gl.deleteFramebuffer(RT[k]);
}
function resizeRT(w, h) {
  freeRT();
  RT.w = w; RT.h = h; RT.samples = MSAA;
  RT.msColor = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, RT.msColor);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MSAA, gl.RGBA8, w, h);
  RT.msDepth = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, RT.msDepth);
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MSAA, gl.DEPTH24_STENCIL8, w, h);   // stencil: translucent strokes
  RT.msFbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, RT.msFbo);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, RT.msColor);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, RT.msDepth);
  RT.colorTex = tex(gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, w, h, gl.LINEAR);
  RT.depthTex = tex(gl.DEPTH_STENCIL, gl.DEPTH24_STENCIL8, gl.UNSIGNED_INT_24_8, w, h);   // same format as MSAA (blit)
  RT.resFbo = fbo(RT.colorTex, null);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, RT.depthTex, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fatal('Resolve framebuffer incomplete');
  RT.aw = Math.ceil(w / 2); RT.ah = Math.ceil(h / 2);   // AO at half resolution
  RT.aoTex = tex(gl.RED, gl.R8, gl.UNSIGNED_BYTE, RT.aw, RT.ah, gl.LINEAR);
  RT.aoTex2 = tex(gl.RED, gl.R8, gl.UNSIGNED_BYTE, RT.aw, RT.ah, gl.LINEAR);
  RT.aoFbo = fbo(RT.aoTex, null);
  RT.aoFbo2 = fbo(RT.aoTex2, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

// pick target (1x1) + async readback
const pickTex = tex(gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, 1, 1);
const pickDepth = gl.createRenderbuffer();
gl.bindRenderbuffer(gl.RENDERBUFFER, pickDepth);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, 1, 1);
const pickFbo = fbo(pickTex, pickDepth, true);
const pickNrm = tex(gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, 1, 1);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, pickNrm, 0);
gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
const pickPbo = gl.createBuffer();
gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pickPbo);
gl.bufferData(gl.PIXEL_PACK_BUFFER, 8, gl.STREAM_READ);
gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);

// per-part material + state textures (64x64 -> up to 4096 parts)
function makeUTex(ifmt) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, 64, 64);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return t;
}
const matTex = makeUTex(gl.RGBA8UI);
const stateTex = makeUTex(gl.R8UI);
const stateBytes = new Uint8Array(4096);
// Explode: parts move away from the centre of a set, each along the line from that centre to its own box centre
// (offset = that vector x 1.5 x amount). The set is the selection (2+ parts) when the slider moves, else the whole body;
// it stays while selecting / deselecting (moving the slider again re-targets). Offsets: RGBA32F texel per part.
const offTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, offTex);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 64, 64);
for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
const explode = { k: 0, c: [0, 0, 0], off: new Float32Array(4096 * 4) };   // c: centre the parts spread from

// ------------------------------------------------------------------ app state
let META, meshes, cats, NM;
const chunksGL = [];          // {vao, count}
let loadedTris = 0;
const catMode = [];           // per category: 0 hidden, 1 solid, 2 ghost
let hiddenMesh;               // Uint8Array
let selMask;                  // Uint8Array
let sel = null;               // {kind, name, ids, tree, node, mesh}
let hoverId = -1, hoverIds = null, preview = null;   // preview: Contains-list hover (shown solid, rest ghosted)
let spaceDown = false;
let xray = false, aoOn = true;
let anyGhost = false;

const cam = {
  fov: 35 * Math.PI / 180,
  target: [0, 0, 0], yaw: 0, pitch: 0.08, dist: 2500,
  g: { target: [0, 0, 0], yaw: 0, pitch: 0.08, dist: 2500 }, rate: 18,
  eye: [0, 0, 0], fwd: [0, 1, 0], right: [1, 0, 0], up: [0, 0, 1], near: 1, far: 5000,
  vp: new Float32Array(16), proj: null, view: null,
};
function camUpdate() {
  const cp = Math.cos(cam.pitch);
  const dir = [cp * Math.sin(cam.yaw), -cp * Math.cos(cam.yaw), Math.sin(cam.pitch)];  // target -> eye
  cam.eye = V3.add(cam.target, V3.scale(dir, cam.dist));
  cam.fwd = V3.scale(dir, -1);
  cam.right = V3.norm(V3.cross(cam.fwd, [0, 0, 1]));
  cam.up = V3.cross(cam.right, cam.fwd);
  cam.near = Math.min(Math.max(cam.dist * 0.02, 0.5), 50);
  cam.far = cam.dist + 4000;
  cam.view = lookAt(cam.eye, cam.fwd, cam.right, cam.up);
  cam.proj = perspective(cam.fov, canvas.width / canvas.height, cam.near, cam.far);
  mat4Mul(cam.proj, cam.view, cam.vp);
}
function camStep(dt) {   // exponential approach to goal; returns true while moving
  const g = cam.g, k = 1 - Math.exp(-dt * cam.rate);
  let dy = g.yaw - cam.yaw;
  cam.yaw += dy * k; cam.pitch += (g.pitch - cam.pitch) * k;
  cam.dist *= Math.pow(g.dist / cam.dist, k);
  for (let i = 0; i < 3; i++) cam.target[i] += (g.target[i] - cam.target[i]) * k;
  const moving = Math.abs(g.yaw - cam.yaw) > 1e-4 || Math.abs(g.pitch - cam.pitch) > 1e-4 ||
    Math.abs(g.dist / cam.dist - 1) > 1e-4 || V3.len(V3.sub(g.target, cam.target)) > cam.dist * 1e-5;
  if (!moving) { cam.yaw = g.yaw; cam.pitch = g.pitch; cam.dist = g.dist; cam.target = g.target.slice(); }
  return moving;
}

// ------------------------------------------------------------------ rendering
let dirty = true, rafPending = false, lastT = 0;
const frameTimes = [];
let gpuMs = 0, pendingQuery = null;
function requestRender() {
  dirty = true;
  if (!rafPending) { rafPending = true; requestAnimationFrame(frame); }
}
function frame(t) {
  rafPending = false;
  if (!lastT) frameTimes.length = 0;
  const dt = lastT ? Math.min((t - lastT) / 1000, 0.1) : 0.016;
  lastT = t;
  const moving = camStep(dt);
  if (moving && (hoverId >= 0 || tip.style.display !== 'none')) { tip.style.display = 'none'; setHoverMesh(-1); }
  if (moving && bp.on && !(drag && drag.painting)) $('#bpRing').style.display = 'none';   // stale size / place until the camera rests
  const stopped = cam.moving && !moving;
  cam.moving = moving;
  resize();
  render();
  frameTimes.push(t);
  if (frameTimes.length > 60) frameTimes.shift();
  pollQuery();
  if (stopped && ((hoverReq && !paint.on) || (bp.on && bp.ringAt))) takeSnap();   // camera came to rest under the cursor: refresh hover / brush ring
  if (moving || animating) {
    // adaptive resolution while moving: only when frames miss the budget; idle frame is always full quality
    // Degrade geometry detail first (LOD error 0.5 -> 2 px: barely visible in motion), then resolution (to 0.5).
    // rAF intervals floor at the display refresh (16.7 ms at 60 Hz), so "fast enough" is < 19 ms; a cooldown of
    // 6 frames lets the 5-frame window reflect each step before the next one.
    if (dynRes && frameTimes.length >= 6 && ++adaptCool >= 6) {
      const n = frameTimes.length, avg = (frameTimes[n - 1] - frameTimes[n - 6]) / 5;
      adaptCool = 0;
      if (avg > 24) {
        if (lodBias < 4) lodBias = Math.min(4, lodBias * 1.5);
        else if (renderScale > 0.5) renderScale = Math.max(0.5, renderScale - 0.1);
      } else if (avg < 19) {
        if (renderScale < 1) renderScale = Math.min(1, renderScale + 0.05);
        else if (lodBias > 1) lodBias = Math.max(1, lodBias / 1.25);
      }
    }
    rafPending = true; requestAnimationFrame(frame);
  } else if (renderScale < 1 || lodBias > 1) { renderScale = 1; lodBias = 1; rafPending = true; requestAnimationFrame(frame); }
  else { lastT = 0; dirty = false; }
  updateStats();
}
let animating = false, dynRes = true, adaptCool = 0, themeBg = [0.11, 0.122, 0.137];

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, DPR_MAX);
  let w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  const maxPx = 2560 * 1600;                       // cap MSAA memory on huge displays
  if (w * h > maxPx) { const s = Math.sqrt(maxPx / (w * h)); w = Math.round(w * s); h = Math.round(h * s); }
  if (canvas.width !== w || canvas.height !== h || RT.w !== w || RT.h !== h || RT.samples !== MSAA) {
    canvas.width = w; canvas.height = h;
    resizeRT(w, h);
  }
}

function setSceneUniforms(pass) {
  scene = clip.on ? sceneC : sceneN;
  const u = scene.u;
  gl.useProgram(scene.p);
  if (clip.on) gl.uniform4fv(u.u_clip, clip.eq);
  gl.uniform1i(u.u_pass, pass);
  gl.uniform3fv(u.u_eye, cam.eye);
  gl.uniform1f(u.u_far, cam.far);
  const key = V3.norm(V3.add(V3.add(V3.scale(cam.right, -0.6), V3.scale(cam.up, 0.7)), V3.scale(cam.fwd, -0.5)));
  const fill = V3.norm(V3.add(V3.add(V3.scale(cam.right, 0.7), V3.scale(cam.up, -0.15)), V3.scale(cam.fwd, -0.45)));
  gl.uniform3fv(u.u_key, key);
  gl.uniform3fv(u.u_fill, fill);
  gl.uniform1f(u.u_exposure, 1.05);
  gl.uniform3f(u.u_selColor, 0.25, 0.72, 1.0);
  gl.uniform1i(u.u_state, 0);
  gl.uniform1i(u.u_mat, 1);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, stateTex);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, matTex);
  gl.uniform1i(u.u_off, 3);
  gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, offTex);
  gl.uniform1i(u.u_bpOn, bp.ok ? 1 : 0);
  gl.uniform1i(u.u_bp, 2);   // always a float texture on this unit (a sampler on an integer texture fails the draw)
  if (!bp.tex) { bp.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, bp.tex); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, 1, 1); }
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, bp.tex);
  if (bp.ok) {
    const c = hexRgb(bp.color);
    gl.uniform4f(u.u_bpCol, c[0] / 255, c[1] / 255, c[2] / 255, bp.alpha);
    gl.uniform3fv(u.u_bpC, bp.c0);
  }
}
// frustum planes (Gribb-Hartmann) from a view-projection matrix
function frustumPlanes(m) {
  const P = [];
  for (const [r, s] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {
    const a = m[3] + s * m[r], b = m[7] + s * m[4 + r], c = m[11] + s * m[8 + r], d = m[15] + s * m[12 + r];
    P.push([a, b, c, d]);
  }
  return P;
}
// Geometry is split into spatially compact blocks (one GPU buffer pair each). A block is drawn whole — fixed full
// ranges keep the browser's index validation cached (dynamic sub-ranges stall Firefox badly) — and skipped entirely
// when it has nothing for this pass or lies outside the frustum. Parts not in the pass are culled in the VS.
let lastDrawStats = { calls: 0, tris: 0 };
function boxOut(P, b) {
  for (let k = 0; k < 6; k++) {
    const p = P[k];
    if (p[0] * (p[0] > 0 ? b[3] : b[0]) + p[1] * (p[1] > 0 ? b[4] : b[1]) + p[2] * (p[2] > 0 ? b[5] : b[2]) + p[3] < 0) return true;
  }
  return false;
}
// Dynamic detail: each block holds one index buffer per LOD level (error-bounded simplification, META.lodErr mm).
// A block uses the coarsest level whose geometric error, projected from the block's nearest point, stays below
// LOD_PX pixels — visually lossless, and every draw is still a whole buffer.
let LOD_PX = 0.5, lodOn = true, lodBias = 1;   // lodBias > 1 only while moving under GPU pressure
const GHOST_LOD = 2;   // x-ray ghosts: translucent fresnel shells, 1 px error budget instead of 0.5 px
function blockLevel(c, bias = 1) {
  if (!lodOn || bp.ok) return 0;   // body paint: LOD0 only (the paint distance is interpolated over LOD0 triangles)
  const b = c.bx, e = cam.eye;
  const dx = Math.max(b[0] - e[0], 0, e[0] - b[3]), dy = Math.max(b[1] - e[1], 0, e[1] - b[4]), dz = Math.max(b[2] - e[2], 0, e[2] - b[5]);
  const lim = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), cam.near) * LOD_PX * lodBias * bias * 2 * Math.tan(cam.fov / 2) / (canvas.height * renderScale);
  const E = META.lodErr;
  let L = 0;
  while (L + 1 < E.length && E[L + 1] <= lim) L++;
  return L;
}
function drawChunks(pass, vp) {
  const P = frustumPlanes(vp);
  const need = pass === 1 ? 'nGhost' : 'nSolid';
  let calls = 0, tris = 0;
  for (const c of chunksGL) {
    if (!c[need] || boxOut(P, c.bx) || clipOut(c.bx)) continue;
    const L = blockLevel(c, pass === 1 ? GHOST_LOD : 1);
    if (bp.ok) gl.uniform1i(scene.u.u_vbase, c.vbase);
    gl.bindVertexArray(c.vaos[L]);
    gl.drawElements(gl.TRIANGLES, c.counts[L], c.itype, 0);
    calls++; tris += c.counts[L] / 3;
  }
  gl.bindVertexArray(null);
  if (pass !== 2) lastDrawStats = pass === 0 ? { calls, tris } : { calls: lastDrawStats.calls + calls, tris: lastDrawStats.tris + tris };
}
function blockCounts() {
  for (const c of chunksGL) {
    let s = 0, g = 0;
    for (let i = c.m0; i < c.m1; i++) { const m = stateBytes[i] & 3; if (m === 1) s++; else if (m === 2) g++; }
    c.nSolid = s; c.nGhost = g;
  }
}
// Screen rect (render-target px) covering everything drawn this frame: union of the projected boxes of the visible and
// ghosted parts (+ paint strokes) and a margin for the selection outline. The full-screen passes (resolve, AO, blur,
// composite) are scissored to it; outside it the canvas is cleared to the background. Exact: nothing is drawn there.
let rectOn = true;
const _rect = { key: '', r: null };
function sceneRect(W, H) {
  const key = cam.vp.join(',') + '|' + stateVer + '|' + W + 'x' + H + '|' + paint.boxVer;
  if (_rect.key === key) return _rect.r;
  const full = [0, 0, W, H], m = cam.vp, P = frustumPlanes(m);
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  const add = (b) => {
    if (boxOut(P, b)) return true;
    for (let k = 0; k < 8; k++) {
      const x = k & 1 ? b[3] : b[0], y = k & 2 ? b[4] : b[1], z = k & 4 ? b[5] : b[2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= 1e-6) return false;   // crosses the camera plane: no bound
      const X = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w, Y = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
      x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y);
    }
    return true;
  };
  let ok = rectOn && !explode.k;   // exploded: strokes move with their parts (paint.box is at rest)
  for (let i = 0; ok && i < NM; i++) if (stateBytes[i] & 3 && !clipOut(meshes[i].b)) ok = add(meshes[i].b);
  if (ok && paint.box) ok = add(paint.box);
  let r = full;
  if (ok) {
    if (x1 < x0) r = [0, 0, 0, 0];
    else {
      const mg = 4 * Math.max(1, canvas.width / canvas.clientWidth) + 2;
      const a = Math.max(0, Math.floor((x0 * 0.5 + 0.5) * W - mg)), b = Math.max(0, Math.floor((y0 * 0.5 + 0.5) * H - mg));
      const c = Math.min(W, Math.ceil((x1 * 0.5 + 0.5) * W + mg)), d = Math.min(H, Math.ceil((y1 * 0.5 + 0.5) * H + mg));
      r = c > a && d > b ? [a, b, c - a, d - b] : [0, 0, 0, 0];
    }
  }
  _rect.key = key; _rect.r = r;
  return r;
}
function fsTri() { gl.bindVertexArray(emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3); }

function render() {
  camUpdate();
  if (bp.ok) bpFlush();
  const CW = canvas.width, CH = canvas.height;
  const W = Math.max(1, Math.round(CW * renderScale)), H = Math.max(1, Math.round(CH * renderScale));
  const rs = W / CW;
  const tw = 1 / RT.w, th = 1 / RT.h;
  let q = null;
  if (timerExt && !pendingQuery) { q = gl.createQuery(); gl.beginQuery(timerExt.TIME_ELAPSED_EXT, q); }

  // 1. opaque scene -> MSAA
  gl.bindFramebuffer(gl.FRAMEBUFFER, RT.msFbo);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 1);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
  gl.disable(gl.BLEND);
  gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, W, H);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.disable(gl.SCISSOR_TEST);
  setSceneUniforms(0);
  gl.uniformMatrix4fv(scene.u.u_vp, false, cam.vp);
  gl.uniform3fv(scene.u.u_bmin, META.bmin);
  gl.uniform3fv(scene.u.u_scale, META.scale);
  if (!clip.on) gl.enable(gl.CULL_FACE);   // cross-section: back faces make the cut faces
  drawChunks(0, cam.vp);
  gl.disable(gl.CULL_FACE);
  drawPaint();
  const [rx, ry, rw, rh] = sceneRect(W, H);

  // 2. resolve (only the scene rect). Resolved depth and colour are cleared first: AO must see background outside the
  // rect, and the outline samples a few px beyond each pixel, so stale colour alpha (0 = selected) from an earlier
  // frame would draw outline fragments along the rect border.
  gl.bindFramebuffer(gl.FRAMEBUFFER, RT.resFbo);
  gl.depthMask(true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, RT.msFbo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, RT.resFbo);
  if (rw > 0) gl.blitFramebuffer(rx, ry, rx + rw, ry + rh, rx, ry, rx + rw, ry + rh, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);

  const tanY = Math.tan(cam.fov / 2), tanX = tanY * W / H;
  // 3. AO + bilateral blur
  const AW = Math.ceil(W / 2), AH = Math.ceil(H / 2);
  if (aoOn && rw > 0) {
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(rx >> 1, ry >> 1, ((rx + rw + 1) >> 1) - (rx >> 1), ((ry + rh + 1) >> 1) - (ry >> 1));
    gl.bindFramebuffer(gl.FRAMEBUFFER, RT.aoFbo);
    gl.viewport(0, 0, AW, AH);
    gl.useProgram(aoProg.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT.depthTex);
    gl.uniform1i(aoProg.u.u_depth, 0);
    gl.uniform2f(aoProg.u.u_texel, tw, th);
    gl.uniform1f(aoProg.u.u_rs, rs);
    gl.uniform2f(aoProg.u.u_tanHalf, tanX, tanY);
    gl.uniform1f(aoProg.u.u_near, cam.near); gl.uniform1f(aoProg.u.u_far, cam.far);
    gl.uniform1f(aoProg.u.u_radius, Math.min(Math.max(cam.dist * 0.03, 1.5), 45));
    gl.uniform1f(aoProg.u.u_projScale, H / (2 * tanY));
    gl.uniform1f(aoProg.u.u_intensity, 1.2);
    fsTri();
    gl.useProgram(blurProg.p);
    gl.uniform1i(blurProg.u.u_ao, 1); gl.uniform1i(blurProg.u.u_depth, 0);
    gl.uniform2f(blurProg.u.u_texel, tw, th);
    gl.uniform1f(blurProg.u.u_rs, rs);
    gl.uniform2f(blurProg.u.u_aoTexel, 1 / RT.aw, 1 / RT.ah);
    gl.uniform1f(blurProg.u.u_near, cam.near); gl.uniform1f(blurProg.u.u_far, cam.far);
    gl.bindFramebuffer(gl.FRAMEBUFFER, RT.aoFbo2);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, RT.aoTex);
    gl.uniform2f(blurProg.u.u_dir, 1, 0);
    fsTri();
    gl.bindFramebuffer(gl.FRAMEBUFFER, RT.aoFbo);
    gl.bindTexture(gl.TEXTURE_2D, RT.aoTex2);
    gl.uniform2f(blurProg.u.u_dir, 0, 1);
    fsTri();
    gl.disable(gl.SCISSOR_TEST);
  }

  // 4. composite to canvas (writes depth for the ghost pass); outside the scene rect: plain background
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, CW, CH);
  gl.clearColor(themeBg[0], themeBg[1], themeBg[2], 1); gl.depthMask(true);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(Math.floor(rx / rs), Math.floor(ry / rs), Math.ceil(rw / rs) + 1, Math.ceil(rh / rs) + 1);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); gl.depthMask(true);
  gl.useProgram(compProg.p);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, RT.colorTex);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, RT.aoTex);
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, RT.depthTex);
  gl.uniform1i(compProg.u.u_color, 0); gl.uniform1i(compProg.u.u_ao, 1); gl.uniform1i(compProg.u.u_depth, 2);
  gl.uniform2f(compProg.u.u_texel, 1 / CW, 1 / CH);
  gl.uniform1f(compProg.u.u_rs, rs);
  gl.uniform1f(compProg.u.u_aoOn, aoOn ? 1 : 0);
  gl.uniform2i(compProg.u.u_aoMax, AW - 1, AH - 1);
  gl.uniform1f(compProg.u.u_near, cam.near); gl.uniform1f(compProg.u.u_far, cam.far);
  gl.uniform1f(compProg.u.u_outline, sel ? 1.6 * Math.max(1, CW / canvas.clientWidth) : 0);
  gl.uniform3f(compProg.u.u_selColor, 0.35, 0.80, 1.0);
  gl.uniform3fv(compProg.u.u_bg, themeBg);
  if (rw > 0) fsTri();
  gl.disable(gl.SCISSOR_TEST);

  // 5. x-ray ghosts
  if (anyGhost) {
    gl.enable(gl.CULL_FACE);
    gl.depthFunc(gl.LESS); gl.depthMask(false);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    setSceneUniforms(1);
    gl.uniformMatrix4fv(scene.u.u_vp, false, cam.vp);
    gl.uniform3fv(scene.u.u_bmin, META.bmin);
    gl.uniform3fv(scene.u.u_scale, META.scale);
    drawChunks(1, cam.vp);
    gl.disable(gl.BLEND); gl.depthMask(true); gl.disable(gl.CULL_FACE);
  }
  gl.depthFunc(gl.LESS);
  if (q) { gl.endQuery(timerExt.TIME_ELAPSED_EXT); pendingQuery = q; }
}
function pollQuery() {
  if (!pendingQuery) return;
  if (!gl.getQueryParameter(pendingQuery, gl.QUERY_RESULT_AVAILABLE)) { setTimeout(pollQuery, 4); return; }
  if (!gl.getParameter(timerExt.GPU_DISJOINT_EXT)) gpuMs = gl.getQueryParameter(pendingQuery, gl.QUERY_RESULT) / 1e6;
  gl.deleteQuery(pendingQuery); pendingQuery = null;
  updateStats();
}
function updateStats() {
  let fps = 0;
  if (frameTimes.length > 10) fps = (frameTimes.length - 1) * 1000 / (frameTimes[frameTimes.length - 1] - frameTimes[0]);
  const vis = countVisible();
  $('#stats').innerHTML =
    `${(loadedTris / 1e6).toFixed(2)} M tris · ${vis} parts · ${(lastDrawStats.tris / 1e6).toFixed(2)} M drawn in ${lastDrawStats.calls} calls<br>` +
    (timerExt ? `GPU ${gpuMs.toFixed(2)} ms · ` : '') + (fps && rafPending ? `${fps.toFixed(0)} fps · ` : '') +
    `${canvas.width}×${canvas.height} · MSAA ${MSAA}×`;
}
let visCount = 0;
function countVisible() { return visCount; }

// ------------------------------------------------------------------ picking
// 1x1 pick-matrix render into two targets (id+distance, surface normal); async PBO + fence readback.
// Hover picks coalesce (only the latest matters); paint picks queue in order (every sample counts).
const pickQ = [];
let pickBusy = false, stateVer = 0;
function pick(cx, cy, keepAll = false) {   // canvas-local css px -> Promise<{id, point, normal}|null|undefined>
  return new Promise((resolve) => {
    if (!keepAll) {
      for (let i = pickQ.length - 1; i >= 0; i--) if (!pickQ[i].keepAll) { pickQ[i].resolve(undefined); pickQ.splice(i, 1); }
    }
    pickQ.push({ cx, cy, resolve, keepAll });
    if (!pickBusy) nextPick();
  });
}
function nextPick() {
  const q = pickQ.shift();
  if (!q) return;
  doPick(q.cx, q.cy, q.resolve);
}
function doPick(cx, cy, resolve) {
  if (!META || !chunksGL.length) { resolve(null); nextPick(); return; }
  pickBusy = true;
  camUpdate();
  const W = canvas.width, H = canvas.height;
  const sx = cx * W / canvas.clientWidth, sy = H - cy * H / canvas.clientHeight;
  const nx = 2 * sx / W - 1, ny = 2 * sy / H - 1;
  const pm = new Float32Array(16);
  pm[0] = W; pm[5] = H; pm[10] = 1; pm[15] = 1; pm[12] = -W * nx; pm[13] = -H * ny;
  const vp = mat4Mul(pm, cam.vp);
  gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
  gl.viewport(0, 0, 1, 1);
  gl.clearColor(0, 0, 0, 0);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  setSceneUniforms(2);
  gl.uniformMatrix4fv(scene.u.u_vp, false, vp);
  gl.uniform3fv(scene.u.u_bmin, META.bmin);
  gl.uniform3fv(scene.u.u_scale, META.scale);
  if (!clip.on) gl.enable(gl.CULL_FACE);   // cross-section: back faces make the cut faces
  drawChunks(2, vp);
  gl.disable(gl.CULL_FACE);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pickPbo);
  gl.readBuffer(gl.COLOR_ATTACHMENT0);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
  gl.readBuffer(gl.COLOR_ATTACHMENT1);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 4);
  gl.readBuffer(gl.COLOR_ATTACHMENT0);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const eye = cam.eye.slice(), far = cam.far;
  const ray = rayDir(cx, cy);
  const poll = () => {
    const s = gl.clientWaitSync(sync, 0, 0);
    if (s === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 1); return; }
    gl.deleteSync(sync);
    const px = new Uint8Array(8);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pickPbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const id = (px[0] | (px[1] << 8)) - 1;
    const d = (px[7] | (px[2] << 8) | (px[3] << 16)) / 16777215 * far;
    const normal = V3.norm([px[4] / 127.5 - 1, px[5] / 127.5 - 1, px[6] / 127.5 - 1]);
    pickBusy = false;
    resolve(id < 0 ? null : { id, dist: d, point: V3.add(eye, V3.scale(ray, d)), normal });
    nextPick();
  };
  poll();
}
function rayDir(cx, cy) {
  const x = (cx / canvas.clientWidth) * 2 - 1, y = 1 - (cy / canvas.clientHeight) * 2;
  const ty = Math.tan(cam.fov / 2), tx = ty * canvas.clientWidth / canvas.clientHeight;
  return V3.norm(V3.add(cam.fwd, V3.add(V3.scale(cam.right, x * tx), V3.scale(cam.up, y * ty))));
}

// ------------------------------------------------------------------ visibility / selection state
function recomputeState() {
  anyGhost = false; visCount = 0; stateVer++;
  const hasSel = sel && sel.ids.length;
  for (let i = 0; i < NM; i++) {
    let mode = catMode[meshes[i].k];
    if (hiddenMesh[i]) mode = 0;
    if (selMask[i]) mode = 1;   // selected parts show even when hidden (isolated away / Hide): until deselected
    if (hasSel && !selMask[i]) {
      if (xray && mode) mode = 2;
    }
    if (mode === 2) anyGhost = true;
    if (mode === 1) visCount++;
    if (preview) {
      if (preview.has(i)) mode = hiddenMesh[i] ? 0 : 1;
      else if (mode) mode = 2;
      if (mode === 2) anyGhost = true;
    }
    stateBytes[i] = mode | (selMask[i] ? 4 : 0) | (hoverIds && hoverIds.has(i) ? 8 : 0) | (bp.on && bp.hair[i] ? 16 : 0) | (meshes[i].op ? 32 : 0);
  }
  gl.bindTexture(gl.TEXTURE_2D, stateTex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RED_INTEGER, gl.UNSIGNED_BYTE, stateBytes);
  blockCounts();
  requestRender();
}
function setHover(ids) {   // only flips the hover bit: no full recompute, and pick snapshots stay valid
  const same = (!ids && !hoverIds) || (ids && hoverIds && ids.size === hoverIds.size && [...ids].every((x) => hoverIds.has(x)));
  if (same) return;
  if (hoverIds) for (const i of hoverIds) stateBytes[i] &= ~8;
  hoverIds = ids;
  if (hoverIds) for (const i of hoverIds) stateBytes[i] |= 8;
  gl.bindTexture(gl.TEXTURE_2D, stateTex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RED_INTEGER, gl.UNSIGNED_BYTE, stateBytes);
  requestRender();
}
function select(s, opts = {}) {
  const prev = sel && { s: sel, cam: camPose(), xray };
  preview = null;
  selMask.fill(0);
  sel = s && s.ids.length ? s : null;
  if (prev && !navRestoring && !sameSel(prev.s, sel)) {
    nav.back.push(prev);
    if (nav.back.length > 100) nav.back.shift();
    nav.fwd.length = 0;
  }
  if (sel) for (const i of sel.ids) selMask[i] = 1;
  if (!sel) { xray = false; setPaintMode(false); }
  else if (opts.xray) xray = true;
  recomputeState();
  showInfo();
  histSync('sel', !!sel);
  if (opts.focus && sel) focusIds(sel.ids);
  if (sel && opts.reveal !== false) revealInTree();
  renderList();
  updateNavUI();
}
// ---- selection history (‹ ›): back / forward restore selection, x-ray and the camera pose of that moment
const nav = { back: [], fwd: [] };
let navRestoring = false;
function camPose() { return { target: cam.g.target.slice(), dist: cam.g.dist, yaw: cam.g.yaw, pitch: cam.g.pitch }; }
function sameSel(a, b) { return !!a && !!b && a.kind === b.kind && a.name === b.name && a.ids.length === b.ids.length && a.ids[0] === b.ids[0]; }
function navGo(dir) {
  const from = dir < 0 ? nav.back : nav.fwd, to = dir < 0 ? nav.fwd : nav.back;
  const e = from.pop();
  if (!e) return;
  if (sel) to.push({ s: sel, cam: camPose(), xray });
  navRestoring = true;
  select(e.s);
  navRestoring = false;
  xray = e.xray;
  recomputeState(); showInfo();
  let y = e.cam.yaw;
  while (y - cam.g.yaw > Math.PI) y -= 2 * Math.PI;
  while (y - cam.g.yaw < -Math.PI) y += 2 * Math.PI;
  Object.assign(cam.g, { target: e.cam.target.slice(), dist: e.cam.dist, yaw: y, pitch: e.cam.pitch });
  cam.rate = 7;
  requestRender();
  updateNavUI();
}
function updateNavUI() {
  $('#nBack').disabled = !nav.back.length;
  $('#nFwd').disabled = !nav.fwd.length;
}
// Framing target everywhere: the selection, else what is shown (an isolated set stays the subject after deselecting).
function focusSubject() { focusBox(sel ? bboxOf(sel.ids) : shownBox()); }
function setPreview(ids) { preview = ids; recomputeState(); }
function selectMesh(i, opts) { select({ kind: 'mesh', name: meshes[i].n, ids: [i], mesh: i }, opts); }
function selectNode(treeKey, node, opts) {
  const T = trees[treeKey];
  select({ kind: 'node', name: T.nodes[node][1], ids: T.meshesOf(node), tree: treeKey, node }, opts);
}
function selectCat(k, opts) {
  const ids = []; for (let i = 0; i < NM; i++) if (meshes[i].k === k) ids.push(i);
  select({ kind: 'cat', name: cats[k].label, ids, cat: k }, opts);
}
function bboxOf(ids, rest = false) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], o = explode.off;
  for (const i of ids) {
    const mb = meshes[i].b;
    for (let k = 0; k < 3; k++) {
      const d = rest ? 0 : o[i * 4 + k];
      b[k] = Math.min(b[k], mb[k] + d); b[k + 3] = Math.max(b[k + 3], mb[k + 3] + d);
    }
  }
  return b;
}
// Explode: every part moves away from the centre c (the middle of what is shown when the slider moved), by k * 1.5
// times its distance from it.
function setExplode(k, c = explode.c) {
  explode.k = k; explode.c = c;
  const o = explode.off, s = 1.5 * k;
  for (let i = 0; i < NM; i++) {   // w: depth-priority level, kept
    const mb = meshes[i].b;
    for (let a = 0; a < 3; a++) o[i * 4 + a] = ((mb[a] + mb[a + 3]) / 2 - c[a]) * s;
  }
  gl.bindTexture(gl.TEXTURE_2D, offTex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RGBA, gl.FLOAT, o);
  for (const c of chunksGL) chunkBox(c);
  stateVer++;   // pick snapshot + scene rect
  requestRender();
}
// Cross-section: one plane (sagittal / coronal / axial, or facing the current view) removing one side. Choosing a
// direction removes the half facing the camera; Flip keeps the other side. The Cut slider spans what is shown (the
// isolated / visible parts, not the whole body), measured when the plane is set.
const CLIP_N = { sag: [1, 0, 0], cor: [0, 1, 0], axi: [0, 0, 1] };
const clip = { on: false, mode: 'sag', pos: 0.5, flip: false, n: [1, 0, 0], eq: [0, 0, 0, 0] };
function setClip(o) {
  Object.assign(clip, o);
  const b = shownBox();
  if (o.mode && !o.n) {
    const a = o.mode === 'view' ? cam.fwd.map((x) => -x) : CLIP_N[o.mode];
    const toEye = V3.sub(cam.eye, [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]);
    clip.n = V3.dot(a, toEye) < 0 ? a.map((x) => -x) : a;   // normal points to the removed side
    clip.flip = false;
  }
  const n = clip.flip ? clip.n.map((x) => -x) : clip.n;
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < 8; k++) {
    const d = n[0] * b[k & 1 ? 3 : 0] + n[1] * b[k & 2 ? 4 : 1] + n[2] * b[k & 4 ? 5 : 2];
    lo = Math.min(lo, d); hi = Math.max(hi, d);
  }
  const c = clip.flip ? hi - (hi - lo) * clip.pos : lo + (hi - lo) * clip.pos;   // the slider moves the plane the same way after Flip
  clip.eq = [n[0], n[1], n[2], -c];
  document.querySelectorAll('#clipAxis [data-clip]').forEach((x) => x.classList.toggle('on', x.dataset.clip === (clip.on ? clip.mode : 'off')));
  $('#clipFlip').classList.toggle('on', clip.flip);
  $('#clipPos').disabled = !clip.on;
  $('#clipPos').value = Math.round(clip.pos * 1000);
  $('#clipV').textContent = clip.on ? `${Math.round((hi - lo) * clip.pos)} mm` : '';
  stateVer++;   // pick snapshot + scene rect
  requestRender();
}
function clipOut(b) {   // box entirely on the removed side
  if (!clip.on) return false;
  const [x, y, z, w] = clip.eq;
  return x * (x > 0 ? b[0] : b[3]) + y * (y > 0 ? b[1] : b[4]) + z * (z > 0 ? b[2] : b[5]) + w > 0;
}
function chunkBox(c) {   // block box grown by the explode offsets of its parts (culling, LOD, scene rect)
  c.bx = c.b.slice();
  if (!explode.k) return;
  const o = explode.off;
  for (let i = c.m0; i < c.m1; i++) for (let a = 0; a < 3; a++) {
    c.bx[a] = Math.min(c.bx[a], c.b[a] + o[i * 4 + a]); c.bx[a + 3] = Math.max(c.bx[a + 3], c.b[a + 3] + o[i * 4 + a]);
  }
}
function focusBox(b) {
  const c = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
  const r = Math.max(V3.len([b[3] - b[0], b[4] - b[1], b[5] - b[2]]) / 2, 5);
  const aspect = canvas.clientWidth / canvas.clientHeight;
  const half = Math.atan(Math.tan(cam.fov / 2) * Math.min(1, aspect));
  cam.g.target = c;
  cam.g.dist = Math.min(Math.max(r / Math.sin(half) * 1.05, 20), 6000);
  cam.rate = 7;
  requestRender();
}
function focusIds(ids) { focusBox(bboxOf(ids)); }
function setView(name) {
  const views = { front: [0, 0.05], back: [Math.PI, 0.05], left: [-Math.PI / 2, 0.05], right: [Math.PI / 2, 0.05],
    top: [0, Math.PI / 2 - 0.001] };
  const v = views[name] || views.front;
  let y = v[0]; while (y - cam.g.yaw > Math.PI) y -= 2 * Math.PI; while (y - cam.g.yaw < -Math.PI) y += 2 * Math.PI;
  cam.g.yaw = y; cam.g.pitch = v[1]; cam.rate = 7;
  requestRender();
}
function resetView() { setView('front'); focusBox(shownBox()); }
function shownBox(rest = false) {   // parts on screen (solid or x-ray; with explode offsets unless rest); the whole body when nothing is
  const ids = [];
  for (let i = 0; i < NM; i++) if (stateBytes[i] & 3) ids.push(i);
  return ids.length ? bboxOf(ids, rest) : bodyBox();
}
function bodyBox() {
  const mn = META.bmin, s = META.scale;
  return [mn[0], mn[1], mn[2], mn[0] + s[0] * 65535, mn[1] + s[1] * 65535, mn[2] + s[2] * 65535];
}

// ------------------------------------------------------------------ painting on surfaces
// Strokes are lists of surface samples (point, normal, part id) from paint picks. They render as ribbons lying in the
// local tangent plane (plus round discs at every sample for joins/caps), nudged off the surface and depth-tested in
// the opaque MSAA pass, so they get AO, antialiasing, outline masking and hide with their part.
const PAINT_KEY = 'anatomy-paint-v2-' + DS.id;
const PAINT_COLORS = ['#ff4d4d', '#ffa31a', '#ffe14d', '#3ddc84', '#4fb3ff', '#b57bff', '#f4f4f4', '#202326'];
const paint = { on: false, erase: false, color: PAINT_COLORS[0], size: 2, style: 'pen', alpha: 1, strokes: [], cur: null,
  gesture: 0, act: null, undo: [], redo: [], vao: null, vbo: null, count: 0, opaque: 0, trans: [], lastScreen: null, dirty: true };
const STYLES = ['pen', 'dash', 'dot', 'arrow'];
const PAINT_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_n;
layout(location=2) in vec4 a_col;
layout(location=3) in uint a_id;
uniform mat4 u_vp;
uniform highp usampler2D u_state;
uniform highp sampler2D u_off;
uniform vec3 u_eye;
out vec3 v_n; out vec3 v_pos; flat out vec4 v_col; flat out uint v_flags;
void main() {
  ivec2 tc = ivec2(int(a_id & 63u), int(a_id >> 6));
  uint st = texelFetch(u_state, tc, 0).r;
  if ((st & 3u) != 1u) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec4 o = texelFetch(u_off, tc, 0);
  vec3 p = a_pos + o.xyz;   // strokes are stored at rest; they move with their part (explode, depth priority)
  p += (u_eye - p) * (o.w * 2.5e-5);
  v_n = a_n; v_pos = p; v_col = a_col; v_flags = st;
  gl_Position = u_vp * vec4(p, 1.0);
}`;
const PAINT_FS = `#version 300 es
precision highp float; precision highp int;
in vec3 v_n; in vec3 v_pos; flat in vec4 v_col; flat in uint v_flags;
uniform vec3 u_eye, u_key;
uniform int u_blend;   // 1: translucent stroke (alpha = opacity, blended; dest alpha kept)
uniform vec4 u_clip;   // cross-section (0: off)
out vec4 o_col;
void main() {
  if (dot(u_clip.xyz, v_pos) + u_clip.w > 0.0) discard;
  vec3 N = normalize(v_n), V = normalize(u_eye - v_pos);
  if (dot(N, V) < 0.0) N = -N;
  vec3 c = pow(v_col.rgb, vec3(2.2));
  vec3 hemi = mix(vec3(0.30), vec3(0.55), N.z * 0.5 + 0.5);
  vec3 col = c * (hemi + max(dot(N, u_key), 0.0) * 0.9);
  col = col / (1.0 + col * 0.15);
  o_col = vec4(pow(col, vec3(1.0 / 2.2)), u_blend == 1 ? v_col.a : ((v_flags & 4u) != 0u ? 0.0 : 1.0));
}`;
const paintProg = compile(PAINT_VS, PAINT_FS);

function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
// Stroke geometry: everything lies in the local tangent plane, lifted off the surface. Styles:
//   pen   discs at samples (round joins/caps) + ribbons between them
//   dash  pen geometry on [k*4.5w, k*4.5w + 2.5w] arc-length intervals, round caps
//   dot   discs every 2w of arc length
//   arrow pen + arrowhead at the end
// Opaque strokes come first (one draw); translucent ones follow, one draw each with a stencil ref, so a stroke never
// blends over itself (no dark blobs where its discs and ribbons overlap).
function rebuildPaint() {
  paint.dirty = false;
  const SEG = 10;
  let cap = 8192, F = new Float32Array(cap * 8), U = new Uint32Array(F.buffer), B = new Uint8Array(F.buffer), o = 0;
  const grow = () => {
    if (o < cap) return;
    cap *= 2;
    const nf = new Float32Array(cap * 8); nf.set(F);
    F = nf; U = new Uint32Array(F.buffer); B = new Uint8Array(F.buffer);
  };
  let col = [0, 0, 0, 255];
  const bx = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
  const put = (p, n, pid) => {
    grow();
    for (let j = 0; j < 3; j++) { bx[j] = Math.min(bx[j], p[j] - 3); bx[j + 3] = Math.max(bx[j + 3], p[j] + 3); }
    const b = o * 8, c = o * 32;
    F[b] = p[0]; F[b + 1] = p[1]; F[b + 2] = p[2]; F[b + 3] = n[0]; F[b + 4] = n[1]; F[b + 5] = n[2];
    B[c + 24] = col[0]; B[c + 25] = col[1]; B[c + 26] = col[2]; B[c + 27] = col[3];
    U[b + 7] = pid;
    o++;
  };
  const disc = (c, nn, r, pid) => {
    const t0 = V3.norm(Math.abs(nn[2]) < 0.9 ? V3.cross(nn, [0, 0, 1]) : V3.cross(nn, [1, 0, 0])), t1 = V3.cross(nn, t0);
    for (let k = 0; k < SEG; k++) {
      const a0 = k / SEG * 2 * Math.PI, a1 = (k + 1) / SEG * 2 * Math.PI;
      put(c, nn, pid);
      put(V3.add(c, V3.add(V3.scale(t0, Math.cos(a0) * r), V3.scale(t1, Math.sin(a0) * r))), nn, pid);
      put(V3.add(c, V3.add(V3.scale(t0, Math.cos(a1) * r), V3.scale(t1, Math.sin(a1) * r))), nn, pid);
    }
  };
  const quad = (a, na, ia, b, nb, ib, r) => {
    const dv = V3.sub(b, a);
    if (Math.hypot(dv[0], dv[1], dv[2]) < 1e-6) return;
    const d = V3.norm(dv), sa = V3.scale(V3.norm(V3.cross(d, na)), r), sb = V3.scale(V3.norm(V3.cross(d, nb)), r);
    put(V3.add(a, sa), na, ia); put(V3.sub(a, sa), na, ia); put(V3.add(b, sb), nb, ib);
    put(V3.sub(a, sa), na, ia); put(V3.sub(b, sb), nb, ib); put(V3.add(b, sb), nb, ib);
  };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const order = paint.strokes.map((_, i) => i)
    .sort((a, b) => ((paint.strokes[a].a ?? 1) < 1) - ((paint.strokes[b].a ?? 1) < 1) || a - b);
  paint.trans = []; paint.opaque = 0;
  const lastOfGesture = new Map();   // a drag split across gaps -> several strokes; only the last gets the arrowhead
  for (const s of paint.strokes) lastOfGesture.set(s.g, s);
  for (const si of order) {
    const s = paint.strokes[si], alpha = s.a ?? 1, style = s.s || 'pen', start = o;
    col = [...hexRgb(s.c), Math.round(alpha * 255)];
    const r = s.w / 2, lift = 0.05 + s.w * 0.04, n = s.p.length / 7;
    const N = (i) => [s.p[i * 7 + 3], s.p[i * 7 + 4], s.p[i * 7 + 5]];
    const L = (i) => [s.p[i * 7] + s.p[i * 7 + 3] * lift, s.p[i * 7 + 1] + s.p[i * 7 + 4] * lift, s.p[i * 7 + 2] + s.p[i * 7 + 5] * lift];
    const I = (i) => s.p[i * 7 + 6];
    // point `len` back from the stroke end along the polyline: [pos, normal, k] (k = last original point before it)
    const back = (len) => {
      let rem = len, k = n - 1;
      while (k > 0) {
        const d = dist(L(k), L(k - 1));
        if (d >= rem) {
          const t = rem / d, a = L(k), b = L(k - 1), na = N(k), nb = N(k - 1);
          return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
            V3.norm([na[0] + (nb[0] - na[0]) * t, na[1] + (nb[1] - na[1]) * t, na[2] + (nb[2] - na[2]) * t]), k - 1];
        }
        rem -= d; k--;
      }
      return [L(0), N(0), -1];
    };
    const head = style === 'arrow' && n >= 2 && lastOfGesture.get(s.g) === s, hl = Math.max(4 * s.w, 2);
    if (head) {
      // line stops inside the head (its round cap would otherwise poke out past the tip); head base hl back, tip at
      // the end of the drag extended by the pen radius, so the arrow reaches exactly as far as a plain line would
      // The head is a tapered ribbon along the last hl of the stroke itself (full width at the base, zero at the tip),
      // so it bends with the line and hugs the surface instead of a flat chord triangle cutting into curved parts.
      const [P, NP, k] = back(hl * 0.5), [B, NB, kb] = back(hl), E = L(n - 1), nE = N(n - 1), id = I(n - 1);
      const pts = [];
      for (let i = 0; i <= k; i++) pts.push([L(i), N(i), I(i)]);
      pts.push([P, NP, id]);
      for (const q of pts) disc(q[0], q[1], r, q[2]);
      for (let i = 0; i + 1 < pts.length; i++) quad(pts[i][0], pts[i][1], pts[i][2], pts[i + 1][0], pts[i + 1][1], pts[i + 1][2], r);
      const hw = hl * 0.6, extra = 0.04 + s.w * 0.02, [D] = back(Math.min(hl * 0.3, 3 * r));
      const hp = [[B, NB]];
      for (let i = kb + 1; i < n; i++) hp.push([L(i), N(i)]);
      hp.push([V3.add(E, V3.scale(V3.norm(V3.sub(E, D)), r)), nE]);   // tip reaches as far as a plain line's cap
      const hd = [0];
      for (let i = 1; i < hp.length; i++) hd.push(hd[i - 1] + dist(hp[i - 1][0], hp[i][0]));
      const tot = hd[hd.length - 1] || 1;
      const edge = (i) => {   // [left, right] at head point i, lifted above the line
        const a = hp[Math.max(0, i - 1)][0], b = hp[Math.min(hp.length - 1, i + 1)][0], nn = hp[i][1];
        const sd = V3.scale(V3.norm(V3.cross(V3.norm(V3.sub(b, a)), nn)), hw * (1 - hd[i] / tot));
        const c = V3.add(hp[i][0], V3.scale(nn, extra));
        return [V3.add(c, sd), V3.sub(c, sd), nn];
      };
      for (let i = 0; i + 1 < hp.length; i++) {
        const [a0, a1, na] = edge(i), [b0, b1, nb] = edge(i + 1);
        put(a0, na, id); put(a1, na, id); put(b0, nb, id);
        put(a1, na, id); put(b1, nb, id); put(b0, nb, id);
      }
    } else if (style === 'pen' || style === 'arrow' || n === 1) {
      for (let i = 0; i < n; i++) disc(L(i), N(i), r, I(i));
      for (let i = 0; i + 1 < n; i++) quad(L(i), N(i), I(i), L(i + 1), N(i + 1), I(i + 1), r);
    } else {
      const cl = [0];
      for (let i = 1; i < n; i++) cl.push(cl[i - 1] + dist(L(i - 1), L(i)));
      const total = cl[n - 1];
      let j = 0;
      const at = (d) => {   // monotone d: walk forward
        while (j < n - 2 && cl[j + 1] < d) j++;
        const seg = cl[j + 1] - cl[j] || 1, t = Math.max(0, Math.min(1, (d - cl[j]) / seg));
        const a = L(j), b = L(j + 1), na = N(j), nb = N(j + 1);
        return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
          V3.norm([na[0] + (nb[0] - na[0]) * t, na[1] + (nb[1] - na[1]) * t, na[2] + (nb[2] - na[2]) * t]), t < 0.5 ? I(j) : I(j + 1)];
      };
      if (style === 'dot') {
        for (let d = 0; d <= total + 1e-6; d += s.w * 2) { const [p, nn, pid] = at(d); disc(p, nn, r, pid); }
      } else {   // dash
        const on = s.w * 2.5, per = s.w * 4.5;
        for (let d0 = 0; d0 < total; d0 += per) {
          const d1 = Math.min(d0 + on, total);
          j = 0;
          const pts = [at(d0)];
          for (let k = 0; k < n; k++) if (cl[k] > d0 && cl[k] < d1) pts.push([L(k), N(k), I(k)]);
          pts.push(at(d1));
          disc(pts[0][0], pts[0][1], r, pts[0][2]);
          disc(pts[pts.length - 1][0], pts[pts.length - 1][1], r, pts[pts.length - 1][2]);
          for (let k = 0; k + 1 < pts.length; k++) quad(pts[k][0], pts[k][1], pts[k][2], pts[k + 1][0], pts[k + 1][1], pts[k + 1][2], r);
        }
      }
    }
    if (alpha < 1) paint.trans.push({ first: start, count: o - start }); else paint.opaque = o;
  }
  if (!paint.vao) {
    paint.vao = gl.createVertexArray(); paint.vbo = gl.createBuffer();
    gl.bindVertexArray(paint.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, paint.vbo);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 32, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 32, 28);
    gl.bindVertexArray(null);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, paint.vbo);
  gl.bufferData(gl.ARRAY_BUFFER, F.subarray(0, Math.max(o, 1) * 8), gl.DYNAMIC_DRAW);
  paint.box = o ? bx : null; paint.boxVer = (paint.boxVer || 0) + 1;
  paint.count = o;
}
function drawPaint() {
  if (!paint.strokes.length) return;
  if (paint.dirty) rebuildPaint();
  gl.useProgram(paintProg.p);
  gl.uniformMatrix4fv(paintProg.u.u_vp, false, cam.vp);
  gl.uniform3fv(paintProg.u.u_eye, cam.eye);
  gl.uniform3fv(paintProg.u.u_key, V3.norm(V3.add(V3.add(V3.scale(cam.right, -0.6), V3.scale(cam.up, 0.7)), V3.scale(cam.fwd, -0.5))));
  gl.uniform1i(paintProg.u.u_state, 0);
  gl.uniform1i(paintProg.u.u_off, 3);
  gl.uniform4fv(paintProg.u.u_clip, clip.on ? clip.eq : [0, 0, 0, 0]);
  gl.uniform1i(paintProg.u.u_blend, 0);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, stateTex);
  gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, offTex);
  gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -2);
  gl.depthFunc(gl.LEQUAL);
  gl.bindVertexArray(paint.vao);
  if (paint.opaque) gl.drawArrays(gl.TRIANGLES, 0, paint.opaque);
  if (paint.trans.length) {
    gl.uniform1i(paintProg.u.u_blend, 1);
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    gl.depthMask(false);
    gl.enable(gl.STENCIL_TEST); gl.stencilMask(0xff); gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    let ref = 0;
    for (const t of paint.trans) {
      if (ref === 0) { gl.clearStencil(0); gl.clear(gl.STENCIL_BUFFER_BIT); }
      ref++;
      gl.stencilFunc(gl.NOTEQUAL, ref, 0xff);
      gl.drawArrays(gl.TRIANGLES, t.first, t.count);
      if (ref === 255) ref = 0;
    }
    gl.disable(gl.STENCIL_TEST); gl.disable(gl.BLEND); gl.depthMask(true);
  }
  gl.bindVertexArray(null);
  gl.disable(gl.POLYGON_OFFSET_FILL); gl.depthFunc(gl.LESS);
}
// ---- stroke simplification + compact binary format (.apaint)
// RDP in 3D, tolerance below the stroke's lift off the surface (0.05 + 0.04 w), so chords never sink into it.
// Points where the part id changes are always kept.
function simplifyStroke(s) {
  const n = s.p.length / 7;
  if (n < 3) { s.raw = false; return; }
  const tol2 = (0.02 + 0.03 * s.w) ** 2, keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  for (let i = 1; i < n; i++) if (s.p[i * 7 + 6] !== s.p[i * 7 - 1]) keep[i - 1] = keep[i] = 1;
  const P = (i, k) => s.p[i * 7 + k];
  const stack = [];
  for (let i = 0, last = 0; i < n; i++) if (keep[i] && i > last) { stack.push([last, i]); last = i; }
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = P(a, 0), ay = P(a, 1), az = P(a, 2), dx = P(b, 0) - ax, dy = P(b, 1) - ay, dz = P(b, 2) - az;
    const L2 = dx * dx + dy * dy + dz * dz || 1e-12;
    let worst = -1, wd = tol2;
    for (let i = a + 1; i < b; i++) {
      const px = P(i, 0) - ax, py = P(i, 1) - ay, pz = P(i, 2) - az;
      const t = Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / L2));
      const ex = px - t * dx, ey = py - t * dy, ez = pz - t * dz, d2 = ex * ex + ey * ey + ez * ez;
      if (d2 > wd) { wd = d2; worst = i; }
    }
    if (worst > 0) { keep[worst] = 1; stack.push([a, worst], [worst, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) for (let k = 0; k < 7; k++) out.push(s.p[i * 7 + k]);
  s.p = out; s.raw = false;
}

const PAINT_MAGIC = [0x41, 0x50, 0x4e, 0x54];   // "APNT"
const PAINT_Q = 0.05;                          // position unit, mm
async function gz(bytes, mode) {
  const st = new Blob([bytes]).stream().pipeThrough(mode === 'c' ? new CompressionStream('gzip') : new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(st).arrayBuffer());
}
function octEnc8(x, y, z) {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / s, v = y / s;
  if (z < 0) { const ou = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1); v = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1); u = ou; }
  return [Math.round((u * 0.5 + 0.5) * 255), Math.round((v * 0.5 + 0.5) * 255)];
}
function octDec8(a, b) {
  let u = a / 255 * 2 - 1, v = b / 255 * 2 - 1;
  const z = 1 - Math.abs(u) - Math.abs(v);
  if (z < 0) { const ou = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1); v = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1); u = ou; }
  return V3.norm([u, v, z]);
}
// Layout: "APNT" u8 version (3) | u8 len + dataset id | varint nParts, per part: u8 len + FJ id | varint nStrokes, per stroke:
//   rgb(3) | u8 opacity | u8 style (pen, dash, dot, arrow) | varint width (0.01 mm) | varint gesture delta | varint nPts | varint nRuns, (varint len, varint part)* |
//   per point: zigzag-varint dx dy dz (PAINT_Q units, delta from previous point, first from origin) + oct normal (2 B)
// then gzip. Parts are stored by FJ id so files stay valid if mesh order changes in a rebuild.
async function encodePaint(strokes) {
  const B = [];
  const vu = (x) => { while (x > 127) { B.push((x & 127) | 128); x = Math.floor(x / 128); } B.push(x); };
  const vs = (x) => vu(x < 0 ? -2 * x - 1 : 2 * x);
  B.push(...PAINT_MAGIC, 3, DS.id.length, ...[...DS.id].map((c) => c.charCodeAt(0)));
  const partIdx = new Map();
  for (const s of strokes) for (let i = 6; i < s.p.length; i += 7) if (!partIdx.has(s.p[i])) partIdx.set(s.p[i], partIdx.size);
  vu(partIdx.size);
  for (const id of partIdx.keys()) { const f = meshes[id].fj[0]; B.push(f.length); for (const ch of f) B.push(ch.charCodeAt(0)); }
  vu(strokes.length);
  let g0 = 0;
  for (const s of strokes) {
    B.push(...hexRgb(s.c), Math.round((s.a ?? 1) * 255), Math.max(0, STYLES.indexOf(s.s || 'pen')));
    vu(Math.round(s.w * 100));
    vu(Math.max(0, (s.g || 0) - g0)); g0 = s.g || 0;
    const n = s.p.length / 7;
    vu(n);
    const runs = [];
    for (let i = 0; i < n; i++) {
      const pi = partIdx.get(s.p[i * 7 + 6]);
      if (runs.length && runs[runs.length - 1][1] === pi) runs[runs.length - 1][0]++; else runs.push([1, pi]);
    }
    vu(runs.length);
    for (const [len, pi] of runs) { vu(len); vu(pi); }
    let q = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) { const v = Math.round(s.p[i * 7 + k] / PAINT_Q); vs(v - q[k]); q[k] = v; }
      B.push(...octEnc8(s.p[i * 7 + 3], s.p[i * 7 + 4], s.p[i * 7 + 5]));
    }
  }
  return gz(new Uint8Array(B), 'c');
}
async function decodePaint(bytes) {
  const D = await gz(bytes, 'd');
  let o = 0;
  const u8 = () => { if (o >= D.length) throw new Error('truncated drawing file'); return D[o++]; };
  const vu = () => { let x = 0, m = 1, b; do { b = u8(); x += (b & 127) * m; m *= 128; } while (b & 128); return x; };
  const vs = () => { const z = vu(); return z % 2 ? -(z + 1) / 2 : z / 2; };
  for (const c of PAINT_MAGIC) if (u8() !== c) throw new Error('not a drawing file');
  const ver = u8();
  if (ver < 1 || ver > 3) throw new Error('unsupported drawing version ' + ver);
  let ds = 'bp3d';   // version 1 files predate datasets
  if (ver >= 2) { ds = ''; for (let k = u8(); k > 0; k--) ds += String.fromCharCode(u8()); }
  if (ds !== DS.id) throw new Error(`drawing was made on dataset "${ds}", this page shows "${DS.id}"`);
  const byFj = new Map();
  meshes.forEach((m, i) => m.fj.forEach((f) => byFj.set(f, i)));
  const parts = [];
  for (let i = vu(); i > 0; i--) { let f = ''; for (let k = u8(); k > 0; k--) f += String.fromCharCode(u8()); parts.push(byFj.get(f) ?? -1); }
  const strokes = [];
  let g = 0, missing = 0;
  for (let ns = vu(); ns > 0; ns--) {
    const c = '#' + [u8(), u8(), u8()].map((x) => x.toString(16).padStart(2, '0')).join('');
    const a = ver >= 3 ? u8() / 255 : 1, st = ver >= 3 ? STYLES[u8()] || 'pen' : 'pen';
    const w = vu() / 100;
    g += vu();
    const n = vu(), ids = [];
    for (let r = vu(); r > 0; r--) { const len = vu(), id = parts[vu()]; for (let k = 0; k < len; k++) ids.push(id); }
    const p = [];
    const q = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) q[k] += vs();
      const nn = octDec8(u8(), u8());
      if (ids[i] < 0) { missing++; continue; }
      p.push(q[0] * PAINT_Q, q[1] * PAINT_Q, q[2] * PAINT_Q, nn[0], nn[1], nn[2], ids[i]);
    }
    if (p.length) strokes.push({ g, c, w, p, a, s: st });
  }
  return { strokes, missing };
}
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let saveSeq = 0;
async function savePaint() {
  for (const s of paint.strokes) if (s.raw && s !== paint.cur) { simplifyStroke(s); paint.dirty = true; }
  if (paint.dirty) requestRender();
  const seq = ++saveSeq;
  const bytes = await encodePaint(paint.strokes);
  if (seq !== saveSeq) return;            // a newer save superseded this one
  paint.bytes = bytes.length;
  try {
    localStorage.setItem(PAINT_KEY, b64(bytes));
    localStorage.removeItem('anatomy-paint-v1');
  } catch (_) { /* storage full / disabled */ }
}
async function loadPaint() {
  try {
    const v2 = localStorage.getItem(PAINT_KEY);
    if (v2) paint.strokes = (await decodePaint(unb64(v2))).strokes;
    else paint.strokes = JSON.parse(localStorage.getItem('anatomy-paint-v1') || '[]');   // legacy JSON
  } catch (e) { console.warn('stored drawing unreadable:', e.message); paint.strokes = []; }
  paint.gesture = paint.strokes.reduce((m, s) => Math.max(m, s.g || 0), 0);
  paint.dirty = true; updatePaintUI(); requestRender();
}
async function exportPaint() {
  await savePaint();
  const bytes = await encodePaint(paint.strokes);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const d = new Date(), pad = (x) => String(x).padStart(2, '0');
  a.download = `drawing-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.apaint`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return bytes.length;
}
async function importPaint(bytes) {
  const { strokes, missing } = await decodePaint(bytes);
  commitAct({ type: 'replace', before: paint.strokes, after: strokes });
  paint.strokes = strokes; paint.cur = null;
  paint.gesture = strokes.reduce((m, s) => Math.max(m, s.g || 0), 0) + 1;
  paint.dirty = true;
  await savePaint(); updatePaintUI(); requestRender();
  return { strokes: strokes.length, missing };
}
function setPaintMode(on, erase = paint.erase) {
  on = !!on && !!sel;
  if (on && bp.on) setBpMode(false);
  paint.on = on; paint.erase = erase;
  $('#dToggle').classList.toggle('on', on && !erase);
  $('#dErase').classList.toggle('on', on && erase);
  if (!bp.on) {
    document.body.classList.toggle('drawing', on);
    $('#drawhint').textContent = !on ? '' : TOUCH ? `${erase ? 'Erasing' : 'Drawing'} · one finger ${erase ? 'erases' : 'draws'} · two fingers rotate / zoom`
      : erase ? 'Erasing · drag over strokes · right-drag or Space+drag rotate · Esc to exit'
      : 'Drawing · drag to paint · right-drag or Space+drag rotate · Ctrl+Z / Ctrl+Shift+Z · Esc to exit';
  }
  updatePaintUI();
}
function updatePaintUI() {
  $('#dToggle').disabled = !sel; $('#dErase').disabled = !sel;
  $('#dUndo').disabled = !paint.undo.length; $('#dRedo').disabled = !paint.redo.length;
  $('#dClear').disabled = !paint.strokes.length;
  $('#dSave').disabled = !paint.strokes.length;
}
// one paint sample from a queued pick
const paintCtx = () => ({ g: paint.gesture, c: paint.color, w: paint.size, s: paint.style, a: paint.alpha, erase: paint.erase,
  act: paint.act || (paint.act = { type: paint.erase ? 'del' : 'add', strokes: [] }) });
function paintSample(r, ctx = paintCtx()) {
  if (r === undefined) return;
  if (ctx.erase) {
    if (!r) return;
    const rad2 = (ctx.w * 1.5) ** 2, before = paint.strokes.length, o = explode.off, q = r.id * 4;
    const P = [r.point[0] - o[q], r.point[1] - o[q + 1], r.point[2] - o[q + 2]];   // at rest, like the strokes
    paint.strokes = paint.strokes.filter((s) => {
      for (let i = 0; i < s.p.length; i += 7) {
        const dx = s.p[i] - P[0], dy = s.p[i + 1] - P[1], dz = s.p[i + 2] - P[2];
        if (dx * dx + dy * dy + dz * dz < rad2 + (s.w / 2) ** 2) { ctx.act.strokes.push(s); return false; }
      }
      return true;
    });
    if (paint.strokes.length !== before) commitAct(ctx.act);
    if (paint.strokes.length !== before) { paint.dirty = true; savePaint(); updatePaintUI(); requestRender(); }
    return;
  }
  if (!r || !selMask[r.id]) { paint.cur = null; return; }     // pen-up off the selection
  const q = r.id * 4, p = [r.point[0] - explode.off[q], r.point[1] - explode.off[q + 1], r.point[2] - explode.off[q + 2]], s = paint.cur;
  if (s) {
    const n = s.p.length - 7, d = Math.hypot(p[0] - s.p[n], p[1] - s.p[n + 1], p[2] - s.p[n + 2]);
    if (d < s.w * 0.3) return;
    if (d > s.w * 10 + 5) paint.cur = null;                      // jumped across a gap: new stroke
  }
  if (!paint.cur) {
    paint.cur = { g: ctx.g, c: ctx.c, w: ctx.w, s: ctx.s, a: ctx.a, p: [], raw: true };
    paint.strokes.push(paint.cur);
    ctx.act.strokes.push(paint.cur);
    commitAct(ctx.act);
  }
  paint.cur.p.push(p[0], p[1], p[2], r.normal[0], r.normal[1], r.normal[2], r.id);
  paint.dirty = true;
  requestRender();
}
// Full-view pick snapshot (id + 24-bit distance + normal per css pixel), rendered once per camera pose / visibility
// state and read back asynchronously. Paint samples are then CPU lookups: no per-sample GPU round trip, no lag.
const snap = { w: 0, h: 0, fbo: null, t0: null, t1: null, depth: null, pbo: null, px: null, vp: null, ver: -1,
  eye: null, far: 0, pending: false, buf: [] };
function snapValid() {
  if (!snap.px || snap.ver !== stateVer || snap.w !== canvas.clientWidth || snap.h !== canvas.clientHeight) return false;
  for (let i = 0; i < 16; i++) if (Math.abs(snap.vp[i] - cam.vp[i]) > 1e-6 * (1 + Math.abs(cam.vp[i]))) return false;
  return true;
}
function takeSnap() {
  if (snap.pending) return;
  camUpdate();
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (w !== snap.w || h !== snap.h) {
    if (snap.fbo) { gl.deleteFramebuffer(snap.fbo); gl.deleteTexture(snap.t0); gl.deleteTexture(snap.t1); gl.deleteRenderbuffer(snap.depth); }
    snap.w = w; snap.h = h;
    snap.t0 = tex(gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, w, h);
    snap.t1 = tex(gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, w, h);
    snap.depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, snap.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    snap.fbo = fbo(snap.t0, snap.depth, true);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, snap.t1, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    if (!snap.pbo) snap.pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, snap.pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * 8, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    snap.px = null;
  }
  snap.pending = true;
  const vp = cam.vp.slice(), ver = stateVer, eye = cam.eye.slice(), far = cam.far;
  const ray = { fwd: cam.fwd.slice(), right: cam.right.slice(), up: cam.up.slice(), ty: Math.tan(cam.fov / 2) };
  gl.bindFramebuffer(gl.FRAMEBUFFER, snap.fbo);
  gl.viewport(0, 0, w, h);
  gl.clearColor(0, 0, 0, 0);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.BLEND);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  setSceneUniforms(2);
  gl.uniformMatrix4fv(scene.u.u_vp, false, vp);
  gl.uniform3fv(scene.u.u_bmin, META.bmin);
  gl.uniform3fv(scene.u.u_scale, META.scale);
  if (!clip.on) gl.enable(gl.CULL_FACE);   // cross-section: back faces make the cut faces
  drawChunks(2, vp);
  gl.disable(gl.CULL_FACE);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, snap.pbo);
  gl.readBuffer(gl.COLOR_ATTACHMENT0);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
  gl.readBuffer(gl.COLOR_ATTACHMENT1);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, w * h * 4);
  gl.readBuffer(gl.COLOR_ATTACHMENT0);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    if (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 1); return; }
    gl.deleteSync(sync);
    const px = snap.px && snap.px.length === w * h * 8 ? snap.px : new Uint8Array(w * h * 8);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, snap.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    Object.assign(snap, { px, vp, ver, eye, far, ray, pending: false });
    const b = snap.buf; snap.buf = [];
    for (const e of b) { if (e.up) { paint.cur = null; if (e.then) e.then(); } else e.fn(snapAt(e.x, e.y), e.ctx); }
    if (b.length && (!drag || !drag.painting)) { paint.cur = null; savePaint(); updatePaintUI(); }
    if (bp.on && bp.ringAt && (!drag || drag.painting)) bpRing(...bp.ringAt);
    if (hoverReq && !paint.on && !pointers.size) { const q = hoverReq; hoverReq = null; hoverAt(q.x, q.y, q.px, q.py); }
  };
  poll();
}
function snapAt(x, y) {   // css px -> {id, point, normal} | null, from the snapshot
  const w = snap.w, h = snap.h, cx = Math.floor(x), cy = Math.floor(y);
  if (cx < 0 || cy < 0 || cx >= w || cy >= h) return null;
  const o = ((h - 1 - cy) * w + cx) * 4, A = snap.px, B = w * h * 4;
  const id = (A[o] | (A[o + 1] << 8)) - 1;
  if (id < 0) return null;
  const d = (A[B + o + 3] | (A[o + 2] << 8) | (A[o + 3] << 16)) / 16777215 * snap.far;
  const r = snap.ray, nx = ((cx + 0.5) / w) * 2 - 1, ny = 1 - ((cy + 0.5) / h) * 2, tx = r.ty * w / h;
  const dir = V3.norm(V3.add(r.fwd, V3.add(V3.scale(r.right, nx * tx), V3.scale(r.up, ny * r.ty))));
  const normal = V3.norm([A[B + o] / 127.5 - 1, A[B + o + 1] / 127.5 - 1, A[B + o + 2] / 127.5 - 1]);
  return { id, point: V3.add(snap.eye, V3.scale(dir, d)), normal };
}
function paintTo(x, y) {   // sample the screen segment from the previous point every ~2 css px
  const fn = bp.on ? bpSample : paintSample;
  const l = paint.lastScreen || [x, y];
  const steps = Math.max(1, Math.ceil(Math.hypot(x - l[0], y - l[1]) / 2));
  const pts = [];
  for (let k = paint.lastScreen ? 1 : 0; k <= steps; k++) pts.push([l[0] + (x - l[0]) * k / steps, l[1] + (y - l[1]) * k / steps]);
  paint.lastScreen = [x, y];
  if (!snap.pending && snapValid() && !snap.buf.length) { for (const [a, b] of pts) fn(snapAt(a, b)); return; }
  const ctx = bp.on ? null : paintCtx();
  for (const [a, b] of pts) snap.buf.push({ x: a, y: b, ctx, fn });
  takeSnap();
}
// Undo / redo: every paint edit is an action {type: add | del | replace}. A drag is one action (pushed on its first
// effect); Clear all and Load are actions too, so they can be undone.
function commitAct(a) {
  if (a.committed) return;
  a.committed = true;
  paint.undo.push(a);
  if (paint.undo.length > 200) paint.undo.shift();
  paint.redo.length = 0;
}
function applyAct(a, reverse) {
  if (a.type === 'replace') { paint.strokes = reverse ? a.before : a.after; return; }
  if ((a.type === 'add') !== reverse) {
    const have = new Set(paint.strokes);
    for (const s of a.strokes) if (!have.has(s)) paint.strokes.push(s);
  } else {
    const drop = new Set(a.strokes);
    paint.strokes = paint.strokes.filter((s) => !drop.has(s));
  }
}
function afterPaintEdit() { paint.cur = null; paint.dirty = true; savePaint(); updatePaintUI(); requestRender(); }
function undoPaint() { const a = paint.undo.pop(); if (!a) return; applyAct(a, true); paint.redo.push(a); afterPaintEdit(); }
function redoPaint() { const a = paint.redo.pop(); if (!a) return; applyAct(a, false); paint.undo.push(a); afterPaintEdit(); }
// size slider: 0..100 -> 0.3..20 mm (log)
const sizeOf = (v) => 0.3 * Math.pow(20 / 0.3, v / 100);

// ------------------------------------------------------------------ body paint (TBSA)
// Datasets that ship a body-surface mask (meta.dataset.surface: the skin & hair set) get a brush that paints the skin
// across part boundaries and reports the painted area as % of the total body surface area (TBSA).
// * State: one value f per vertex, the power distance to the brush: f = |x - c|^2 - r^2 for a sphere of radius r at c,
//   < 0 = painted. A stroke is a chain of spheres (spacing r/8: the scallops are r/512 deep); painting sets f = min(f, ..)
//   on every vertex of every triangle a sphere touches (exact values); erasing sets f = max(f, r^2 - |x - c|^2) on the
//   vertices inside the eraser.
// * Display: per pixel f(x) = interpolated f + (|x|^2 - interpolated |v|^2). The only non-linear part of a sphere's f
//   is |x|^2, so this is exact: the painted region on each triangle is exactly the sphere's cut through it. Overlaps
//   between spheres, stroke sides and eraser edges are within ~h^2/8r (h = edge length; the skin build caps h at 6 mm).
// * Area: the same function, solved exactly: on a triangle's plane f(x) < 0 is a disc, so the painted area is a
//   disc-triangle intersection. The figure is the area of exactly what is drawn. Body surface = the original outer skin
//   sheet (the regions are 3 mm Solidify shells; surface.bin from the build), hair excluded.
// * The brush paints what the camera sees: a vertex must face the camera and be visible in the pick snapshot (no bleeding
//   through fingers or ears). Hair is transparent to the brush while painting.
const BP_W = 2048, BP_FAR = 1e9, BP_KEY = 'anatomy-bodypaint-' + DS.id;
const bp = { ok: false, on: false, erase: false, r: 15, color: '#e8303a', alpha: 0.6, cpu: [], hair: null,
  undo: [], redo: [], last: null, stroke: null, strokeId: 0, capId: 0, flushId: 0, dirty: [], total: 0, painted: 0 };
const bpSizeOf = (v) => 2 * Math.pow(75, v / 100);   // slider 0..100 -> brush radius 2..150 mm (log)

async function bpInit() {
  const nv = META.chunks.reduce((s, c) => s + c.vc, 0), rows = Math.ceil(nv / BP_W);
  const bits = await gz(new Uint8Array(await (await fetch(DS.dir + META.dataset.surface)).arrayBuffer()), 'd');
  const on = (g) => (bits[g >> 3] >> (g & 7)) & 1;
  const P = new Float32Array(nv * 3), N = new Float32Array(nv * 3), part = new Uint16Array(nv), T = [];
  const [bx, by, bz] = META.bmin, [sx, sy, sz] = META.scale;
  for (const { c, v, i: ix } of bp.cpu) {
    const v16 = new Int16Array(v.buffer, v.byteOffset, v.length);
    for (let k = 0, g = c.vbase; k < c.vc; k++, g++) {
      const o = k * 6;
      P[g * 3] = bx + v[o] * sx; P[g * 3 + 1] = by + v[o + 1] * sy; P[g * 3 + 2] = bz + v[o + 2] * sz;
      part[g] = v[o + 3];
      let x = v16[o + 4] / 32767, y = v16[o + 5] / 32767;
      const z = 1 - Math.abs(x) - Math.abs(y);
      if (z < 0) { const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1); y = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1); x = ox; }
      const l = Math.hypot(x, y, z) || 1;
      N[g * 3] = x / l; N[g * 3 + 1] = y / l; N[g * 3 + 2] = z / l;
    }
    for (let t = 0; t < ix.length; t += 3) {
      const a = c.vbase + ix[t], b = c.vbase + ix[t + 1], d = c.vbase + ix[t + 2];
      if (on(a) && on(b) && on(d)) T.push(a, b, d);
    }
  }
  bp.cpu = null;
  const nt = T.length / 3, tri = Uint32Array.from(T), area = new Float32Array(nt), tpart = new Uint16Array(nt);
  const t2 = new Float64Array(nt * 3), rr = new Float32Array(nt);   // 2D frame (B = (bu, 0), C = (cu, cw)); circumradius^2
  const partArea = new Float64Array(NM), deg = new Int32Array(nv + 1);
  let total = 0, emax = 0;
  for (let t = 0; t < nt; t++) {
    const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3, c = tri[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const wx = P[c] - P[a], wy = P[c + 1] - P[a + 1], wz = P[c + 2] - P[a + 2];
    const lu = Math.hypot(ux, uy, uz), cu = (wx * ux + wy * uy + wz * uz) / (lu || 1);
    const cw = Math.sqrt(Math.max(0, wx * wx + wy * wy + wz * wz - cu * cu));
    t2[t * 3] = lu; t2[t * 3 + 1] = cu; t2[t * 3 + 2] = cw;
    const la = Math.hypot(wx - ux, wy - uy, wz - uz), lc = Math.hypot(wx, wy, wz);
    emax = Math.max(emax, lu, la, lc);
    area[t] = 0.5 * lu * cw;
    rr[t] = area[t] > 0 ? (lu * la * lc / (4 * area[t])) ** 2 : 0;
    tpart[t] = part[tri[t * 3]];
    partArea[tpart[t]] += area[t]; total += area[t];
    for (let k = 0; k < 3; k++) deg[tri[t * 3 + k] + 1]++;
  }
  for (let g = 0; g < nv; g++) deg[g + 1] += deg[g];   // vertex -> triangles (CSR)
  const vt = new Int32Array(nt * 3), fill = deg.slice(0, nv);
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) vt[fill[tri[t * 3 + k]]++] = t;
  // uniform grid over the body-surface vertices
  const G = 16, used = [];
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let g = 0; g < nv; g++) if (deg[g + 1] > deg[g]) {
    used.push(g);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], P[g * 3 + k]); hi[k] = Math.max(hi[k], P[g * 3 + k]); }
  }
  const dims = [0, 1, 2].map((k) => Math.floor((hi[k] - lo[k]) / G) + 1);
  const cellOf = (g) => {
    const x = Math.floor((P[g * 3] - lo[0]) / G), y = Math.floor((P[g * 3 + 1] - lo[1]) / G), z = Math.floor((P[g * 3 + 2] - lo[2]) / G);
    return x + dims[0] * (y + dims[1] * z);
  };
  const start = new Int32Array(dims[0] * dims[1] * dims[2] + 1), items = new Int32Array(used.length);
  for (const g of used) start[cellOf(g) + 1]++;
  for (let k = 0; k + 1 < start.length; k++) start[k + 1] += start[k];
  const cf = start.slice(0, -1);
  for (const g of used) items[cf[cellOf(g)]++] = g;
  Object.assign(bp, { ok: true, nv, P, N, tri, area, t2, rr, emax, tpart, partArea, total, vt, vt0: deg, grid: { G, lo, dims, start, items },
    c0: [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2),
    D: new Float32Array(rows * BP_W).fill(BP_FAR), tp: new Float32Array(nt), partPaint: new Float64Array(NM),
    cst: new Uint32Array(nv), sst: new Uint32Array(nv), tst: new Uint32Array(nt),
    hair: Uint8Array.from(meshes, (m) => /\bhairs?\b/i.test(m.n)) });
  if (bp.tex) gl.deleteTexture(bp.tex);
  bp.tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, bp.tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, BP_W, rows);
  for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
  bpLoad();
  bpUpload(0, nv - 1);
  $('#bpSec').style.display = '';
  bpReadout(true);
}
function bpUpload(g0, g1) {
  const r0 = Math.floor(g0 / BP_W), r1 = Math.floor(g1 / BP_W);
  gl.bindTexture(gl.TEXTURE_2D, bp.tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, BP_W, r1 - r0 + 1, gl.RED, gl.FLOAT, bp.D, r0 * BP_W);
}
// painted part of triangle t: exact area where the linear interpolation of its vertex distances is < 0
// painted part of triangle t, exactly: on the triangle's plane f(x) = |x|^2 + linear (fitted to the vertex values) is
// < 0 inside a disc; the result is the disc-triangle intersection area
function bpTriArea(t) {
  const D = bp.D, A = bp.area[t];
  const f0 = D[bp.tri[t * 3]], f1 = D[bp.tri[t * 3 + 1]], f2 = D[bp.tri[t * 3 + 2]];
  if (f0 <= 0 && f1 <= 0 && f2 <= 0) return A;               // |x|^2 - its interpolant <= 0 on the triangle
  if (Math.min(f0, f1, f2) >= bp.rr[t] || !(A > 0)) return 0;   // ... and >= -R^2 (R = circumradius)
  const bu = bp.t2[t * 3], cu = bp.t2[t * 3 + 1], cw = bp.t2[t * 3 + 2];
  const be = (f1 - bu * bu - f0) / bu, ga = (f2 - cu * cu - cw * cw - f0 - be * cu) / cw;   // f = u^2 + w^2 + be u + ga w + f0
  const mx = -be / 2, my = -ga / 2, R2 = mx * mx + my * my - f0;
  if (R2 <= 0) return 0;
  const a = discTri(-mx, -my, bu - mx, -my, R2) + discTri(bu - mx, -my, cu - mx, cw - my, R2) + discTri(cu - mx, cw - my, -mx, -my, R2);
  return Math.min(A, Math.max(0, a));
}
// signed area of disc (centre 0, radius^2 R2) intersected with triangle (0, p, q)
function discTri(px, py, qx, qy, R2) {
  const sector = (ax, ay, bx, by) => R2 / 2 * Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
  const lp = px * px + py * py, lq = qx * qx + qy * qy;
  if (lp <= R2 && lq <= R2) return (px * qy - py * qx) / 2;
  const dx = qx - px, dy = qy - py, a = dx * dx + dy * dy, b = px * dx + py * dy, disc = b * b - a * (lp - R2);
  if (disc <= 0 || a === 0) return sector(px, py, qx, qy);
  const sq = Math.sqrt(disc), t1 = (-b - sq) / a, t2 = (-b + sq) / a;
  if (t2 <= 0 || t1 >= 1) return sector(px, py, qx, qy);
  const s1 = Math.max(t1, 0), s2 = Math.min(t2, 1);
  const ax = px + s1 * dx, ay = py + s1 * dy, bx = px + s2 * dx, by = py + s2 * dy;
  return sector(px, py, ax, ay) + (ax * by - ay * bx) / 2 + sector(bx, by, qx, qy);
}
// is vertex g visible from the snapshot camera: facing it, and not behind the surface seen at its pixel
function bpVisible(g) {
  const P = bp.P, N = bp.N, e = snap.eye, x = P[g * 3], y = P[g * 3 + 1], z = P[g * 3 + 2];
  const ex = e[0] - x, ey = e[1] - y, ez = e[2] - z;
  if (N[g * 3] * ex + N[g * 3 + 1] * ey + N[g * 3 + 2] * ez <= 0) return false;
  const m = snap.vp, w = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (w <= 0) return false;
  const cx = Math.floor(((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * snap.w);
  const cy = Math.floor((0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * 0.5) * snap.h);
  if (cx < 0 || cy < 0 || cx >= snap.w || cy >= snap.h) return false;
  const o = ((snap.h - 1 - cy) * snap.w + cx) * 4, A = snap.px, B = snap.w * snap.h * 4;
  if ((A[o] | (A[o + 1] << 8)) === 0) return true;   // just past a silhouette: facing the camera, nothing in front
  const ds = (A[B + o + 3] | (A[o + 2] << 8) | (A[o + 3] << 16)) / 16777215 * snap.far;
  return Math.hypot(ex, ey, ez) <= ds + 0.5 + 8 * ds * snap.ray.ty / snap.h;   // tolerance ~4 px of depth
}
// brush segment a -> b: spheres of radius r every <= r/8 along it. Every vertex within r + the longest edge gets its
// exact value (all vertices of every triangle the spheres reach); the nearest sphere of an evenly spaced chain is the one
// nearest to the vertex's projection on the segment.
function bpCapsule(a, b, r, erase, vis = bpVisible) {
  const { P, D, grid, cst } = bp, id = ++bp.capId, r2 = r * r;
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2], L2 = abx * abx + aby * aby + abz * abz;
  const n = Math.max(1, Math.ceil(Math.sqrt(L2) / (r / 8)));
  const m = r + bp.emax, m2 = m * m, { G, lo, dims, start, items } = grid;
  const c0 = [0, 1, 2].map((k) => Math.max(0, Math.floor((Math.min(a[k], b[k]) - m - lo[k]) / G)));
  const c1 = [0, 1, 2].map((k) => Math.min(dims[k] - 1, Math.floor((Math.max(a[k], b[k]) + m - lo[k]) / G)));
  for (let z = c0[2]; z <= c1[2]; z++) for (let y = c0[1]; y <= c1[1]; y++) for (let x = c0[0]; x <= c1[0]; x++) {
    const cell = x + dims[0] * (y + dims[1] * z);
    for (let k = start[cell]; k < start[cell + 1]; k++) {
      const g = items[k];
      if (cst[g] === id) continue;
      cst[g] = id;
      const px = P[g * 3] - a[0], py = P[g * 3 + 1] - a[1], pz = P[g * 3 + 2] - a[2];
      const t = L2 > 0 ? Math.round(Math.min(1, Math.max(0, (px * abx + py * aby + pz * abz) / L2)) * n) / n : 0;
      const dx = px - t * abx, dy = py - t * aby, dz = pz - t * abz, d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= m2) continue;
      let f;
      if (erase) { if (d2 >= r2 || !vis(g)) continue; f = r2 - d2; }   // eraser: only the visible vertices inside it
      else f = d2 < r2 && !vis(g) ? r2 - d2 : d2 - r2;                 // inside the brush but hidden: never painted
      const old = D[g], v = erase ? Math.max(old, f) : Math.min(old, f);
      if (v === old) continue;
      if (bp.sst[g] !== bp.strokeId) { bp.sst[g] = bp.strokeId; bp.stroke.idx.push(g); bp.stroke.old.push(old); }
      D[g] = v; bp.dirty.push(g);
    }
  }
}
function bpFlush() {   // before drawing: painted areas of the touched triangles, texture rows
  const d = bp.dirty;
  if (!d.length) return;
  const id = ++bp.flushId, { vt, vt0, tst, tp } = bp;
  let g0 = Infinity, g1 = -1;
  for (const g of d) {
    if (g < g0) g0 = g; if (g > g1) g1 = g;
    for (let k = vt0[g]; k < vt0[g + 1]; k++) {
      const t = vt[k];
      if (tst[t] === id) continue;
      tst[t] = id;
      const a = bpTriArea(t), delta = a - tp[t];
      if (delta) { tp[t] = a; bp.painted += delta; bp.partPaint[bp.tpart[t]] += delta; }
    }
  }
  d.length = 0;
  bpUpload(g0, g1);
  bpReadout();
}
let bpReadT = 0;
function bpReadout(force) {
  const now = performance.now();
  if (!force && now - bpReadT < 100) { clearTimeout(bpReadout.t); bpReadout.t = setTimeout(() => bpReadout(true), 120); return; }
  bpReadT = now;
  const pct = (a) => (100 * a / bp.total).toFixed(2);
  $('#bpPct').textContent = `${pct(Math.max(0, bp.painted))} %`;
  $('#bpArea').textContent = `${Math.round(Math.max(0, bp.painted) / 100).toLocaleString()} of ${Math.round(bp.total / 100).toLocaleString()} cm²`;
  const top = [...bp.partPaint.keys()].filter((i) => bp.partPaint[i] > 0.5).sort((i, j) => bp.partPaint[j] - bp.partPaint[i]);
  $('#bpParts').innerHTML = top.slice(0, 10).map((i) => `<div title="${pct(bp.partPaint[i])} % TBSA · ` +
    `${Math.round(100 * bp.partPaint[i] / bp.partArea[i])} % of this region painted"><span>${esc(meshes[i].n)}</span>` +
    `<span>${pct(bp.partPaint[i])} % · ${Math.round(100 * bp.partPaint[i] / bp.partArea[i])} %</span></div>`).join('') +
    (top.length > 10 ? `<div><span>+ ${top.length - 10} more regions</span></div>` : '');
  if (top.length) $('#bpParts').insertAdjacentHTML('afterbegin', '<div><span>Region</span><span>% TBSA · % of region</span></div>');
  $('#bpUndo').disabled = !bp.undo.length; $('#bpRedo').disabled = !bp.redo.length; $('#bpClear').disabled = !(bp.painted > 0);
}
function bpBegin() { bp.strokeId++; bp.stroke = { idx: [], old: [] }; bp.last = null; }
function bpEnd() {
  const s = bp.stroke;
  bp.stroke = null; bp.last = null;
  if (!s || !s.idx.length) return;
  bpPush({ idx: Uint32Array.from(s.idx), old: Float32Array.from(s.old) });
}
function bpPush(a) {
  bp.undo.push(a); if (bp.undo.length > 100) bp.undo.shift();
  bp.redo.length = 0;
  bpFlush();
  bp.painted = bp.tp.reduce((s, x) => s + x, 0);   // exact sum (no drift from the running deltas)
  bpReadout(true); bpSave();
}
function bpSwap(from, to) {   // undo / redo: swap the recorded values with the current ones
  const a = from.pop();
  if (!a) return;
  for (let k = 0; k < a.idx.length; k++) { const g = a.idx[k], v = bp.D[g]; bp.D[g] = a.old[k]; a.old[k] = v; bp.dirty.push(g); }
  to.push(a);
  bpFlush(); bpReadout(true); bpSave(); requestRender();
}
function bpClear() {
  const idx = [], old = [];
  for (let g = 0; g < bp.nv; g++) if (bp.D[g] < BP_FAR) { idx.push(g); old.push(bp.D[g]); bp.D[g] = BP_FAR; bp.dirty.push(g); }
  if (idx.length) bpPush({ idx: Uint32Array.from(idx), old: Float32Array.from(old) });
  requestRender();
}
function bpSample(h) {   // one brush sample from the pick snapshot (null = off the body: pen up)
  if (!h || !bp.stroke) { bp.last = null; return; }
  const p = h.point, l = bp.last;
  if (l) {
    const d = Math.hypot(p[0] - l[0], p[1] - l[1], p[2] - l[2]);
    if (d < bp.r * 0.25) return;
    if (d > bp.r * 4 + 20) bp.last = null;   // jumped across a gap: start a new chain
  }
  bpCapsule(bp.last || p, p, bp.r, bp.erase);
  bp.last = p;
  requestRender();
}
function setBpMode(on, erase = bp.erase) {
  on = !!on && bp.ok;
  if (on && paint.on) setPaintMode(false);
  const was = bp.on;
  bp.on = on; bp.erase = erase;
  document.body.classList.toggle('drawing', on || paint.on);
  $('#bpPaint').classList.toggle('on', on && !erase); $('#bpErase').classList.toggle('on', on && erase);
  if (on) $('#drawhint').textContent = (erase ? 'Erasing' : 'Painting') + ' skin · ' + (TOUCH ? 'one finger paints · two fingers rotate / zoom'
    : 'left-drag · right-drag or Space+drag rotate · Ctrl+Z / Ctrl+Shift+Z · Esc to exit');
  else if (!paint.on) $('#drawhint').textContent = '';
  if (!on) $('#bpRing').style.display = 'none';
  if (was !== on) recomputeState();   // hair: not pickable while painting
}
function bpRing(x, y) {   // brush outline under the cursor, sized from the surface depth at that pixel
  const ring = $('#bpRing');
  bp.ringAt = x == null ? null : [x, y];
  if (x == null) { ring.style.display = 'none'; return; }
  if (!snapValid()) { ring.style.display = 'none'; if (!snap.pending && !cam.moving) takeSnap(); return; }
  const h = snapAt(x, y);
  if (!h) { ring.style.display = 'none'; return; }
  const d = Math.hypot(h.point[0] - snap.eye[0], h.point[1] - snap.eye[1], h.point[2] - snap.eye[2]);
  const rp = bp.r / (2 * d * snap.ray.ty / snap.h);
  const o = canvas.getBoundingClientRect();
  Object.assign(ring.style, { display: 'block', left: `${o.left + x - rp}px`, top: `${o.top + y - rp}px`, width: `${2 * rp}px`, height: `${2 * rp}px` });
}
// local save: the touched vertices (D < BP_FAR) as delta-coded indices + float distances, gzip
let bpSaveT = 0;
function bpSave() {
  clearTimeout(bpSaveT);
  bpSaveT = setTimeout(async () => {
    const idx = [];
    for (let g = 0; g < bp.nv; g++) if (bp.D[g] < BP_FAR) idx.push(g);
    const buf = new ArrayBuffer(8 + idx.length * 8), h = new Uint32Array(buf, 0, 2), I = new Uint32Array(buf, 8, idx.length);
    const V = new Float32Array(buf, 8 + idx.length * 4, idx.length);
    h[0] = bp.nv; h[1] = idx.length;
    idx.forEach((g, k) => { I[k] = g - (k ? idx[k - 1] : 0); V[k] = bp.D[g]; });
    try { localStorage.setItem(BP_KEY, b64(await gz(new Uint8Array(buf), 'c'))); } catch (_) { /* storage full / disabled */ }
  }, 400);
}
async function bpLoad() {
  try {
    const s = localStorage.getItem(BP_KEY);
    if (!s) return;
    const u8 = await gz(unb64(s), 'd'), h = new Uint32Array(u8.buffer, 0, 2);
    if (h[0] !== bp.nv) return;   // dataset rebuilt: vertex numbering changed
    const I = new Uint32Array(u8.buffer, 8, h[1]), V = new Float32Array(u8.buffer, 8 + h[1] * 4, h[1]);
    for (let k = 0, g = 0; k < h[1]; k++) { g += I[k]; bp.D[g] = V[k]; bp.dirty.push(g); }
    bpFlush(); bpReadout(true); requestRender();
  } catch (_) { /* corrupt entry: ignore */ }
}
const bpSizeEl = $('#bpSize');
const onBpSize = () => { bp.r = bpSizeOf(+bpSizeEl.value); $('#bpSizeV').textContent = `${Math.round(bp.r * 2)} mm`; };
bpSizeEl.oninput = onBpSize; onBpSize();
$('#bpPaint').onclick = () => setBpMode(!(bp.on && !bp.erase), false);
$('#bpErase').onclick = () => setBpMode(!(bp.on && bp.erase), true);
$('#bpUndo').onclick = () => bpSwap(bp.undo, bp.redo);
$('#bpRedo').onclick = () => bpSwap(bp.redo, bp.undo);
$('#bpClear').onclick = bpClear;

// ------------------------------------------------------------------ trees
const trees = {};
function makeTree(key, nodes, field) {
  const n = nodes.length, kids = Array.from({ length: n }, () => []), roots = [];
  nodes.forEach(([, , p], i) => (p < 0 ? roots.push(i) : kids[p].push(i)));
  for (const k of kids) k.sort((a, b) => nodes[a][1].localeCompare(nodes[b][1]));
  const direct = Array.from({ length: n }, () => []);
  const leafOf = Array.from({ length: NM }, () => []);
  meshes.forEach((m, i) => { for (const x of m[field]) { direct[x].push(i); leafOf[i].push(x); } });
  const memo = new Array(n);
  const meshesOf = (i) => {
    if (memo[i]) return memo[i];
    const s = new Set(direct[i]);
    for (const c of kids[i]) for (const x of meshesOf(c)) s.add(x);
    return (memo[i] = Int32Array.from(s).sort());
  };
  const byFma = new Map(nodes.map((x, i) => [x[0], i]));
  const ancestors = (i) => { const out = []; while (i >= 0) { out.push(i); i = nodes[i][2]; } return out.reverse(); };
  trees[key] = { key, nodes, kids, roots, meshesOf, leafOf, byFma, ancestors, open: new Set(roots) };
}

// ------------------------------------------------------------------ sidebar (navigation)
let tab = 'systems', treeKey = '', query = '';
let TREES = [];   // [{key, label, field, skip, nodes}] from meta
const list = $('#list');
function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function renderList() {
  syncPeel();
  $('#treeKind').style.display = tab === 'tree' && !query && TREES.length > 1 ? '' : 'none';
  $('#treeKind').textContent = (TREES.find((t) => t.key === treeKey) || {}).label || '';
  if (query) return renderSearch();
  if (tab === 'systems') return renderSystems();
  return renderTree(trees[treeKey]);
}
const MODE_LABEL = { 1: 'Solid', 2: 'Ghost', 0: 'Off' };
const MODE_CLASS = { 1: '', 2: 'ghost', 0: 'off' };
function renderSystems() {
  const counts = new Array(cats.length).fill(0);
  meshes.forEach((m) => { counts[m.k]++; });
  let h = '';
  cats.forEach((c, k) => {
    if (!counts[k]) return;
    const col = c.color.map((x) => Math.round(x * 255)).join(',');
    const s = sel && sel.kind === 'cat' && sel.cat === k ? ' sel' : '';
    h += `<div class="row${s}${catMode[k] ? '' : ' dim'}" data-cat="${k}"><span class="dot" style="background:rgb(${col})"></span>` +
      `<span class="name">${esc(c.label)}</span><span class="cnt">${counts[k]}</span>` +
      `<span class="vis ${MODE_CLASS[catMode[k]]}" data-vis="${k}" title="Click: Solid → Ghost → Off">${MODE_LABEL[catMode[k]]}</span></div>`;
  });
  list.innerHTML = h;
}
function renderTree(T) {
  let h = '';
  const selNode = !sel || sel.kind !== 'node' ? -1
    : sel.tree === T.key ? sel.node : (T.byFma.get(trees[sel.tree].nodes[sel.node][0]) ?? -1);
  const selLeaf = sel && sel.kind === 'mesh' ? new Set(T.leafOf[sel.mesh]) : null;
  const walk = (i, d) => {
    const cnt = T.meshesOf(i).length;
    if (!cnt) return;
    const hasKids = T.kids[i].some((c) => T.meshesOf(c).length);
    const open = T.open.has(i);
    const s = i === selNode || (selLeaf && selLeaf.has(i)) ? ' sel' : '';
    h += `<div class="row${s}" data-node="${i}" style="padding-left:${6 + d * 12}px">` +
      `<span class="caret" data-tog="${i}">${hasKids ? (open ? '▼' : '▶') : ''}</span>` +
      `<span class="name" title="${esc(T.nodes[i][1])} · ${T.nodes[i][0]}">${esc(T.nodes[i][1])}</span>` +
      `<span class="cnt">${cnt}</span></div>`;
    if (open) for (const c of T.kids[i]) walk(c, d + 1);
  };
  for (const r of T.roots) walk(r, 0);
  list.innerHTML = h;
  const s = list.querySelector('.row.sel');
  if (s) s.scrollIntoView({ block: 'nearest' });
}
function revealInTree() {
  if (tab !== 'tree' || query) return;
  const T = trees[treeKey];
  let nodes = [];
  if (sel.kind === 'node') {
    const n = sel.tree === T.key ? sel.node : T.byFma.get(trees[sel.tree].nodes[sel.node][0]);
    if (n !== undefined) nodes = [n];
  } else if (sel.kind === 'mesh') nodes = T.leafOf[sel.mesh];
  for (const n of nodes) for (const a of T.ancestors(n).slice(0, -1)) T.open.add(a);
}
let searchIdx = [];
function buildSearch() {
  const seen = new Set();   // one entry per part set: the same parts under another name / tree add nothing
  for (const { key } of TREES) {
    const T = trees[key];
    T.nodes.forEach(([, name], i) => {
      const ids = T.meshesOf(i);
      if (!ids.length) return;
      const k = ids.length === 1 ? ids[0] : ids.join(',');
      if (seen.has(k)) return;
      seen.add(k);
      const a = T.ancestors(i), sys = a.length > 2 ? T.nodes[a[1]][1] : '';   // system (first level under the root)
      searchIdx.push({ name, lname: name.toLowerCase(), ctx: ids.length > 1 && sys !== name ? sys : '', tree: key, node: i, n: ids.length });
    });
  }
}
function renderSearch() {
  const toks = query.toLowerCase().split(/\s+/).filter(Boolean);
  const res = [];
  for (const e of searchIdx) {
    if (toks.every((t) => e.lname.includes(t))) res.push([(e.lname.startsWith(toks[0]) ? 0 : 1000) + e.lname.length, e]);
  }
  res.sort((a, b) => a[0] - b[0]);
  let h = res.length ? '' : '<div class="row dim"><span class="name">No matches</span></div>';
  for (const [, e] of res.slice(0, 200)) {
    h += `<div class="row" data-stree="${e.tree}" data-snode="${e.node}"><span class="name">${esc(e.name)}${e.ctx ? ` <span class="ctx">${esc(e.ctx)}</span>` : ''}</span><span class="cnt">${e.n}</span></div>`;
  }
  list.innerHTML = h;
}
list.addEventListener('click', (e) => {
  const vis = e.target.closest('[data-vis]');
  if (vis) {
    const k = +vis.dataset.vis;
    catMode[k] = { 1: 2, 2: 0, 0: 1 }[catMode[k]];
    recomputeState(); renderList();
    return;
  }
  const tog = e.target.closest('[data-tog]');
  if (tog && tog.textContent) {
    const T = trees[treeKey], i = +tog.dataset.tog;
    T.open.has(i) ? T.open.delete(i) : T.open.add(i);
    renderList();
    return;
  }
  const row = e.target.closest('.row');
  if (!row) return;
  if (row.dataset.cat) selectCat(+row.dataset.cat, { reveal: false });
  else if (row.dataset.node) selectNode(treeKey, +row.dataset.node, { reveal: false, xray: true });
  else if (row.dataset.snode) selectNode(row.dataset.stree, +row.dataset.snode, { focus: true, xray: true });
  if (NARROW.matches) setPanels(false, true);
});
list.addEventListener('dblclick', (e) => {
  const row = e.target.closest('.row');
  if (!row || e.target.closest('[data-vis],[data-tog]')) return;
  if (sel) focusIds(sel.ids);
});
list.addEventListener('mouseover', (e) => {
  const row = e.target.closest('.row');
  let ids = null;
  if (row && row.dataset.node) ids = new Set(trees[treeKey].meshesOf(+row.dataset.node));
  else if (row && row.dataset.snode) ids = new Set(trees[row.dataset.stree].meshesOf(+row.dataset.snode));
  setHover(ids);
});
list.addEventListener('mouseleave', () => setHover(null));
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.addEventListener('click', () => {
  tab = b.dataset.tab;
  document.querySelectorAll('#tabs [data-tab]').forEach((x) => x.classList.toggle('on', x === b));
  if (sel) revealInTree();
  renderList();
}));
$('#treeKind').addEventListener('click', () => {
  treeKey = TREES[(TREES.findIndex((t) => t.key === treeKey) + 1) % TREES.length].key;
  if (sel) revealInTree();
  renderList();
});
const searchEl = $('#search');
searchEl.addEventListener('input', () => { query = searchEl.value.trim(); renderList(); });

// ------------------------------------------------------------------ inspector
function crumbsFor() {
  if (sel.kind === 'node') return { T: trees[sel.tree], chain: trees[sel.tree].ancestors(sel.node).slice(0, -1) };
  if (sel.kind === 'mesh') {
    for (const { key } of TREES) {
      const T = trees[key], leaves = T.leafOf[sel.mesh];
      if (leaves.length) {
        const chain = T.ancestors(leaves[0]);
        if (T.meshesOf(chain[chain.length - 1]).length === 1) chain.pop();
        return { T, chain };
      }
    }
  }
  return null;
}
function showInfo() {
  $('#noSel').style.display = sel ? 'none' : '';
  $('#hasSel').style.display = sel ? '' : 'none';
  updatePaintUI();
  if (!sel) return;
  $('#iname').textContent = sel.name;
  let nh = 0;
  for (const i of sel.ids) nh += hiddenMesh[i];
  $('#ihid').style.display = nh ? '' : 'none';
  if (nh) $('#ihidMsg').textContent = (nh === sel.ids.length ? 'Hidden' : `${nh} of ${sel.ids.length} parts hidden`) + ' · shown while selected';
  let meta = '';
  if (sel.kind === 'mesh') {
    const m = meshes[sel.mesh];
    meta = `${cats[m.k].label} · ${m.c}${m.mir ? ' · ⇋ mirrored copy of the other side (not modelled in the source)' : ''} · ${m.fj.join(', ')}`;
  } else if (sel.kind === 'node') {
    const key = trees[sel.tree].nodes[sel.node][0];
    meta = `${key.startsWith('sys ') ? 'System' : key} · ${sel.ids.length} part${sel.ids.length > 1 ? 's' : ''}`;
  } else meta = `${sel.ids.length} parts`;
  $('#imeta').textContent = meta;
  const cr = $('#icrumbs');
  cr.innerHTML = '';
  const c = crumbsFor();
  if (c) {
    const skip = TREES.find((t) => t.key === c.T.key).skip || 0;
    c.chain.slice(skip).forEach((n, j) => {
      if (j) cr.appendChild(document.createTextNode(' › '));
      const a = document.createElement('a');
      a.textContent = c.T.nodes[n][1];
      a.title = `${c.T.nodes[n][0]} · ${c.T.meshesOf(n).length} parts`;
      a.onclick = () => selectNode(c.T.key, n, { xray });
      a.onmouseenter = () => setHover(new Set(c.T.meshesOf(n)));
      a.onmouseleave = () => setHover(null);
      cr.appendChild(a);
    });
  }
  $('#aIso').classList.toggle('on', !!isoEntryFor(sel));
  $('#aXray').classList.toggle('on', xray);
  renderContains();
  renderAbout();
}
// Structure descriptions (datasets that ship them, e.g. Z-Anatomy): the structure's own text, its landmark outline
// ("<name>-labels") and texts of its features ("... of <name>"), each a collapsible entry. Fetched on first use.
let DESC = null, descLoading = false;
function renderAbout() {
  const box = $('#aboutWrap');
  const url = META && META.dataset && META.dataset.desc;
  if (!url || !sel) { box.style.display = 'none'; return; }
  if (!DESC) {
    box.style.display = 'none';
    if (!descLoading) {
      descLoading = true;
      fetch(DS.dir + url).then((r) => r.json()).then((d) => { DESC = d; renderAbout(); }).catch(() => { DESC = {}; });
    }
    return;
  }
  const dk = sel.kind === 'mesh' && meshes[sel.mesh].d;   // label differs from the Z-Anatomy object the text is filed under
  // texts are filed under unsided names ("parietal bone"); FMA labels name the side ("Left parietal bone")
  const name = dk || sel.name.toLowerCase().replace(/\((left|right)\)|⇋|\b(left|right)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const items = [];
  if (DESC[name]) items.push([name[0].toUpperCase() + name.slice(1), DESC[name], true]);
  if (DESC[name + '-labels']) items.push(['Landmarks', DESC[name + '-labels'], false]);
  const rx = new RegExp(`\\b(of|of the) ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  for (const k of Object.keys(DESC)) if (k !== name && !k.endsWith('-labels') && rx.test(k)) items.push([k[0].toUpperCase() + k.slice(1), DESC[k], false]);
  box.style.display = items.length ? '' : 'none';
  $('#aboutN').textContent = items.length;
  $('#iabout').innerHTML = items.slice(0, 40).map(([t, body, open]) =>
    `<details${open ? ' open' : ''}><summary>${esc(t)}</summary><div class="txt">${esc(body.replace(/^[A-Z0-9 ,()'\[\]-]+\n+/, ''))}</div></details>`).join('');
}
// What the selected structure is made of: its children in the hierarchy (single-child chains collapsed).
function containsOf() {
  if (!sel) return null;
  let T = null, node = -1;
  if (sel.kind === 'node') { T = trees[sel.tree]; node = sel.node; }
  else if (sel.kind === 'mesh') {
    for (const { key } of TREES) { const L = trees[key].leafOf[sel.mesh]; if (L.length) { T = trees[key]; node = L[0]; break; } }
  }
  if (!T) return null;
  let kids = T.kids[node].filter((c) => T.meshesOf(c).length);
  while (kids.length === 1 && T.meshesOf(kids[0]).length === T.meshesOf(node).length) {
    node = kids[0];
    kids = T.kids[node].filter((c) => T.meshesOf(c).length);
  }
  return kids.length ? { T, node, kids } : null;
}
function renderContains() {
  const c = containsOf(), box = $('#icontains');
  $('#containsWrap').style.display = c ? '' : 'none';
  if (!c) { box.innerHTML = ''; return; }
  $('#containsN').textContent = c.kids.length;
  box.innerHTML = c.kids.slice(0, 300).map((k) => `<div class="row" data-cnode="${k}"><span class="name">${esc(c.T.nodes[k][1])}</span>` +
    `<span class="cnt">${c.T.meshesOf(k).length}</span></div>`).join('');
  box.dataset.tree = c.T.key;
}
$('#icontains').addEventListener('click', (e) => {
  const r = e.target.closest('[data-cnode]');
  if (r) selectNode($('#icontains').dataset.tree, +r.dataset.cnode, { xray: true });
});
$('#icontains').addEventListener('dblclick', () => sel && focusIds(sel.ids));
$('#icontains').addEventListener('mouseover', (e) => {
  const r = e.target.closest('[data-cnode]');
  setPreview(r ? new Set(trees[$('#icontains').dataset.tree].meshesOf(+r.dataset.cnode)) : null);
});
$('#icontains').addEventListener('mouseleave', () => setPreview(null));
function selectTreeNode(T, n, opts) {   // a node that is one part selects the part itself
  const m = T.meshesOf(n);
  if (m.length === 1 && T.leafOf[m[0]].includes(n)) selectMesh(m[0], opts); else selectNode(T.key, n, opts);
}
function selectFirstChild() {
  const c = containsOf();
  if (c) selectTreeNode(c.T, c.kids[0], { xray: true });
}
function selectSibling(dir) {   // ← / →: previous / next item at the same tree level (wraps), alphabetical
  if (!sel) return;
  const T = trees[treeKey];
  const node = sel.kind === 'node' && sel.tree === T.key ? sel.node : sel.kind === 'mesh' ? T.leafOf[sel.mesh][0] : undefined;
  if (node === undefined) return;
  const p = T.nodes[node][2];
  const sib = (p < 0 ? T.roots : T.kids[p]).filter((c) => T.meshesOf(c).length);
  const j = sib.indexOf(node);
  if (j < 0 || sib.length < 2) return;
  selectTreeNode(T, sib[(j + dir + sib.length) % sib.length], { xray });
}
function selectParent() {
  if (!sel) return;
  const c = crumbsFor();
  if (!c) return;
  for (let j = c.chain.length - 1; j >= 0; j--) {
    const n = c.chain[j];
    if (c.T.meshesOf(n).length > sel.ids.length) { selectNode(c.T.key, n, { xray }); return; }
  }
}
// Hidden parts: each Hide is an entry that can be shown again (toast Undo, Hidden list, Shift+H for the last one).
const hiddenList = [];
function hideSel() {
  if (!sel) return;
  const e = { s: sel, name: sel.name, ids: [...sel.ids] };
  hiddenList.push(e);
  for (const i of e.ids) hiddenMesh[i] = 1;
  select(null);
  renderHidden();
  toast(`Hidden: ${e.name}`, 'Undo', () => unhide(e));
}
function syncHidden() {
  hiddenMesh.fill(0);
  for (const h of hiddenList) for (const i of h.ids) hiddenMesh[i] = 1;
}
function unhide(e, reselect = true) {
  const k = hiddenList.indexOf(e);
  if (k < 0) return;
  hiddenList.splice(k, 1);
  syncHidden();
  renderHidden();
  if (reselect) select(e.s); else recomputeState();
}
// Isolate = hide everything else, as one Hidden entry ("All but X"): it outlasts the selection (click off / select
// something else and the rest stays hidden) and is undone like any hide (toast Undo, Hidden list, Shift+H, Isolate
// again on the same selection, A). X-ray stays a view of the current selection only.
function isoEntryFor(s) {
  if (!s) return null;
  for (let k = hiddenList.length - 1; k >= 0; k--) if (hiddenList[k].iso && sameSel(hiddenList[k].s, s)) return hiddenList[k];
  return null;
}
function isolateSel() {
  if (!sel) return;
  const cur = isoEntryFor(sel);
  if (cur) { unhide(cur); return; }
  takeOutOfHidden(sel);   // isolate = show only these: a hidden selection is shown for good
  syncHidden();
  const inSel = new Uint8Array(NM);
  for (const i of sel.ids) inSel[i] = 1;
  const ids = [];
  for (let i = 0; i < NM; i++) if (!inSel[i] && !hiddenMesh[i]) ids.push(i);
  if (!ids.length) return;
  const e = { s: sel, name: `All but ${sel.name}`, ids, iso: true };
  hiddenList.push(e);
  for (const i of ids) hiddenMesh[i] = 1;
  xray = false;
  recomputeState(); showInfo(); renderHidden();
  toast(`Isolated: ${sel.name}`, 'Undo', () => unhide(e));
}
function unhideSel() {   // take just the selected parts out of every Hidden entry (an isolate keeps hiding the rest)
  if (!sel) return;
  takeOutOfHidden(sel);
  syncHidden(); renderHidden(); recomputeState(); showInfo();
}
function takeOutOfHidden(s) {
  const inSel = new Uint8Array(NM);
  for (const i of s.ids) inSel[i] = 1;
  for (const h of hiddenList) {
    const n = h.ids.length;
    h.ids = h.ids.filter((i) => !inSel[i]);
    if (h.iso && h.ids.length < n) h.name += `, ${s.name}`;
  }
  for (let k = hiddenList.length - 1; k >= 0; k--) if (!hiddenList[k].ids.length) hiddenList.splice(k, 1);
}
function unhideAll() { hiddenList.length = 0; syncHidden(); renderHidden(); recomputeState(); }
function renderHidden() {
  if (sel) showInfo();   // hidden state of the selection
  $('#hiddenSec').style.display = hiddenList.length ? '' : 'none';
  $('#hiddenList').innerHTML = hiddenList.map((h, i) => `<div class="row" data-hid="${i}"><span class="name">${esc(h.name)}</span>` +
    `<span class="show">Show</span></div>`).join('');
}
$('#hiddenList').addEventListener('click', (e) => {
  const r = e.target.closest('[data-hid]');
  if (r) unhide(hiddenList[+r.dataset.hid]);
});
$('#hShowAll').onclick = unhideAll;
$('#ihidBtn').onclick = unhideSel;
let toastTimer = 0;
function toast(msg, action, fn) {
  const t = $('#toast');
  $('#toastMsg').textContent = msg;
  const b = $('#toastBtn');
  b.textContent = action || '';
  b.style.display = action ? '' : 'none';
  b.onclick = () => { t.classList.remove('show'); fn && fn(); };
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 5000);
}
function showAll() {
  hiddenList.length = 0; renderHidden();
  hiddenMesh.fill(0); xray = false;
  cats.forEach((c, k) => (catMode[k] = c.off ?? c.key === 'skin' ? 0 : 1));
  recomputeState(); showInfo(); renderList();
}
$('#aFocus').onclick = () => sel && focusIds(sel.ids);
$('#aIso').onclick = isolateSel;
$('#aXray').onclick = () => { xray = !xray; recomputeState(); showInfo(); };
$('#aHide').onclick = hideSel;
$('#aClear').onclick = () => select(null);
$('#nBack').onclick = () => navGo(-1);
$('#nFwd').onclick = () => navGo(1);
$('#nHome').onclick = () => resetView();
$('#nFocus').onclick = focusSubject;
// collapsible sidebars (remembered). Narrow screens: the left panel is a drawer over the view (not remembered) and
// the right one a bottom sheet with three heights (CSS): peek (name + actions), half, full.
const NARROW = matchMedia('(max-width: 900px)');
const hist = [];   // back-gesture entries (see histSync)
let histSkip = 0, histClosing = false;
const LAND = matchMedia('(max-width: 900px) and (orientation: landscape) and (max-height: 520px)');   // phone on its side: sheet = side panel
let sheet = 0;
function setSheet(s) {
  sheet = s;
  histSync('sheet', s > 0 && !LAND.matches);
  document.body.classList.toggle('sheet-half', s === 1);
  document.body.classList.toggle('sheet-full', s === 2);
  if (!s) $('#insp').scrollTop = 0;
  if (META) requestRender();
}
function setPanels(left, right) {
  const b = document.body.classList;
  if (NARROW.matches) {
    b.remove('hide-left', 'hide-right');
    b.toggle('side-open', left);
    $('#tRight').classList.remove('on');
    histSync('drawer', left);
    return;
  }
  b.remove('side-open');
  b.toggle('hide-left', !left);
  b.toggle('hide-right', !right);
  $('#tLeft').classList.toggle('on', !left);
  $('#tRight').classList.toggle('on', !right);
  try { localStorage.setItem('anatomy-panels', JSON.stringify([left, right])); } catch (_) { /* storage disabled */ }
  if (META) requestRender();
}
const panelsOpen = () => NARROW.matches ? [document.body.classList.contains('side-open'), true]
  : [!document.body.classList.contains('hide-left'), !document.body.classList.contains('hide-right')];
$('#tLeft').onclick = () => { const [l, r] = panelsOpen(); setPanels(!l, r); };
$('#tRight').onclick = () => { if (NARROW.matches) return setSheet(sheet ? 0 : 1); const [l, r] = panelsOpen(); setPanels(l, !r); };
$('#scrim').onclick = () => setPanels(false, true);
function initPanels() {
  if (NARROW.matches) return setPanels(false, true);
  try { const p = JSON.parse(localStorage.getItem('anatomy-panels') || '[true,true]'); setPanels(p[0] !== false, p[1] !== false); } catch (_) { setPanels(true, true); }
}
initPanels();
NARROW.addEventListener('change', initPanels);
const onLand = () => setSheet(LAND.matches ? 1 : 0);
if (LAND.matches) onLand();
LAND.addEventListener('change', onLand);
{ // sheet handle: drag to resize, release snaps to the nearest height; tap toggles peek / half
  const g = $('#grab'), insp = $('#insp');
  let d = null;
  g.addEventListener('pointerdown', (e) => {
    try { g.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
    d = { y: e.clientY, h: insp.offsetHeight, moved: false };
    insp.style.transition = 'none';
  });
  g.addEventListener('pointermove', (e) => {
    if (!d) return;
    const dy = d.y - e.clientY;
    if (Math.abs(dy) > 6) d.moved = true;
    if (d.moved) insp.style.height = `${Math.max(60, Math.min(innerHeight - 40, d.h + dy))}px`;
  });
  const end = () => {
    if (!d) return;
    const h = insp.offsetHeight, snaps = [112, 0.48 * innerHeight, innerHeight - 64];
    insp.style.transition = insp.style.height = '';
    setSheet(!d.moved ? (sheet ? 0 : 1) : snaps.reduce((k, v, i) => (Math.abs(v - h) < Math.abs(snaps[k] - h) ? i : k), 0));
    d = null;
  };
  g.addEventListener('pointerup', end);
  g.addEventListener('pointercancel', end);
}
document.querySelectorAll('#insp [data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
$('#bAll').onclick = showAll;
// Peel: outermost layer shown; the layers outside it are hidden (by system, outside -> in). The slider follows the
// system toggles: it sits at the outermost layer that has a visible system.
const PEEL = [['Skin', ['regions']], ['Muscles', ['muscular', 'attach']], ['Vessels, nerves', ['arterial', 'venous', 'nerves']],
  ['Organs', ['cardiac', 'respiratory', 'digestive', 'urogenital', 'glands', 'sense', 'cns']], ['Joints', ['joints']], ['Bones', []]];
let peelCats = [];   // per layer: category indices of this dataset
function setPeel(p) {
  peelCats.forEach((ks, j) => ks.forEach((k) => (catMode[k] = j < p ? 0 : 1)));
  recomputeState(); renderList();
}
function syncPeel() {
  if (!peelCats.length) return;
  let p = peelCats.findIndex((ks) => ks.some((k) => catMode[k]));
  if (p < 0) p = peelCats.length - 1;
  $('#peel').value = p; $('#peelV').textContent = PEEL[p][0];
}
$('#peel').oninput = () => setPeel(+$('#peel').value);
$('#clipAxis').addEventListener('click', (e) => {
  const b = e.target.closest('[data-clip]');
  if (b) setClip(b.dataset.clip === 'off' ? { on: false } : { on: true, mode: b.dataset.clip });
});
$('#clipFlip').onclick = () => setClip({ flip: !clip.flip });
$('#clipPos').oninput = () => setClip({ pos: +$('#clipPos').value / 1000 });
$('#explode').oninput = () => {
  const v = +$('#explode').value;
  $('#explodeV').textContent = `${v}%`;
  const b = shownBox(true);
  setExplode(v / 100, [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]);
  focusBox(shownBox());   // keep what is shown in view as it spreads / gathers
};

// View state (camera, selection, hidden, systems, x-ray, explode): kept in sessionStorage when the GPU context is lost
// (mobile browsers drop it in the background, drivers reset), then the page reloads and restores it. The data comes
// back from the offline cache.
function viewState() {
  return { cam: camPose(), sel, xray, catMode: catMode.slice(), hidden: hiddenList, explode: [explode.k, explode.c],
    clip: { on: clip.on, mode: clip.mode, pos: clip.pos, flip: clip.flip, n: clip.n } };
}
function applyViewState(v) {
  v.catMode.forEach((m, k) => (catMode[k] = m));
  hiddenList.push(...v.hidden); syncHidden(); renderHidden();
  navRestoring = true; select(v.sel, { reveal: false }); navRestoring = false;
  xray = v.xray;
  if (v.explode[0]) {
    $('#explode').value = Math.round(v.explode[0] * 100); $('#explodeV').textContent = `${$('#explode').value}%`;
    setExplode(...v.explode);
  }
  if (v.clip.on) setClip(v.clip);
  Object.assign(cam.g, v.cam); Object.assign(cam, { target: v.cam.target.slice(), dist: v.cam.dist, yaw: v.cam.yaw, pitch: v.cam.pitch });
  recomputeState(); showInfo(); renderList();
}
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  const now = Date.now(), recent = JSON.parse(sessionStorage.getItem('anatomy-reloads') || '[]').filter((t) => now - t < 60000);
  if (recent.length >= 2) fatal('The graphics context keeps getting lost (GPU driver or memory). Reload the page to try again.');
  try {
    sessionStorage.setItem('anatomy-reloads', JSON.stringify([...recent, now]));
    if (META) sessionStorage.setItem('anatomy-view', JSON.stringify(viewState()));
  } catch (_) { /* storage full / disabled: reload without the view */ }
  location.reload();
});

// Narrow screens: the phone's back gesture closes the drawer, then the expanded sheet, then the selection. Each one
// that opens pushes a history entry; closing it from the UI consumes that entry again.
function histSync(name, open) {
  if (!NARROW.matches || histClosing) return;
  const k = hist.lastIndexOf(name);
  if (open && k < 0) { hist.push(name); history.pushState({ av: hist.length }, ''); }
  else if (!open && k >= 0) {
    hist.splice(k, 1);
    if (k === hist.length) { histSkip++; history.back(); }   // was the newest entry: drop it (else it stays as a no-op)
  }
}
window.addEventListener('popstate', () => {
  if (histSkip) { histSkip--; return; }
  const name = hist.pop();
  histClosing = true;
  if (name === 'drawer') setPanels(false, true);
  else if (name === 'sheet') setSheet(0);
  else if (name === 'sel') select(null);
  histClosing = false;
});

// long press (touch): select the part under the finger and offer its actions
const ctxm = $('#ctxm');
function longPress(x, y, px, py) {
  if (drag) drag.moved = true;   // not a tap
  pick(x, y).then((r) => {
    if (!r) return;
    if (!selMask[r.id]) selectMesh(r.id);
    if (navigator.vibrate) navigator.vibrate(10);
    $('#ctxUnhide').hidden = !$('#ihid').offsetParent;
    ctxm.style.display = 'flex';
    ctxm.style.left = `${Math.min(px, innerWidth - ctxm.offsetWidth - 8)}px`;
    ctxm.style.top = `${Math.max(8, Math.min(py - ctxm.offsetHeight - 16, innerHeight - ctxm.offsetHeight - 8))}px`;
  });
}
ctxm.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b) $('#' + b.dataset.a).click(); ctxm.style.display = 'none'; });
document.addEventListener('pointerdown', (e) => { if (!ctxm.contains(e.target)) ctxm.style.display = 'none'; }, true);

if (document.fullscreenEnabled) {
  $('#tFull').hidden = false;
  $('#tFull').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
  document.addEventListener('fullscreenchange', () => { $('#tFull').classList.toggle('on', !!document.fullscreenElement); requestRender(); });
}
// theme: CSS variables drive the UI; the canvas background follows --bg
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  const hex = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  const n = parseInt(hex.slice(1), 16);
  themeBg = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  if (META) requestRender();
}
function toggleTheme() {
  const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  try { localStorage.setItem('anatomy-theme', t); } catch (_) { /* storage disabled */ }
  applyTheme(t);
}
$('#theme').onclick = toggleTheme;
$('#dataset').innerHTML = DATASETS.map((d) => `<option value="${d.id}"${d.id === DS.id ? ' selected' : ''}>${d.label}</option>`).join('');
$('#dataset').onchange = (e) => {
  try { localStorage.setItem('anatomy-ds', e.target.value); } catch (_) { /* storage disabled */ }
  const u = new URL(location.href); u.searchParams.set('ds', e.target.value); location.href = u.href;
};
applyTheme(document.documentElement.dataset.theme || 'dark');
$('#bReset').onclick = resetView;
$('#oAO').onchange = (e) => { aoOn = e.target.checked; requestRender(); };
$('#oLod').onchange = (e) => { lodOn = e.target.checked; requestRender(); };
$('#oDyn').onchange = (e) => { dynRes = e.target.checked; };
// draw controls
$('#dColors').innerHTML = PAINT_COLORS.map((c) => `<button data-col="${c}" style="background:${c}" title="${c}"></button>`).join('') +
  '<label class="custom" title="Custom colour"><input type="color" id="dCustom" value="#8a5cf6"></label>';
$('#dColors').addEventListener('click', (e) => {
  const b = e.target.closest('[data-col]');
  if (!b) return;
  paint.color = b.dataset.col;
  document.querySelectorAll('#dColors button').forEach((x) => x.classList.toggle('on', x === b));
  customEl.parentElement.classList.remove('on');
  if (sel && !paint.on) setPaintMode(true, false);
  else if (paint.erase) setPaintMode(true, false);
});
$('#dColors button').classList.add('on');
const sizeEl = $('#dSize');
const onSize = () => { paint.size = sizeOf(+sizeEl.value); $('#dSizeV').textContent = `${paint.size < 2 ? paint.size.toFixed(1) : Math.round(paint.size)} mm`; };
sizeEl.oninput = onSize; onSize();
$('#dToggle').onclick = () => setPaintMode(!(paint.on && !paint.erase), false);
$('#dErase').onclick = () => setPaintMode(!(paint.on && paint.erase), true);
$('#dUndo').onclick = undoPaint;
$('#dSave').onclick = () => exportPaint();
const fileEl = $('#dFile');
$('#dLoad').onclick = () => fileEl.click();
const loadFile = async (f) => {
  try {
    const r = await importPaint(new Uint8Array(await f.arrayBuffer()));
    if (r.missing) console.warn(`${r.missing} points refer to parts not in this dataset`);
  } catch (e) { alert('Could not load drawing: ' + e.message); }
};
fileEl.onchange = () => { if (fileEl.files[0]) loadFile(fileEl.files[0]); fileEl.value = ''; };
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files[0];
  if (f && /\.apaint$/i.test(f.name)) loadFile(f);
});
$('#dClear').onclick = () => {
  if (!paint.strokes.length) return;
  commitAct({ type: 'del', strokes: paint.strokes.slice() });
  paint.strokes = []; afterPaintEdit();
};
$('#dRedo').onclick = redoPaint;
document.querySelectorAll('#dStyle [data-style]').forEach((b) => (b.onclick = () => {
  paint.style = b.dataset.style;
  document.querySelectorAll('#dStyle [data-style]').forEach((x) => x.classList.toggle('on', x === b));
  if (sel && (!paint.on || paint.erase)) setPaintMode(true, false);
}));
const alphaEl = $('#dAlpha');
const onAlpha = () => { paint.alpha = +alphaEl.value / 100; $('#dAlphaV').textContent = `${alphaEl.value}%`; };
alphaEl.oninput = onAlpha; onAlpha();
const customEl = $('#dCustom');
customEl.oninput = () => {
  paint.color = customEl.value;
  customEl.parentElement.style.background = customEl.value;
  document.querySelectorAll('#dColors button').forEach((x) => x.classList.remove('on'));
  customEl.parentElement.classList.add('on');
  if (sel && (!paint.on || paint.erase)) setPaintMode(true, false);
};

// Mini bar (narrow screens, drawing / painting with the panels closed): stand-ins for the panel controls. Buttons click
// their target (data-p), ranges drive it; on / disabled / value / text (data-t) are copied back when the targets change.
{
  const mini = $('#mini');
  $('#miniCols').innerHTML = PAINT_COLORS.map((c) => `<button data-p='#dColors [data-col="${c}"]' style="background:${c}"></button>`).join('');
  const all = mini.querySelectorAll('[data-p], [data-t]');
  const sync = () => {
    mini.dataset.m = bp.on ? 'bp' : 'draw';
    for (const el of all) {
      const t = $(el.dataset.p || el.dataset.t);
      if (el.dataset.t) el.textContent = t.textContent;
      else if (el.type === 'range') Object.assign(el, { min: t.min, max: t.max, value: t.value });
      else { el.classList.toggle('on', t.classList.contains('on')); el.disabled = t.disabled; }
    }
  };
  const obs = new MutationObserver(() => { if (!sync.q) sync.q = requestAnimationFrame(() => { sync.q = 0; sync(); }); });
  for (const el of all) obs.observe($(el.dataset.p || el.dataset.t), { attributes: true, childList: true, characterData: true, subtree: true });
  mini.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.a === 'done') { setBpMode(false); setPaintMode(false); }
    else if (b.dataset.a === 'fold') mini.classList.toggle('folded');
    else $(b.dataset.p).click();
  };
  mini.oninput = (e) => { const t = $(e.target.dataset.p); t.value = e.target.value; t.dispatchEvent(new Event('input')); };
  sync();
}
// ------------------------------------------------------------------ input (canvas-local coordinates)
// Touch: one finger rotates (paints in draw / paint mode), two fingers pan + pinch-zoom (rotate + zoom while painting),
// tap selects, double-tap focuses. A touch stroke starts after a short hold or move, so a second finger landing
// right after the first never leaves a dab.
const pointers = new Map();
let drag = null, lastPinch = null, lastTap = null, lastPointerType = 'mouse';
const tip = $('#tip');
const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.focus();
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* synthetic / already released pointer */ }
  const [x, y] = local(e);
  pointers.set(e.pointerId, { x, y });
  lastPointerType = e.pointerType;
  const touch = e.pointerType === 'touch';
  const rotKey = spaceDown || e.altKey;   // hold Space / Alt to rotate with the left button while drawing
  const painting = (paint.on || bp.on) && e.button === 0 && !e.shiftKey && !rotKey && pointers.size === 1;
  // in paint mode: left paints, right rotates, middle/shift pans; otherwise left rotates, right/middle/shift pans
  const pan = e.button === 1 || e.shiftKey || (!paint.on && !bp.on && e.button === 2);
  if (pointers.size > 1 && drag) { drag.pend = false; drag.moved = true; clearTimeout(drag.lp); return; }
  drag = { x, y, x0: x, y0: y, t: performance.now(), btn: e.button, pan, painting: painting && !touch,
    pend: painting && touch, slop: touch ? 10 : 4, moved: false };
  lastPinch = null;
  if (drag.painting) beginStroke(x, y);
  else if (touch && !paint.on && !bp.on) drag.lp = setTimeout(() => longPress(x, y, e.clientX, e.clientY), 500);
});
function beginStroke(x, y) {
  paint.gesture++; paint.lastScreen = null; paint.act = null;
  const then = bp.on ? bpBegin : null;   // stroke boundaries stay in order with buffered samples
  if (snap.pending) snap.buf.push({ up: true, then }); else { paint.cur = null; if (then) then(); }
  tip.style.display = 'none';
  paintTo(x, y);
}
function orbitBy(dx, dy) {
  cam.g.yaw -= dx * 0.006;
  cam.g.pitch = Math.max(-Math.PI / 2 + 0.001, Math.min(Math.PI / 2 - 0.001, cam.g.pitch + dy * 0.006));
  cam.rate = 22;
  requestRender();
}
canvas.addEventListener('pointermove', (e) => {
  const [x, y] = local(e);
  const p = pointers.get(e.pointerId);
  if (p) { p.x = x; p.y = y; }
  if (pointers.size === 2) { if (drag) drag.painting = drag.pend = false; pinch(); return; }
  if (drag && pointers.size === 1) {
    if (drag.pend && (Math.hypot(x - drag.x0, y - drag.y0) > 6 || performance.now() - drag.t > 90)) {
      drag.pend = false; drag.painting = true; beginStroke(drag.x0, drag.y0);
    }
    if (drag.painting) { drag.moved = true; paintTo(x, y); if (bp.on) bpRing(x, y); return; }
    if (drag.pend) return;
    const dx = x - drag.x, dy = y - drag.y;
    drag.x = x; drag.y = y;
    if (Math.hypot(x - drag.x0, y - drag.y0) > drag.slop) { drag.moved = true; clearTimeout(drag.lp); }
    if (!drag.moved) return;
    tip.style.display = 'none';
    if (bp.on) bpRing(null);
    if (drag.pan) panBy(dx, dy); else orbitBy(dx, dy);
    return;
  }
  if (!pointers.size && bp.on) bpRing(x, y);
  else if (!pointers.size && !paint.on) hoverAt(x, y, e.clientX, e.clientY);
});
function endPointer(e) {
  pointers.delete(e.pointerId);
  if (drag) clearTimeout(drag.lp);
  if (drag && drag.pend && !pointers.size) { drag.pend = false; drag.painting = true; beginStroke(drag.x0, drag.y0); }   // tap = dab
  if (drag && drag.painting) {
    paint.lastScreen = null;
    if (bp.on) { if (snap.pending) snap.buf.push({ up: true, then: bpEnd }); else bpEnd(); }
    else if (snap.pending) snap.buf.push({ up: true }); else { paint.cur = null; savePaint(); updatePaintUI(); }   // else saved once the buffered samples land
  } else if (drag && !drag.moved && pointers.size === 0 && e.type === 'pointerup' && performance.now() - drag.t < 500 && !paint.on && !bp.on) {
    const additive = e.ctrlKey || e.metaKey;
    const [x, y] = local(e);
    if (e.pointerType === 'touch') {   // double-tap: focus (browsers don't reliably send dblclick for touch)
      const now = performance.now();
      if (lastTap && now - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 30) { lastTap = null; drag = null; dblAt(x, y); return; }
      lastTap = { t: now, x, y };
    }
    pick(x, y).then((r) => {
      if (r === undefined) return;
      if (!r) { if (!additive) select(null); return; }
      if (additive && sel) {
        const ids = new Set(sel.ids); ids.has(r.id) ? ids.delete(r.id) : ids.add(r.id);
        select({ kind: 'multi', name: `${ids.size} parts`, ids: [...ids] });
      } else selectMesh(r.id);
    });
  }
  if (!pointers.size) drag = null;
  else if (drag && pointers.size === 1) { const [p] = pointers.values(); drag.x = p.x; drag.y = p.y; drag.painting = false; }   // pinch -> one finger: no jump
  lastPinch = null;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('pointerleave', () => { if (!pointers.size) { tip.style.display = 'none'; setHoverMesh(-1); if (bp.on) bpRing(null); } });
canvas.addEventListener('dblclick', (e) => { if (lastPointerType !== 'touch') dblAt(...local(e)); });
function dblAt(x, y) {
  if (paint.on || bp.on) return;
  pick(x, y).then((r) => {
    if (r === undefined) return;
    if (r) { if (!sel || !selMask[r.id]) selectMesh(r.id); focusIds(sel.ids); }
    else resetView();
  });
}
// Hover = CPU lookup in the full-view pick snapshot (one GPU pass + async readback per camera pose, shared with
// drawing). The first move after the camera stops requests the snapshot; every later move is answered instantly.
let lastHoverPoint = null, hoverReq = null;
function hoverAt(x, y, px, py) {
  tip.style.left = `${px + 14}px`; tip.style.top = `${py + 14}px`;   // tooltip follows the cursor every move
  if (cam.moving || !snapValid()) {
    hoverReq = { x, y, px, py };
    if (!cam.moving) takeSnap();
    return;
  }
  hoverReq = null;
  const r = snapAt(x, y);
  lastHoverPoint = r ? r.point : null;
  setHoverMesh(r ? r.id : -1);
  if (r) {
    if (tip.textContent !== meshes[r.id].n) tip.textContent = meshes[r.id].n;
    tip.style.display = 'block';
  } else tip.style.display = 'none';
}
function setHoverMesh(id) {
  if (id === hoverId) return;
  hoverId = id;
  setHover(id >= 0 ? new Set([id]) : null);
}
function panBy(dx, dy) {
  const s = 2 * cam.g.dist * Math.tan(cam.fov / 2) / canvas.clientHeight;
  cam.g.target = V3.add(cam.g.target, V3.add(V3.scale(cam.right, -dx * s), V3.scale(cam.up, dy * s)));
  cam.rate = 22;
  requestRender();
}
function zoomAt(cx, cy, factor) {
  const nd = Math.min(Math.max(cam.g.dist * factor, 8), 7000);
  factor = nd / cam.g.dist;
  const ray = rayDir(cx, cy);
  const eye = V3.add(cam.g.target, V3.scale(cam.fwd, -cam.g.dist));
  let P = V3.add(eye, V3.scale(ray, cam.g.dist / Math.max(V3.dot(ray, cam.fwd), 1e-3)));
  if (lastHoverPoint) {
    const t = V3.dot(V3.sub(lastHoverPoint, eye), cam.fwd);
    if (t > 0) P = V3.add(eye, V3.scale(ray, t / Math.max(V3.dot(ray, cam.fwd), 1e-3)));
  }
  const newEye = V3.add(P, V3.scale(V3.sub(eye, P), factor));
  cam.g.target = V3.add(newEye, V3.scale(cam.fwd, nd));
  cam.g.dist = nd;
  cam.rate = 16;
  requestRender();
}
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 600 : e.deltaY;
  const [x, y] = local(e);
  zoomAt(x, y, Math.exp(Math.max(-300, Math.min(300, dy)) * 0.0015));
}, { passive: false });
function pinch() {
  const [a, b] = [...pointers.values()];
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, d = Math.hypot(a.x - b.x, a.y - b.y);
  if (lastPinch) {
    if (paint.on || bp.on) orbitBy(cx - lastPinch.cx, cy - lastPinch.cy); else panBy(cx - lastPinch.cx, cy - lastPinch.cy);
    if (d > 0 && lastPinch.d > 0) zoomAt(cx, cy, lastPinch.d / d);
  }
  lastPinch = { cx, cy, d };
  if (drag) drag.moved = true;
}
window.addEventListener('keyup', (e) => {
  if (e.key === ' ') { spaceDown = false; document.body.classList.remove('rotkey'); }
});
window.addEventListener('blur', () => { spaceDown = false; document.body.classList.remove('rotkey'); });
window.addEventListener('keydown', (e) => {
  if (e.target === searchEl) { if (e.key === 'Escape') { searchEl.value = ''; query = ''; searchEl.blur(); renderList(); } return; }
  if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && e.target.type !== 'range') return;
  if (e.target.type === 'range' && e.key.startsWith('Arrow')) return;   // let sliders use their arrows
  const k = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); bp.on ? bpSwap(bp.redo, bp.undo) : redoPaint(); return; }
  if ((e.metaKey || e.ctrlKey) && k === 'z') { e.preventDefault(); bp.on ? bpSwap(bp.undo, bp.redo) : undoPaint(); return; }
  if (e.key === ' ') { e.preventDefault(); spaceDown = true; document.body.classList.add('rotkey'); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (k === '/') { e.preventDefault(); searchEl.focus(); }
  else if (k === 'escape') { if (bp.on) setBpMode(false); else if (paint.on) setPaintMode(false); else select(null); }
  else if (k === 'b') setBpMode(!(bp.on && !bp.erase), false);
  else if (k === 'e' && bp.on) setBpMode(!bp.erase, !bp.erase);
  else if (k === 'd') setPaintMode(!(paint.on && !paint.erase), false);
  else if (k === 'e') setPaintMode(!(paint.on && paint.erase), true);
  else if (k === 'f') focusSubject();
  else if (k === 'h' && e.shiftKey) { if (hiddenList.length) unhide(hiddenList[hiddenList.length - 1]); }
  else if (k === 'h' || k === 'delete' || k === 'backspace') hideSel();
  else if (k === 'arrowleft') { e.preventDefault(); selectSibling(-1); }
  else if (k === 'arrowright') { e.preventDefault(); selectSibling(1); }
  else if (k === 'arrowdown') { e.preventDefault(); selectFirstChild(); }
  else if (k === 'home') { e.preventDefault(); resetView(); }
  else if (k === '[') $('#tLeft').click();
  else if (k === ']') $('#tRight').click();
  else if (k === 'i' && sel) $('#aIso').click();
  else if (k === 'x' && sel) $('#aXray').click();
  else if (k === 'u') unhideSel();
  else if (k === 'c') setClip({ on: !clip.on });   // unhide just the (hidden) selection
  else if (k === 'a') showAll();
  else if (k === 't') toggleTheme();
  else if (k === 'r') resetView();
  else if (k === 'arrowup') { e.preventDefault(); selectParent(); }
  else if (k === '1') setView('front'); else if (k === '2') setView('back');
  else if (k === '3') setView('left'); else if (k === '4') setView('right'); else if (k === '5') setView('top');
});
window.addEventListener('resize', requestRender);

// ------------------------------------------------------------------ loading

async function main() {
  const res = await fetch(DS.dir + 'meta.json');
  META = await res.json();
  timings.meta = performance.now() - T0;
  meshes = META.meshes; cats = META.cats; NM = meshes.length;
  let vb = 0;
  for (const c of META.chunks) { c.vbase = vb; vb += c.vc; }   // global vertex index of each block's first vertex
  hiddenMesh = new Uint8Array(NM); selMask = new Uint8Array(NM);
  cats.forEach((c, k) => (catMode[k] = c.off ?? c.key === 'skin' ? 0 : 1));
  $('#nparts').textContent = `${NM} parts`;
  if (META.dataset && META.dataset.credit) $('#credit').innerHTML = META.dataset.credit;

  // material texture: sRGB colour + gloss
  const mat = new Uint8Array(4096 * 4);
  const GLOSS = { skeletal: 60, muscular: 140, arterial: 190, venous: 190, nervous: 120, cardiac: 170, respiratory: 150,
    digestive: 170, urogenital: 160, endocrine: 140, lymphatic: 150, eye: 230, connective: 110, skin: 70, other: 120 };
  meshes.forEach((m, i) => { mat.set(m.col, i * 4); mat[i * 4 + 3] = cats[m.k].gloss ?? GLOSS[cats[m.k].key] ?? 120; });
  gl.bindTexture(gl.TEXTURE_2D, matTex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 64, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, mat);

  meshes.forEach((m, i) => (explode.off[i * 4 + 3] = m.z || 0));
  setExplode(0);   // uploads the per-part texture (depth-priority levels)
  peelCats = PEEL.map(([, keys]) => keys.map((k) => cats.findIndex((c) => c.key === k)).filter((k) => k >= 0));
  if (peelCats.filter((ks) => ks.length).length < 3) peelCats = [];
  else peelCats[peelCats.length - 1] = cats.map((c, k) => k).filter((k) => !peelCats.flat().includes(k));   // the rest: bones
  $('#peelRow').hidden = !peelCats.length;
  $('#explodeRow').hidden = !!META.dataset.surface;   // skin painting works on the parts at rest
  TREES = META.trees;
  for (const t of TREES) makeTree(t.key, t.nodes, t.field);
  treeKey = TREES[0].key;
  buildSearch();
  loadPaint(); updatePaintUI();
  renderList();
  recomputeState();
  resize();
  const b = shownBox();
  cam.target = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
  cam.g.target = cam.target.slice();
  focusBox(b); cam.dist = cam.g.dist; cam.rate = 18;
  const saved = sessionStorage.getItem('anatomy-view');
  if (saved) { sessionStorage.removeItem('anatomy-view'); try { applyViewState(JSON.parse(saved)); } catch (err) { console.warn('view restore', err); } }

  // load chunks in parallel, priority order, upload as they arrive
  const order = META.chunks.map((c, i) => i);   // blocks are stored in load-priority order
  const totalBytes = META.chunks.reduce((s, c) => s + c.bytes, 0);
  const got = new Array(META.chunks.length).fill(0);
  let done = 0;
  const conc = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
  const queue = order.slice();
  const progress = () => {
    const l = got.reduce((s, x) => s + x, 0);
    $('#lbar').style.width = `${(100 * l / totalBytes).toFixed(1)}%`;
    $('#ltext').textContent = `Loading ${(l / 1e6).toFixed(1)} / ${(totalBytes / 1e6).toFixed(1)} MB`;
  };
  // a fixed pool of decode workers, each pulling blocks off the queue (spawning one module worker per block costs
  // a module fetch + compile each time)
  const pool = [];
  await new Promise((resolveAll, rejectAll) => {
    let retries = 0;
    const spawn = () => {
      const w = new Worker('js/decode.worker.js', { type: 'module' });
      w.onerror = (e) => {   // worker failed to start (module fetch / compile): replace it, requeue its block
        e.preventDefault && e.preventDefault();
        w.terminate();
        if (w.ci !== undefined) queue.unshift(w.ci);
        if (++retries > 6) { rejectAll(new Error('worker: ' + (e.message || 'failed to start (module load)'))); return; }
        setTimeout(() => next(spawn()), 100 * retries);
      };
      pool.push(w);
      return w;
    };
    const next = (w) => {
      const ci = queue.shift();
      w.ci = ci;
      if (ci === undefined) return;
      const c = META.chunks[ci];
      const t0 = performance.now();
      w.onmessage = (ev) => {
        const d = ev.data;
        if (d.type === 'progress') { got[ci] = d.loaded; progress(); return; }
        if (d.type === 'error') { rejectAll(new Error(d.error)); return; }
        const tu = performance.now();
        upload(c, d.vbuf, d.ibufs, d.isz);
        timings.chunks[c.file] = { total: Math.round(performance.now() - t0), decode: Math.round(d.ms),
          upload: Math.round(performance.now() - tu), mb: +(c.bytes / 1e6).toFixed(2) };
        got[ci] = c.bytes; done++; progress();
        if (done === META.chunks.length) resolveAll(); else next(w);
      };
      w.postMessage({ url: new URL(DS.dir + c.file, location.href).href, vc: c.vc, vbytes: c.vbytes, ic: c.ic, ibytes: c.ibytes, keep: lodKeep(c) });
    };
    for (let i = 0; i < Math.min(conc, queue.length); i++) next(spawn());
  });
  for (const w of pool) w.terminate();
  timings.loaded = Math.round(performance.now() - T0);
  $('#load').style.display = 'none'; $('#ltext').style.display = 'none';
  requestRender();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  timings.firstFull = Math.round(performance.now() - T0);
  if (META.dataset.surface) await bpInit();
  window.__viewer.ready = true;
  console.log('viewer ready', JSON.stringify({ loaded: timings.loaded, tris: loadedTris }));
}
// GPU memory: levels that would never be drawn (body paint keeps LOD0) or, on phones, that are > 70 % of the next finer
// kept level are not decoded / uploaded; those levels draw the finer one (more triangles, never less detail).
function lodKeep(c) {
  const keep = c.ic.map(() => true);
  if (META.dataset.surface) keep.fill(false, 1);
  else if (PHONE) for (let L = 1, k = 0; L < c.ic.length; L++) { if (c.ic[L] > 0.7 * c.ic[k]) keep[L] = false; else k = L; }
  return keep;
}
function upload(c, vbuf, ibufs, isz = 4) {
  const vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, vbuf, gl.STATIC_DRAW);
  const vaos = [], counts = [];
  for (const [L, ibuf] of ibufs.entries()) {
    if (!ibuf) { vaos.push(vaos[L - 1]); counts.push(counts[L - 1]); continue; }
    counts.push(c.ic[L]);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, false, 12, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_SHORT, 12, 6);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.SHORT, false, 12, 8);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ibuf, gl.STATIC_DRAW);
    vaos.push(vao);
  }
  gl.bindVertexArray(null);
  const ch = { vaos, counts, itype: isz === 2 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, cat: c.cat, m0: c.m0, m1: c.m1, b: c.b,
    vbase: c.vbase };
  chunkBox(ch);
  chunksGL.push(ch);
  if (META.dataset.surface) bp.cpu.push({ c, v: new Uint16Array(vbuf), i: isz === 2 ? new Uint16Array(ibufs[0]) : new Uint32Array(ibufs[0]) });
  blockCounts();
  loadedTris += c.ic[0] / 3;
  requestRender();
}

if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('offline cache', e));

// test / automation hooks
window.__viewer = {
  isolate: (on = true) => { if (!!isoEntryFor(sel) !== on) isolateSel(); },
  ready: false, timings, cam,
  bp: { capsule: (a, b, r, erase = false, all = false) => { bpBegin(); bpCapsule(a, b, r, erase, all ? () => true : bpVisible); bpEnd(); requestRender();
    return { painted: bp.painted, total: bp.total }; }, setMode: setBpMode, clear: bpClear, load: bpLoad,
  stats: () => ({ painted: bp.painted, total: bp.total, pct: 100 * bp.painted / bp.total, undo: bp.undo.length }), state: bp },
  get gpuMs() { return gpuMs; },
  setView, resetView, selectMesh, selectNode, selectCat, focusIds, showAll,
  setAO: (v) => { aoOn = v; requestRender(); },
  setLod: (on, px) => { lodOn = on; if (px) LOD_PX = px; requestRender(); },
  grab: () => { render(); const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; },
  drawStats: () => lastDrawStats,
  setRect: (on) => { rectOn = on; _rect.key = ''; requestRender(); }, rect: () => _rect.r,
  setDebug: (o) => { if (o.scale) renderScale = o.scale; if (o.msaa !== undefined) { MSAA = Math.min(o.msaa, MSAA_MAX); resize(); } requestRender(); },
  setCam: (o) => { for (const k of ['target', 'dist', 'yaw', 'pitch']) if (o[k] !== undefined) { cam[k] = Array.isArray(o[k]) ? o[k].slice() : o[k]; cam.g[k] = Array.isArray(o[k]) ? o[k].slice() : o[k]; } requestRender(); },
  drawPlan: (pass = 0) => {   // debug: what drawChunks does per block for the current camera
    const P = frustumPlanes(cam.vp), need = pass === 1 ? 'nGhost' : 'nSolid';
    return { modes: Array.from(stateBytes.slice(0, NM), (x) => x & 3),
      blocks: chunksGL.map((c) => [!c[need] ? 'empty' : boxOut(P, c.bx) ? 'frustum' : 'drawn', blockLevel(c, pass === 1 ? GHOST_LOD : 1), c.m0, c.m1]) };
  },
  setCatMode: (key, mode) => { const k = cats.findIndex((c) => c.key === key); catMode[k] = mode; recomputeState(); renderList(); },
  pick: (x, y) => pick(x, y),
  find: (name) => searchIdx.filter((e) => e.name.toLowerCase() === name.toLowerCase()),
  meshByName: (name) => meshes.findIndex((m) => m.n.toLowerCase() === name.toLowerCase()),
  // render N frames synchronously-timed (GPU finish) for benchmarking
  bench(n = 30, orbit = true) {
    const t = [];
    for (let i = 0; i < n; i++) {
      if (orbit) { cam.yaw += 0.05; cam.g.yaw = cam.yaw; }
      const t0 = performance.now();
      render();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));  // force finish
      t.push(performance.now() - t0);
    }
    t.sort((a, b) => a - b);
    return { median: +t[n >> 1].toFixed(2), min: +t[0].toFixed(2), max: +t[n - 1].toFixed(2), ...lastDrawStats };
  },
  paint, setPaintMode, undoPaint, redoPaint, navGo, nav, hiddenList, unhide, setPreview, containsOf, encodePaint, decodePaint, importPaint, savePaint, loadPaint,
  _dbg: () => ({ gl, chunksGL, meshes, META, render, cam, setSceneUniforms, scene }),
  // throughput: n frames back-to-back, single sync -> ms per frame (amortises readback/IPC latency)
  // jump the camera to its animation goal (no transition frames)
  _q: () => ({ scale: +renderScale.toFixed(2), lodBias: +lodBias.toFixed(2) }),
  settle() { cam.target = cam.g.target.slice(); cam.dist = cam.g.dist; cam.yaw = cam.g.yaw; cam.pitch = cam.g.pitch; requestRender(); },
  // rAF-driven orbit for `ms`: presented-frame intervals + CPU submit time of render(); fixed render scale
  loopBench(ms = 1500, opts = {}) {
    const scale = opts.scale ?? 1, step = opts.step ?? 0.004, dyn = dynRes;
    dynRes = false;
    const st = (a) => { const b = a.slice().sort((p, q) => p - q), at = (f) => b[Math.min(b.length - 1, Math.floor(f * b.length))];
      return { med: +at(0.5).toFixed(3), p95: +at(0.95).toFixed(3), mean: +(a.reduce((p, q) => p + q, 0) / a.length).toFixed(3) }; };
    return new Promise((res) => {
      const cpu = [], iv = []; let last = 0, tris = 0;
      const t0 = performance.now();
      const f = (t) => {
        if (last) iv.push(t - last);
        last = t;
        cam.yaw += step; cam.g.yaw = cam.yaw; renderScale = scale;
        const c0 = performance.now(); render(); cpu.push(performance.now() - c0);
        tris += lastDrawStats.tris;
        if (performance.now() - t0 < ms) requestAnimationFrame(f);
        else {
          renderScale = 1; dynRes = dyn;
          res({ t0, t1: performance.now(), frames: cpu.length, fps: +(1000 * iv.length / (last - (last - iv.reduce((p, q) => p + q, 0)))).toFixed(1),
            cpu: st(cpu), interval: st(iv), mtris: +(tris / cpu.length / 1e6).toFixed(3) });
        }
      };
      requestAnimationFrame(f);
    });
  },
  benchT(n = 60, orbit = true) {
    const px = new Uint8Array(4);
    render(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const t0 = performance.now();
    for (let i = 0; i < n; i++) { if (orbit) { cam.yaw += 0.02; cam.g.yaw = cam.yaw; } render(); }
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return +((performance.now() - t0) / n).toFixed(2);
  },
  state: () => ({ sel: sel && { kind: sel.kind, name: sel.name, n: sel.ids.length }, isolate: !!isoEntryFor(sel), xray, anyGhost, visCount,
    cam: { target: cam.target, dist: cam.dist, yaw: cam.yaw, pitch: cam.pitch } }),
};
main().catch((e) => fatal('Failed to load: ' + (e && e.message ? e.message + '\n' + e.stack : e)));
