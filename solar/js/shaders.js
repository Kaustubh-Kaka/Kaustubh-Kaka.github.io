// GLSL for the solar-system explorer. Radiance unit: W m^-2 sr^-1 (V-band-calibrated, solar
// white balance: the Sun is (1,1,1)). Irradiance at 1 AU from the Sun: 1361 W m^-2.

export const HDR = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
#define PI 3.14159265358979
`;

const VNOISE = `
float h31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float vnoise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1, 0, 0)), f.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), f.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 x) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(x); x = x * 2.03 + 7.1; a *= 0.5; } return s / 0.97; }
`;

export const FULL_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// ---------------------------------------------------------------- atmosphere (Earth)
// Hillaire 2020 parameters (Bruneton 2017 Earth), km^-1. Canonical sphere: ground 6371, top 6471.
const ATMO = `
const float RG = 6371.0, RT = 6471.0;
const vec3 RAY_S = vec3(5.802, 13.558, 33.1) * 1e-3;
const float RAY_H = 8.0;
const float MIE_S = 3.996e-3, MIE_E = 4.40e-3, MIE_H = 1.2, MIE_G = 0.8;
const vec3 OZO_A = vec3(0.650, 1.881, 0.085) * 1e-3;
const vec3 GROUND_ALB = vec3(0.3);

vec3 extinctionAt(float h, out vec3 sRay, out float sMie) {
  float dr = exp(-max(h, 0.0) / RAY_H), dm = exp(-max(h, 0.0) / MIE_H);
  float doz = max(0.0, 1.0 - abs(h - 25.0) / 15.0);
  sRay = RAY_S * dr; sMie = MIE_S * dm;
  return sRay + vec3(MIE_E * dm) + OZO_A * doz;
}
float raySphere(float r, float mu, float R) {         // distance to sphere R along (r, mu), -1 if none
  float d = r * r * (mu * mu - 1.0) + R * R;
  if (d < 0.0) return -1.0;
  float s = sqrt(d);
  float t1 = -r * mu - s, t2 = -r * mu + s;
  return t1 > 0.0 ? t1 : (t2 > 0.0 ? t2 : -1.0);
}
// Bruneton transmittance parametrisation
vec2 transUv(float r, float mu) {
  float H = sqrt(RT * RT - RG * RG), rho = sqrt(max(r * r - RG * RG, 0.0));
  float d = max(0.0, -r * mu + sqrt(max(r * r * (mu * mu - 1.0) + RT * RT, 0.0)));
  float dmin = RT - r, dmax = rho + H;
  return vec2((d - dmin) / max(dmax - dmin, 1e-6), rho / H);
}
void uvTrans(vec2 uv, out float r, out float mu) {
  float H = sqrt(RT * RT - RG * RG), rho = H * uv.y;
  r = sqrt(rho * rho + RG * RG);
  float dmin = RT - r, dmax = rho + H, d = dmin + uv.x * (dmax - dmin);
  mu = d == 0.0 ? 1.0 : clamp((H * H - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
}
float rayleighPhase(float c) { return 3.0 / (16.0 * PI) * (1.0 + c * c); }
float miePhase(float c) {      // Cornette-Shanks
  float g = MIE_G, k = 3.0 / (8.0 * PI) * (1.0 - g * g) / (2.0 + g * g);
  return k * (1.0 + c * c) / pow(1.0 + g * g - 2.0 * g * c, 1.5);
}
`;

export const TRANS_FS = HDR + ATMO + `
in vec2 vUv; out vec4 o;
uniform vec2 uSize;
void main() {
  float r, mu; uvTrans(gl_FragCoord.xy / uSize, r, mu);
  float L = raySphere(r, mu, RT);
  float g = raySphere(r, mu, RG);
  vec3 od = vec3(0.0);
  if (L > 0.0) {
    const int N = 64;
    float dt = L / float(N);
    for (int i = 0; i < N; i++) {
      float t = (float(i) + 0.5) * dt;
      float ri = sqrt(r * r + t * t + 2.0 * r * mu * t);
      vec3 sr; float sm;
      od += extinctionAt(ri - RG, sr, sm) * dt;
    }
  }
  o = vec4(exp(-od), 1.0);
}`;

const TRANS_LOOKUP = `
uniform sampler2D uTrans;
vec3 transmittanceToTop(float r, float mu) {
  if (raySphere(r, mu, RG) > 0.0) return vec3(0.0);
  return texture(uTrans, transUv(clamp(r, RG, RT), mu)).rgb;
}
`;

export const MS_FS = HDR + ATMO + TRANS_LOOKUP + `
in vec2 vUv; out vec4 o;
uniform vec2 uSize;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float muS = uv.x * 2.0 - 1.0;
  float r = RG + clamp(uv.y, 0.0, 1.0) * (RT - RG) + 0.01;
  vec3 sunDir = vec3(0.0, sqrt(max(0.0, 1.0 - muS * muS)), muS);
  vec3 L2 = vec3(0.0), fms = vec3(0.0);
  const int ND = 64, NS = 20;
  for (int k = 0; k < ND; k++) {                              // Fibonacci sphere directions
    float z = 1.0 - (float(k) + 0.5) * 2.0 / float(ND);
    float a = float(k) * 2.39996323;
    vec3 d = vec3(sqrt(1.0 - z * z) * cos(a), sqrt(1.0 - z * z) * sin(a), z);
    float mu = d.z;
    float tg = raySphere(r, mu, RG);
    float L = tg > 0.0 ? tg : raySphere(r, mu, RT);
    float dt = L / float(NS);
    vec3 T = vec3(1.0), lum = vec3(0.0), f = vec3(0.0);
    for (int i = 0; i < NS; i++) {
      float t = (float(i) + 0.5) * dt;
      vec3 p = vec3(0.0, 0.0, r) + t * d;
      float ri = length(p);
      vec3 sr; float sm;
      vec3 ext = extinctionAt(ri - RG, sr, sm);
      vec3 sc = sr + vec3(sm);
      vec3 Tstep = exp(-ext * dt);
      float muSi = dot(p / ri, sunDir);
      vec3 Ts = transmittanceToTop(ri, muSi);
      vec3 S = Ts * sc / (4.0 * PI);                        // isotropic phase
      vec3 Sint = (S - S * Tstep) / max(ext, vec3(1e-9));
      vec3 Fint = (sc - sc * Tstep) / max(ext, vec3(1e-9));
      lum += T * Sint; f += T * Fint; T *= Tstep;
    }
    if (tg > 0.0) {                                          // ground bounce
      vec3 p = vec3(0.0, 0.0, r) + tg * d;
      float muSg = dot(normalize(p), sunDir);
      lum += T * transmittanceToTop(RG, muSg) * max(muSg, 0.0) * GROUND_ALB / PI;
    }
    L2 += lum / float(ND); fms += f / float(ND);
  }
  o = vec4(L2 / (1.0 - fms), 1.0);
}`;

// Pre-exposure. The HDR buffer holds display-referred values: each layer is multiplied by last
// frame's exposure for that layer, which keeps the 1e-7 .. 2e7 W m-2 sr-1 range inside fp16.
// Two layers: bodies (resolved disks, metered on their lit pixels) and background (sky, stars,
// Milky Way, unresolved points, the ground and the sky glow when standing on Earth), which gets the
// eye's dark-adapted exposure in space and the sky-adapted one on the ground. Alpha marks body
// coverage for the metering pass.
const EXP = `
uniform sampler2D uExpT;   // 1x1: r = body exposure, g = background exposure
uniform int uExpCh;        // 0 body, 1 background
float preExp() { vec4 e = texture(uExpT, vec2(0.5)); return uExpCh == 0 ? e.r : e.g; }
vec3 exposeC(vec3 c) { return min(c * preExp(), vec3(6.0e4)); }
`;

// ---------------------------------------------------------------- sky background
const SKYDIR = `
uniform vec3 uCamR, uCamU, uCamF;    // camera basis (world, ICRF)
uniform vec2 uTan;                   // tan(fov/2) * (aspect, 1)
uniform vec2 uView;                  // viewport size (px)
vec3 viewDir(vec2 frag) {
  vec2 ndc = frag / uView * 2.0 - 1.0;
  return normalize(uCamF + ndc.x * uTan.x * uCamR + ndc.y * uTan.y * uCamU);
}
vec3 rgb9e5(uint v) {
  float e = exp2(float(int(v >> 27u) - 15 - 9));
  return vec3(float(v & 511u), float((v >> 9u) & 511u), float((v >> 18u) & 511u)) * e;
}
`;

export const SKY_FS = HDR + ATMO + TRANS_LOOKUP + SKYDIR + EXP + `
out vec4 o;
uniform highp usampler2D uMW;
uniform float uMWScale;
uniform vec3 uBeta;        // observer velocity / c (aberration), world frame
uniform int uGround;       // camera inside Earth's atmosphere: apply extinction
uniform vec3 uUp;          // local vertical (world) in ground mode
uniform float uCamRAtm;    // canonical atmosphere radius of the camera
vec3 mwAt(vec3 d) {
  float ra = atan(d.y, d.x), dec = asin(clamp(d.z, -1.0, 1.0));
  vec2 uv = vec2(fract(0.5 - ra / (2.0 * PI)), 0.5 - dec / PI);
  ivec2 sz = textureSize(uMW, 0);
  vec2 f = uv * vec2(sz) - 0.5;
  ivec2 i0 = ivec2(floor(f)); vec2 w = fract(f);
  vec3 a = rgb9e5(texelFetch(uMW, ivec2((i0.x + sz.x) % sz.x, clamp(i0.y, 0, sz.y - 1)), 0).r);
  vec3 b = rgb9e5(texelFetch(uMW, ivec2((i0.x + 1 + sz.x) % sz.x, clamp(i0.y, 0, sz.y - 1)), 0).r);
  vec3 c = rgb9e5(texelFetch(uMW, ivec2((i0.x + sz.x) % sz.x, clamp(i0.y + 1, 0, sz.y - 1)), 0).r);
  vec3 e = rgb9e5(texelFetch(uMW, ivec2((i0.x + 1 + sz.x) % sz.x, clamp(i0.y + 1, 0, sz.y - 1)), 0).r);
  return mix(mix(a, b, w.x), mix(c, e, w.x), w.y);
}
void main() {
  vec3 d = viewDir(gl_FragCoord.xy);
  vec3 dt = normalize(d - uBeta);            // apparent -> catalogue direction (first order)
  vec3 L = mwAt(dt) * uMWScale;
  if (uGround == 1) L *= transmittanceToTop(uCamRAtm, dot(d, uUp));
  o = vec4(exposeC(L), 0.0);
}`;

// Star PSF: Gaussian core (sigma uSigma px) plus a faint glare halo, (1 + r^2/r0^2)^-1.5, holding
// PSF_A of the light: bright stars and planets look bigger than faint ones, as they do to the eye.
const PSF = `
const float PSF_A = 0.08, PSF_R0 = 1.6;
float psfAt(float r2, float sg) {
  float core = exp(-0.5 * r2 / (sg * sg)) / (6.2832 * sg * sg);
  float halo = pow(1.0 + r2 / (PSF_R0 * PSF_R0), -1.5) / (6.2832 * PSF_R0 * PSF_R0);
  return (1.0 - PSF_A) * core + PSF_A * halo;
}
`;
export const STAR_VS = `#version 300 es
precision highp float;
precision highp sampler2D;
layout(location = 0) in vec4 aStar;     // xyz unit (ICRS), V
layout(location = 1) in vec2 aCol;      // B-V, id
uniform vec3 uCamR, uCamU, uCamF;
uniform vec2 uTan, uView;
uniform vec3 uBeta;
uniform float uFluxScale;               // W/m2 for V = 0 -> radiance at the PSF peak
uniform float uMinFlux;
uniform int uGround; uniform vec3 uUp;
uniform float uRefr;                    // 1: apply refraction
const float PSF_A = 0.08, PSF_R0 = 1.6;
uniform sampler2D uExpT;                // background exposure (g)
uniform float uSigma, uPixSr, uDet;
out vec3 vCol; out float vFlux; out float vSize; out float vAlt;
vec3 bvToRgb(float bv) {                // blackbody T from B-V (Ballesteros 2012), relative to the Sun
  float T = 4600.0 * (1.0 / (0.92 * bv + 1.7) + 1.0 / (0.92 * bv + 0.62));
  // approximate linear sRGB of a blackbody (fit), normalised to G2V = white
  float t = clamp(T, 1500.0, 40000.0) / 100.0;
  vec3 c;
  c.r = t <= 66.0 ? 1.0 : clamp(1.29293618 * pow(t - 60.0, -0.1332047592), 0.0, 1.0);
  c.g = t <= 66.0 ? clamp(0.39008158 * log(t) - 0.63184144, 0.0, 1.0) : clamp(1.12989086 * pow(t - 60.0, -0.0755148492), 0.0, 1.0);
  c.b = t >= 66.0 ? 1.0 : (t <= 19.0 ? 0.0 : clamp(0.54320679 * log(t - 10.0) - 1.19625409, 0.0, 1.0));
  c = pow(c, vec3(2.2));
  vec3 sun = vec3(1.0, pow(0.39008158 * log(57.72) - 0.63184144, 2.2), pow(0.54320679 * log(47.72) - 1.19625409, 2.2));
  c /= sun;
  return c / dot(c, vec3(0.2126, 0.7152, 0.0722));
}
void main() {
  vec3 d = normalize(aStar.xyz + uBeta);   // aberration (first order)
  vAlt = 1.0;
  if (uGround == 1) {
    float s = dot(d, uUp);
    float alt = asin(clamp(s, -1.0, 1.0));
    vAlt = s;
    if (uRefr > 0.5 && alt > -0.03) {
      float h = max(degrees(alt), -1.5);
      float R = radians(1.02 / tan(radians(h + 10.3 / (h + 5.11))) / 60.0) * (890.0 / 1010.0) * (283.0 / 285.0);
      vec3 hor = normalize(d - s * uUp);
      float a2 = alt + R;
      d = cos(a2) * hor + sin(a2) * uUp;
    }
  }
  float z = dot(d, uCamF);
  float flux = uFluxScale * pow(10.0, -0.4 * aStar.w);
  vCol = bvToRgb(aCol.x);
  vFlux = flux;
  // displayed flux (display units x px^2) with the background exposure; cull what cannot show
  float Fd = flux * texture(uExpT, vec2(0.5)).g / uPixSr;
  float peak = Fd / (6.2832 * uSigma * uSigma);
  // eye detection threshold: stars fade out steeply just below the limiting magnitude (a camera,
  // uDet = 0, keeps them)
  float det = peak * peak / (peak * peak + uDet * uDet);
  Fd *= det; peak *= det; vFlux *= det;
  if (z <= 0.0 || flux < uMinFlux || peak < 0.003) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  vec2 ndc = vec2(dot(d, uCamR) / (z * uTan.x), dot(d, uCamU) / (z * uTan.y));
  gl_Position = vec4(ndc, 0.0, 1.0);
  // sprite radius: core out to 0.003 of display white, glare halo (PSF_A, PSF_R0) likewise
  float rc = uSigma * sqrt(2.0 * log(max(peak / 0.003, 1.0)));
  float rh = pow(PSF_A * Fd * PSF_R0 / (6.2832 * 0.003), 1.0 / 3.0);
  float sz = clamp(2.0 * max(rc, rh) + 2.0, 3.0, 96.0);
  vSize = sz;
  gl_PointSize = sz;
}`;

export const STAR_FS = HDR + ATMO + TRANS_LOOKUP + EXP + PSF + `
in vec3 vCol; in float vFlux; in float vSize; in float vAlt;
uniform int uGround; uniform float uCamRAtm;
uniform float uSigma;          // PSF sigma, px
uniform float uPixSr;          // pixel solid angle, sr
out vec4 o;
void main() {
  vec2 p = (gl_PointCoord - 0.5) * vSize;
  float r2 = dot(p, p);
  vec3 L = vCol * vFlux * psfAt(r2, uSigma) / uPixSr;
  if (uGround == 1) {
    if (vAlt < -0.02) discard;
    L *= transmittanceToTop(uCamRAtm, vAlt);
  }
  o = vec4(exposeC(L), 0.0);
}`;

// ---------------------------------------------------------------- bodies
export const BODY_VS = `#version 300 es
uniform vec4 uRect;            // NDC rect x0, y0, x1, y1
void main() {
  vec2 c = vec2((gl_VertexID & 1) == 0 ? uRect.x : uRect.z, (gl_VertexID & 2) == 0 ? uRect.y : uRect.w);
  gl_Position = vec4(c, 0.0, 1.0);
}`;

export const BODY_FS = HDR + ATMO + TRANS_LOOKUP + SKYDIR + EXP + VNOISE + `
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 o1;   // sky-view LUT pass: transmittance
uniform mat3 uToBody;          // world -> body frame (rows)
uniform vec3 uO;               // camera - centre, body frame, km
uniform vec3 uRad;             // radii km
uniform float uBound;          // bounding radius km (atmosphere / rings)
uniform vec3 uSun;             // unit, body frame, toward the Sun (from the centre)
uniform float uSunAng;         // Sun angular radius seen from the body (rad)
uniform float uEsun;           // solar irradiance at the body, W/m2
uniform int uStyle;            // 0 rock, 1 gas, 2 venus, 3 titan, 4 earth, 5 star
uniform sampler2D uTex; uniform int uHasTex; uniform vec2 uTexConv;
uniform float uAlb;            // reflectance scale (see bodyAlbedo in main.js)
uniform float uMinn;
uniform vec4 uOcc[8]; uniform int uNOcc;     // occluders: centre (body frame, km), radius
uniform sampler2D uRing; uniform vec2 uRingR; uniform int uHasRing;
uniform float uPix;            // radians per pixel
// Earth extras
uniform sampler2D uClouds, uLights, uOcean, uMS;
uniform vec3 uMoonDir; uniform float uEmoon;   // moonlight on Earth (body frame dir, W/m2)
uniform float uCloudAmt, uLightsAmt;
// Sun extras
uniform sampler2D uHmi; uniform vec3 uHmiE, uHmiN, uHmiV; uniform float uHmiOn;
uniform vec4 uSpot[16], uSpotB[16];   // sunspots: (body-frame centre, penumbra radius rad), (umbra radius, min, seed, -)
uniform int uNSpot;
uniform int uGround; uniform vec3 uUp; uniform float uCamRAtm;   // observer inside Earth's atmosphere
// relief (Moon, Mars): laser-altimeter slopes (rg, signed-sqrt encoded) and height (b)
uniform sampler2D uRelief; uniform int uHasRelief; uniform vec3 uRelief3;   // slope scale, hmin km, hmax km
// horizon maps: elevation of the terrain horizon in 16 azimuths (N = 0, toward E), 3 per layer
uniform mediump sampler2DArray uHor; uniform int uHasHor; uniform vec2 uHorEnc;  // deg = x + y * value
uniform int uAtmoOn;           // Earth's atmosphere and clouds
// planetshine: sunlight reflected by the primary (Earth on the Moon, a giant on its moons)
uniform vec3 uPsDir, uPsE;
// haze shells, single scattering (uHzN = steps, 0 = none)
uniform int uHzN;
// Sky-view LUT (standing on a body with air): the observer's atmosphere / haze, in-scattered light and
// transmittance for every view direction, marched once per frame into a small table instead of per
// pixel (Hillaire 2020). Azimuth in u; elevation in v, square-root spaced on both sides of the horizon,
// which sits exactly on the boundary v = 0.5 so sky and ground never blend.
uniform int uSkyLutPass, uSkyLut; uniform vec2 uLutSize;
uniform sampler2D uLutL, uLutT;
uniform vec4 uHz;              // exponential layer: scale height km, vertical optical depth at the base, HG g, top km
uniform vec3 uHzW;             // its single-scattering albedo
uniform vec4 uHz2;             // Gaussian layer: altitude km, sigma km, vertical optical depth, HG g
uniform vec3 uHz2W;
uniform float uHzComp;         // surface reflectance compensation (the maps were taken through the haze)
uniform int uPolarHood;        // Uranus' bright north polar region
uniform float uMeterA;         // alpha scale: the Sun is a light source, not the metered subject (1e-3)

vec3 srgb2lin(vec3 c) { return pow(c, vec3(2.2)); }

bool hitEllipsoid(vec3 o, vec3 d, vec3 rad, out float t0, out float t1) {
  vec3 os = o / rad, ds = d / rad;
  float dd = dot(ds, ds);
  float tc = -dot(os, ds) / dd;
  vec3 p = os + tc * ds;
  float h2 = dot(p, p);
  if (h2 > 1.0) return false;
  float th = sqrt((1.0 - h2) / dd);
  t0 = tc - th; t1 = tc + th;
  return t1 > 0.0;
}
float circOverlap(float a, float b, float d) {   // area of overlap of circles radius a, b at distance d, / (pi a^2)
  if (d >= a + b) return 0.0;
  if (d <= abs(a - b)) return b >= a ? 1.0 : (b * b) / (a * a);
  float a2 = a * a, b2 = b * b;
  float x = (d * d + a2 - b2) / (2.0 * d), y = (d * d + b2 - a2) / (2.0 * d);
  float A = a2 * acos(clamp(x / a, -1.0, 1.0)) + b2 * acos(clamp(y / b, -1.0, 1.0)) - d * sqrt(max(0.0, a2 - x * x));
  return A / (PI * a2);
}
float sunVis(vec3 P) {                // fraction of the solar disk visible from P (other bodies)
  float v = 1.0;
  for (int i = 0; i < 8; i++) {
    if (i >= uNOcc) break;
    vec3 c = uOcc[i].xyz - P;
    float dc = length(c);
    float t = dot(c, uSun);
    if (t <= 0.0) continue;
    float ao = asin(clamp(uOcc[i].w / dc, 0.0, 1.0));
    float sep = acos(clamp(t / dc, -1.0, 1.0));
    v *= 1.0 - circOverlap(uSunAng, ao, sep);
  }
  return v;
}
vec4 ringAt(float r) {               // rgb = single-scattering albedo (colour), a = normal optical depth
  float u = (r - uRingR.x) / (uRingR.y - uRingR.x);
  if (u < 0.0 || u > 1.0) return vec4(0.0);
  return texture(uRing, vec2(u, 0.5));
}
float hg(float c, float g) { return (1.0 - g * g) / (4.0 * PI * pow(1.0 + g * g - 2.0 * g * c, 1.5)); }
vec2 lonlatUv(vec3 P) {
  float lon = atan(P.y, P.x), lat = atan(P.z, length(P.xy));
  return vec2(fract(uTexConv.x + uTexConv.y * lon / (2.0 * PI)), 0.5 - lat / PI);
}
// analytic gradients of an equirectangular map: no mip jump at the longitude seam, and the
// u footprint widens toward the poles (no pinched streaks there)
void eqGrad(vec3 P, vec3 d, out vec2 gx, out vec2 gy) {
  float r = length(P);
  vec3 n = normalize(P / (uRad * uRad));
  float mu = max(abs(dot(n, d)), 0.05);
  float s = uPix * length(P - uO) / sqrt(mu);           // surface footprint of a pixel, km
  float cl = max(length(P.xy) / r, 0.01);
  gx = vec2(s / (2.0 * PI * r * cl), 0.0);
  gy = vec2(0.0, s / (PI * r));
}
vec3 texAlbedo(vec3 P, vec3 d) {
  if (uHasTex == 0) return vec3(1.0);
  vec2 uv = lonlatUv(P);
  vec2 gx, gy; eqGrad(P, d, gx, gy);
  vec3 c = srgb2lin(textureGrad(uTex, uv, gx, gy).rgb);
  vec3 m = srgb2lin(textureLod(uTex, vec2(0.5), 20.0).rgb);
  return c / max(dot(m, vec3(0.2126, 0.7152, 0.0722)), 1e-3);
}
float phaseAngle(vec3 P, vec3 d) { return acos(clamp(dot(uSun, -d), -1.0, 1.0)); }

// ---- Earth atmosphere (canonical sphere radii; positions in km, Earth body frame)
float hAt(vec3 p) {                 // height above the ellipsoid
  vec3 q = p / uRad; float s = 1.0 / length(q);
  return length(p) * (1.0 - s);
}
vec3 msAt(float r, float muS) {
  return texture(uMS, vec2(muS * 0.5 + 0.5, (r - RG) / (RT - RG))).rgb;
}
void atmosphere(vec3 o, vec3 d, float tEnd, out vec3 L, out vec3 T) {
  // integrate in-scattering of sunlight (and moonlight) from o along d up to tEnd
  L = vec3(0.0); T = vec3(1.0);
  float R = uRad.x + 100.0;
  vec3 os = o; float b = dot(os, d), c = dot(os, os) - R * R;
  float disc = b * b - c;
  if (disc < 0.0) return;
  float s = sqrt(disc);
  float ta = max(0.0, -b - s), tb = min(tEnd, -b + s);
  if (tb <= ta) return;
  const int N = 28;
  float cs = dot(d, uSun), cm = dot(d, uMoonDir);
  float pRs = rayleighPhase(cs), pMs = miePhase(cs), pRm = rayleighPhase(cm), pMm = miePhase(cm);
  float dt = (tb - ta) / float(N);
  for (int i = 0; i < N; i++) {
    float t = ta + (float(i) + 0.5) * dt;
    vec3 p = o + t * d;
    float h = hAt(p);
    float r = RG + h;
    vec3 up = normalize(p);
    vec3 sr; float sm;
    vec3 ext = extinctionAt(h, sr, sm);
    vec3 Tstep = exp(-ext * dt);
    float muS = dot(up, uSun), muM = dot(up, uMoonDir);
    vec3 Ts = transmittanceToTop(r, muS), Tm = transmittanceToTop(r, muM);
    vec3 S = uEsun * (Ts * (sr * pRs + sm * pMs) + msAt(r, muS) * (sr + sm))
           + uEmoon * vec3(1.0, 0.95, 0.88) * (Tm * (sr * pRm + sm * pMm) + msAt(r, muM) * (sr + sm));
    L += T * (S - S * Tstep) / max(ext, vec3(1e-9));
    T *= Tstep;
  }
}

// ---- haze shells
// Column density of an exponential atmosphere (scale height H, base radius R) from radius r along a
// direction of cosine mu, in units of the vertical column at the base: exp(-h/H) Ch(r/H, mu), with a
// Schueler-type Chapman approximation whose grazing limit is fixed (sqrt(pi x / 2)); < 10 % error.
float chapCol(float r, float R, float H, float mu) {
  float c = sqrt(1.5708 * r / H);
  float a = c / ((c - 1.0) * abs(mu) + 1.0) * exp(-(r - R) / H);
  if (mu >= 0.0) return a;
  float rt = r * sqrt(max(1.0 - mu * mu, 0.0));               // tangent point: passes it, then climbs
  return 2.0 * sqrt(1.5708 * rt / H) * exp(-max(rt - R, 0.0) / H) - a;
}
void haze(vec3 o, vec3 d, float tEnd, float jit, out vec3 L, out float T) {
  L = vec3(0.0); T = 1.0;
  float top = max(uHz.w, uHz2.x + 3.0 * uHz2.y);
  float ta, tb;
  if (!hitEllipsoid(o, d, uRad + top, ta, tb)) return;
  ta = max(ta, 0.0); tb = min(tb, tEnd);
  if (tb <= ta) return;
  float dt = (tb - ta) / float(uHzN);
  float cs = dot(d, uSun);
  float p1 = hg(cs, uHz.z), p2 = hg(cs, uHz2.w);
  float H = uHz.x, k2 = uHz2.z / (2.5066 * uHz2.y);
  for (int i = 0; i < 64; i++) {
    if (i >= uHzN) break;
    vec3 p = o + (ta + (float(i) + jit) * dt) * d;
    float h = hAt(p), r = length(p);
    float s1 = uHz.y / H * exp(-h / H);
    float z = (h - uHz2.x) / uHz2.y;
    float s2 = k2 * exp(-0.5 * z * z);
    float ext = s1 + s2;
    float u0, u1, Tsun = 0.0;
    if (!(hitEllipsoid(p, uSun, uRad, u0, u1) && u0 > 0.0))
      Tsun = exp(-uHz.y * chapCol(r, r - h, H, dot(normalize(p / (uRad * uRad)), uSun)));
    vec3 S = Tsun * (s1 * p1 * uHzW + s2 * p2 * uHz2W);
    float Ts = exp(-ext * dt);
    L += T * S * (1.0 - Ts) / max(ext, 1e-12);
    T *= Ts;
  }
  L *= uEsun * sunVis(o + 0.5 * (ta + tb) * d);
}

// ---- relief
vec2 decSlope(vec2 e) { vec2 x = e * 2.0 - 1.0; return sign(x) * x * x * uRelief3.x; }
// fraction of the solar disk above the terrain horizon (precomputed horizon maps; see precompute/relief.py)
float horAt(vec2 uv, vec2 gx, vec2 gy, float i) {
  float L = floor(i / 3.0 + 0.01);
  vec3 v = textureGrad(uHor, vec3(uv, L), gx, gy).rgb;
  float c = i - 3.0 * L;
  return radians(uHorEnc.x + uHorEnc.y * (c < 0.5 ? v.r : c < 1.5 ? v.g : v.b));
}
float horizonVis(vec2 uv, vec2 gx, vec2 gy, vec3 n, float mu0) {
  vec3 ea = normalize(vec3(-n.y, n.x, 0.0) + vec3(1e-7, 0.0, 0.0)), no = cross(n, ea);
  float f = mod(atan(dot(uSun, ea), dot(uSun, no)) / 6.2831853 * 16.0 + 16.0, 16.0);
  float i0 = floor(f);
  float e = mix(horAt(uv, gx, gy, i0), horAt(uv, gx, gy, mod(i0 + 1.0, 16.0)), f - i0);
  return clamp(0.5 + (asin(clamp(mu0, -1.0, 1.0)) - e) / (2.0 * uSunAng), 0.0, 1.0);
}

vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
vec2 worley(vec3 x) {                     // distances to the nearest and second-nearest cell centre
  vec3 i = floor(x), f = fract(x);
  float d1 = 8.0, d2 = 8.0;
  for (int k = -1; k <= 1; k++) for (int j = -1; j <= 1; j++) for (int l = -1; l <= 1; l++) {
    vec3 g = vec3(float(l), float(j), float(k));
    vec3 r = g + hash33(i + g) - f;
    float dd = dot(r, r);
    if (dd < d1) { d2 = d1; d1 = dd; } else if (dd < d2) d2 = dd;
  }
  return sqrt(vec2(d1, d2));
}
void skyFrame(out vec3 up, out vec3 ea, out vec3 no, out float eh) {
  up = normalize(uO);
  ea = normalize(cross(vec3(0.0, 0.0, 1.0), up) + vec3(1e-6, 0.0, 0.0));
  no = cross(up, ea);
  float rs = 1.0 / length(up / uRad);                      // surface radius under the observer
  eh = -acos(clamp(rs / length(uO), 0.0, 1.0));             // geometric horizon (below 0)
}
void skyLut(vec3 d, bool ground, out vec3 L, out vec3 T) {
  vec3 up, ea, no; float eh; skyFrame(up, ea, no, eh);
  float e = asin(clamp(dot(d, up), -1.0, 1.0));
  float u = atan(dot(d, ea), dot(d, no)) / 6.2831853;
  float hv = 0.5 / uLutSize.y;
  float v = e >= eh ? 0.5 + 0.5 * sqrt(max(e - eh, 0.0) / (1.5707963 - eh)) : 0.5 - 0.5 * sqrt(max(eh - e, 0.0) / (eh + 1.5707963));
  v = ground ? min(v, 0.5 - hv) : max(v, 0.5 + hv);
  L = texture(uLutL, vec2(u, v)).rgb; T = texture(uLutT, vec2(u, v)).rgb;
}

void main() {
  if (uSkyLutPass == 1) {
    vec2 q = gl_FragCoord.xy / uLutSize;
    vec3 up, ea, no; float eh; skyFrame(up, ea, no, eh);
    float e = q.y >= 0.5 ? eh + (1.5707963 - eh) * pow((q.y - 0.5) * 2.0, 2.0) : eh - (eh + 1.5707963) * pow((0.5 - q.y) * 2.0, 2.0);
    float ph = q.x * 6.2831853;
    vec3 d = cos(e) * (cos(ph) * no + sin(ph) * ea) + sin(e) * up;
    float t0, t1;
    bool g = hitEllipsoid(uO, d, uRad, t0, t1) && t0 > 0.0;
    vec3 L = vec3(0.0), T = vec3(1.0);
    if (uStyle == 4) atmosphere(uO, d, g ? t0 : 1e30, L, T);
    else { float Th; haze(uO, d, g ? t0 : 1e30, 0.5, L, Th); T = vec3(Th); }
    o = vec4(L, 1.0); o1 = vec4(T, 1.0);
    return;
  }
  vec3 dw = viewDir(gl_FragCoord.xy);
  vec3 d = uToBody * dw;
  vec3 col = vec3(0.0); float alpha = 0.0;
  float t0, t1;
  bool hit = hitEllipsoid(uO, d, uRad, t0, t1);
  float tHit = hit ? (t0 > 0.0 ? t0 : 1e30) : 1e30;
  if (t0 <= 0.0) hit = hit && false;
  // anti-aliased limb: distance of the ray's closest approach to the limb, in pixels
  float dist = length(uO);
  vec3 os = uO / uRad, ds = d / uRad;
  float tc = -dot(os, ds) / dot(ds, ds);
  float closest = length(os + tc * ds);             // in units of radius (approx)
  float limbPx = (closest - 1.0) * uRad.x / max(tc * length(d), 1e-3) / uPix;
  // standing on (or skimming) the surface: the horizon is a hard edge, the limb estimate breaks down
  float cover = dist < uRad.x * 1.02 ? (hit ? 1.0 : 0.0) : clamp(0.5 - limbPx, 0.0, 1.0);

  vec3 surf = vec3(0.0);
  bool surfHit = cover > 0.0 && tc > 0.0;
  vec3 P = uO + max(tc - sqrt(max(0.0, 1.0 - min(closest, 1.0) * min(closest, 1.0))) / sqrt(dot(ds, ds)), 0.0) * d;
  if (hit) P = uO + t0 * d;
  if (surfHit) {
    if (!hit) { vec3 q = (uO + tc * d) / uRad; P = normalize(q) * uRad; }    // AA fringe: project to limb
    vec3 n = normalize(P / (uRad * uRad));
    float mu0 = dot(n, uSun), mu = max(dot(n, -d), 0.0);
    float alpha_ph = phaseAngle(P, d);
    if (uStyle == 5) {
      // Sun: limb darkening (Neckel & Labs 1994, broadband fit per channel), sunspots and faculae from
      // SDO/HMI, and granulation
      vec3 u2 = vec3(0.52, 0.62, 0.74);
      vec3 ld = 1.0 - u2 * (1.0 - mu);
      float hmi = 1.0, h_spot = 0.0;
      vec3 nn = normalize(P);
      if (uHmiOn > 0.5) {
        // feature map (quiet Sun = 1, see assets.py sun_features): uHmiE = image right (solar west),
        // uHmiN = image up (solar north), uHmiV = toward the observer at the image time; all fixed in
        // the Sun's rotating frame, so the spots rotate with it
        float facing = dot(nn, uHmiV);
        if (facing > 0.05) {
          vec2 uv = vec2(dot(nn, uHmiE), dot(nn, uHmiN)) * 0.5 + 0.5, tuv = vec2(uv.x, 1.0 - uv.y);
          float h = texture(uHmi, tuv).r * 1.3;
          hmi = mix(1.0, h, smoothstep(0.05, 0.2, facing));
        }
        // sunspots measured on the HMI map (assets.py sun_spots), drawn procedurally once resolved
        // better than the map: dark umbra with umbral dots, penumbra of radial filaments (~350 km
        // apart), ragged outline; pores are dark cores without penumbra
        float fpS = length(fwidth(P));
        float sdet = 1.0 - smoothstep(350.0, 900.0, fpS), filA = 1.0 - smoothstep(150.0, 420.0, fpS);
        for (int i = 0; i < 16; i++) {
          if (i >= uNSpot || sdet <= 0.0) break;
          vec4 A = uSpot[i], B = uSpotB[i];
          float cd = dot(nn, A.xyz);
          vec3 xt = nn - A.xyz * cd;
          float rho = length(xt) / A.w;
          if (cd < 0.0 || rho > 1.6) continue;
          vec3 e1 = normalize(cross(A.xyz, abs(A.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0))), e2 = cross(A.xyz, e1);
          float az = atan(dot(xt, e2), dot(xt, e1));
          vec3 ring = vec3(cos(az), sin(az), 0.0);
          float edge = 1.0 + 0.2 * (vnoise(ring * 3.0 + B.z) - 0.5) + 0.1 * (vnoise(ring * 9.0 + B.z) - 0.5);
          float I;
          if (B.x > 0.0) {
            float ue = B.x / A.w * (1.0 + 0.2 * (vnoise(ring * 4.0 + B.z + 7.0) - 0.5));
            float Rf = A.w * 695700.0 / 350.0;
            float fil = vnoise(vec3(ring.xy * Rf, rho * 2.5 + B.z)) * 0.7 + vnoise(vec3(ring.xy * Rf * 2.1, rho * 5.0 + B.z)) * 0.3;
            float pen = 0.68 + filA * 0.7 * (smoothstep(0.2, 0.8, fil) - 0.5) + 0.06 * smoothstep(ue + 0.3, ue + 0.05, rho);
            float umb = 0.18 + 0.05 * vnoise(xt / A.w * 6.0 + B.z) + filA * 0.3 * pow(vnoise(xt / A.w * 45.0 + B.z), 10.0);
            float wU = 1.0 - smoothstep(ue - 0.03, ue + 0.03, rho);
            I = mix(pen, umb, wU);
          } else {
            I = mix(min(B.y, 0.75), 1.0, smoothstep(0.1, 0.9, rho / edge));
          }
          float wP = 1.0 - smoothstep(edge - 0.05, edge + 0.05, rho);
          h_spot = max(h_spot, wP * sdet);
          hmi = mix(hmi, mix(1.0, I, wP), sdet * (1.0 - smoothstep(1.2, 1.6, rho)));
        }
        // supergranulation (~30 Mm cells): network faculae, bright toward the limb
        float fpn = length(fwidth(P));
        float gn2 = 1.0 - smoothstep(5000.0, 14000.0, fpn);
        if (gn2 > 0.0) {
          vec2 sw = worley(P / 30000.0 + 5.0);
          float net = smoothstep(0.16, 0.0, sw.y - sw.x) * (0.5 + vnoise(P / 4000.0));
          hmi *= 1.0 + gn2 * (1.0 - h_spot) * net * (0.012 + 0.14 * smoothstep(0.75, 0.12, mu));
        }
      }
      // granulation: convective cells ~1.1 Mm across with dark intergranular lanes, rms contrast ~10 %
      // at disk centre, lower toward the limb; faded out once a cell is under ~2 px (no shimmer)
      float fp = length(fwidth(P));
      float gf = 1.0 - smoothstep(250.0, 600.0, fp);
      gf *= 1.0 - h_spot;                      // no granulation inside spots
      if (gf > 0.0) {
        vec3 q = P / 1100.0;
        q += 0.45 * (vec3(vnoise(q * 0.8), vnoise(q * 0.8 + 19.1), vnoise(q * 0.8 + 37.3)) - 0.5);   // irregular outlines
        vec2 w = worley(q);
        vec2 w2 = worley(q * 2.3 + 17.0);
        // bright domed cores, dark intergranular lanes
        float g = smoothstep(0.0, 0.4, w.y - w.x) * (0.72 + 0.28 * smoothstep(0.75, 0.1, w.x)) * 0.8
                + smoothstep(0.0, 0.45, w2.y - w2.x) * 0.2;
        hmi *= 1.0 + gf * 0.42 * sqrt(mu) * (g - 0.62);
      }
      // mean disk radiance so that the irradiance at 1 AU is 1361 W/m2
      col = vec3(1361.0 / 6.807e-5) / 0.82 * ld * hmi;
    } else {
      vec3 A = texAlbedo(P, d);
      float vis = sunVis(P);
      vec3 ns = n; float shR = 1.0;
      if (uHasRelief == 1) {
        vec2 uvr = lonlatUv(P); vec2 rgx, rgy; eqGrad(P, d, rgx, rgy);
        vec4 rl = textureGrad(uRelief, uvr, rgx, rgy);
        vec2 sl = decSlope(rl.rg);
        vec3 ea = normalize(vec3(-n.y, n.x, 0.0) + vec3(1e-7, 0.0, 0.0));
        ns = normalize(n - sl.x * ea - sl.y * cross(n, ea));
        if (uHasHor == 1 && mu0 > -0.18 && mu0 < 0.65) shR = horizonVis(uvr, rgx, rgy, n, mu0);
      }
      float hzS = 1.0;               // direct + forward-scattered sunlight at the base of the haze
      if (uHzN > 0) {
        float Tsf = exp(-uHz.y * chapCol(length(P), length(P), uHz.x, max(mu0, 0.0)) - uHz2.z / max(mu0, 0.05));
        hzS = (Tsf + (1.0 - Tsf) * 0.6 * dot(uHzW, vec3(0.3333))) * uHzComp;
      }
      vec3 psL = vec3(0.0);
      if (uHasRing == 1 && uSun.z != 0.0) {            // ring shadow on the planet
        float s = -P.z / uSun.z;
        if (s > 0.0) { vec4 rg = ringAt(length((P + s * uSun).xy)); vis *= exp(-rg.a / abs(uSun.z)); }
      }
      // smooth terminator over the solar disk
      float lit = clamp((mu0 + uSunAng) / (2.0 * uSunAng), 0.0, 1.0);
      float m0 = max(mu0, 0.0);
      float aDeg = degrees(alpha_ph);
      vec3 rad;
      if (uStyle == 1 || uStyle == 2) {                  // Minnaert (giants, Venus cloud deck)
        float k = uMinn;
        vec3 base = uStyle == 2 ? vec3(1.0, 0.96, 0.86) : A;
        // Uranus: the bright, whiter north polar cap seen since the 2007 equinox, edge near 50 N, with a
        // faint darker collar around 44 N (HST / Keck / JWST 2015-2024)
        if (uPolarHood == 1) {
          float la = degrees(asin(clamp(n.z, -1.0, 1.0)));
          base *= mix(vec3(1.0), vec3(1.24, 1.22, 1.14), smoothstep(47.0, 57.0, la));
          base *= 1.0 - 0.07 * exp(-pow((la - 44.0) / 3.0, 2.0));
        }
        rad = uEsun / PI * uAlb * base * pow(max(m0, 1e-4), k) * pow(max(mu, 1e-4), k - 1.0) * lit;
      } else if (uStyle == 3) {                          // Titan: haze ball
        float k = 0.95;
        rad = uEsun / PI * uAlb * vec3(0.95, 0.62, 0.30) * pow(max(m0, 1e-4), k) * pow(max(mu, 1e-4), k - 1.0) * lit;
      } else if (uStyle == 4) {
        // Earth: surface + clouds through the atmosphere
        vec2 uv = lonlatUv(P);
        vec2 gx, gy; eqGrad(P, d, gx, gy);
        vec3 land = srgb2lin(textureGrad(uTex, uv, gx, gy).rgb);
        float ocean = textureGrad(uOcean, uv, gx, gy).r;
        float cl = textureGrad(uClouds, uv, gx, gy).r * uCloudAmt;
        cl = cl * cl;
        vec3 surfA = mix(land * 0.9, vec3(0.025, 0.035, 0.05), ocean);
        float r = RG + 0.0;
        vec3 Ts = transmittanceToTop(r + 0.5, max(mu0, -0.2));
        vec3 Tm = transmittanceToTop(r + 0.5, dot(n, uMoonDir));
        float sunLit = max(mu0, 0.0) * vis;
        // cloud shadows: the deck (~6 km up) between this point and the Sun
        if (mu0 > 0.0 && uCloudAmt > 0.0) {
          float cs = textureGrad(uClouds, lonlatUv(P + uSun * (6.0 / max(mu0, 0.1))), gx, gy).r;
          sunLit *= 1.0 - 0.7 * cs * cs * uCloudAmt * (1.0 - cl);
        }
        vec3 E = uEsun * Ts * sunLit + uEmoon * vec3(1.0, 0.95, 0.88) * Tm * max(dot(n, uMoonDir), 0.0);
        // sky irradiance (diffuse) approx from the multiple-scattering LUT
        // skylight: multiple-scattering radiance per unit irradiance x scattering column (Rayleigh + Mie)
        vec3 colm = RAY_S * RAY_H + vec3(MIE_S * MIE_H);
        vec3 Esky = PI * colm * (uEsun * msAt(RG + 0.1, mu0) + uEmoon * msAt(RG + 0.1, dot(n, uMoonDir))) * 4.0 * PI;
        vec3 diffuseA = mix(surfA, vec3(0.75), cl);
        rad = diffuseA / PI * (E + Esky);
        // ocean sun glint (GGX, roughness 0.12, Fresnel 0.02)
        if (ocean > 0.5 && cl < 0.5 && mu0 > 0.0) {
          vec3 hv = normalize(uSun - d);
          float nh = max(dot(n, hv), 0.0), a2 = 0.12 * 0.12 * 0.12 * 0.12;
          float D = a2 / (PI * pow(nh * nh * (a2 - 1.0) + 1.0, 2.0));
          float F = 0.02 + 0.98 * pow(1.0 - max(dot(hv, -d), 0.0), 5.0);
          rad += uEsun * Ts * vis * D * F / (4.0 * max(mu, 0.05)) * (1.0 - cl) * ocean;
        }
        // city lights on the night side (VIIRS DNB scale ~2e-3 W/m2/sr for bright cores)
        float night = smoothstep(0.05, -0.1, mu0);
        rad += textureGrad(uLights, uv, gx, gy).r * 2.0e-3 * uLightsAmt * night * vec3(1.0, 0.72, 0.42) * (1.0 - 0.7 * cl);
      } else {
        // airless: lunar-Lambert (McEwen 1991) + phase darkening + opposition surge
        float Lw = clamp(1.0 - 0.019 * aDeg + 2.42e-4 * aDeg * aDeg - 1.46e-6 * aDeg * aDeg * aDeg, 0.0, 1.0);
        float f = pow(10.0, -0.4 * 0.011 * aDeg) * (1.0 + 0.3 * exp(-aDeg / 5.0)) / 1.3;
        float m0s = max(dot(ns, uSun), 0.0), mus = max(dot(ns, -d), 1e-3);
        float litS = uHasRelief == 1 ? clamp((dot(ns, uSun) + uSunAng) / (2.0 * uSunAng), 0.0, 1.0) * shR : lit;
        rad = uEsun / PI * uAlb * A * f * (Lw * 2.0 * m0s / (m0s + mus) + (1.0 - Lw) * m0s) * litS;
        psL = uPsE / PI * uAlb * A * max(dot(ns, uPsDir), 0.0);
      }
      surf = rad * vis * hzS + psL;
    }
    col = uStyle == 5 ? col : surf;
    alpha = cover;
    col *= cover;
  }
  if (uHzN > 0) {
    vec3 Lh; float Th;
    if (uSkyLut == 1) { vec3 Tl; skyLut(d, hit, Lh, Tl); Th = dot(Tl, vec3(0.3333)); }
    else {
      float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      haze(uO, d, hit ? t0 : 1e30, jit, Lh, Th);
    }
    col = col * Th + Lh;
    alpha = alpha + (1.0 - alpha) * (1.0 - Th);
  }
  // Earth atmosphere (in front of the surface / alone on the limb)
  if (uStyle == 4 && uAtmoOn == 1) {
    vec3 La, Ta;
    if (uSkyLut == 1) skyLut(d, hit, La, Ta);
    else atmosphere(uO, d, hit ? t0 : 1e30, La, Ta);
    float Tg = dot(Ta, vec3(0.3333));
    col = col * Ta + La;
    // seen from outside, the limb haze dims what lies behind it (grey); from the ground, everything
    // behind already carries its own coloured extinction, so the sky only adds in-scattered light
    alpha = hit ? 1.0 : (uGround == 1 ? 0.0 : max(alpha, 1.0 - Tg));
  }
  // rings
  if (uHasRing == 1 && d.z != 0.0) {
    float tr = -uO.z / d.z;
    if (tr > 0.0) {
      vec2 q = (uO + tr * d).xy;
      float r = length(q);
      vec4 rg = ringAt(r);
      if (rg.a > 0.0 && (!hit || tr < t0)) {
        float mu = abs(d.z), mu0 = abs(uSun.z);
        float tau = rg.a;
        vec3 Pr = vec3(q, 0.0);
        // planet shadow on the rings
        float ta, tb; float shadow = hitEllipsoid(Pr, uSun, uRad, ta, tb) && ta > 0.0 ? 0.0 : 1.0;
        shadow *= sunVis(Pr);
        bool litSide = sign(uO.z) == sign(uSun.z);
        float ph = hg(dot(uSun, -d), -0.35) * 4.0 * PI;
        float IF;
        if (litSide) IF = ph * mu0 / (4.0 * (mu + mu0)) * (1.0 - exp(-tau * (1.0 / mu + 1.0 / mu0)));
        else IF = ph * mu0 / (4.0 * (mu0 - mu + 1e-4)) * (exp(-tau / mu0) - exp(-tau / mu));
        vec3 Lr = rg.rgb * max(IF, 0.0) * uEsun / PI * shadow;
        float ar = 1.0 - exp(-tau / mu);
        // antialias thin ring edges radially is handled by the texture filter
        col = Lr + (1.0 - ar) * col;
        alpha = ar + (1.0 - ar) * alpha;
      }
    }
  }
  if (uGround == 1 && uStyle != 4) {                  // extinction by Earth's atmosphere
    vec3 Tr = transmittanceToTop(uCamRAtm, dot(dw, uUp));
    col *= Tr;
  }
  o = vec4(exposeC(col), alpha * uMeterA);
}`;

// Unresolved bodies: a PSF sprite with the disk-integrated flux
export const POINT_FS = HDR + ATMO + TRANS_LOOKUP + EXP + PSF + `
out vec4 o;
uniform vec2 uCenter;          // px
uniform vec3 uFlux;            // W/m2 per channel
uniform float uSigma, uPixSr;  // PSF sigma px, pixel solid angle
uniform int uGround; uniform float uCamRAtm, uAltS;   // ground observer: sin(altitude) of the body
void main() {
  vec2 p = gl_FragCoord.xy - uCenter;
  float psf = psfAt(dot(p, p), uSigma);
  vec3 F = uFlux;
  if (uGround == 1) F *= transmittanceToTop(uCamRAtm, uAltS);
  o = vec4(exposeC(F * psf / uPixSr), 0.0);
}`;

// ---------------------------------------------------------------- orbit lines
export const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aP;       // relative to the orbit's centre body, km / uScale
uniform vec3 uOff;                     // (centre - camera) / uScale
uniform vec3 uCamR, uCamU, uCamF;
uniform vec2 uTan;
uniform vec3 uBodyRel;                 // (body - camera) / uScale: fade the line near its body
out float vFade;
void main() {
  vec3 p = aP + uOff;
  float z = dot(p, uCamF);
  float dBody = length(p - uBodyRel), dCam = length(uBodyRel);
  vFade = smoothstep(0.0, 0.06, dBody / max(dCam, 1e-12));
  if (z <= 1e-9) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); return; }
  gl_Position = vec4(dot(p, uCamR) / (z * uTan.x), dot(p, uCamU) / (z * uTan.y), 0.0, 1.0);
}`;
export const LINE_FS = `#version 300 es
precision highp float;
in float vFade; out vec4 o;
uniform vec4 uColor;
void main() { o = vec4(uColor.rgb * uColor.a * vFade, 0.0); }      // display-referred: fixed brightness`;

// ---------------------------------------------------------------- post
// Metering. Bodies: log radiance weighted by brightness (their lit parts set the exposure).
// Background: log radiance weighted by sqrt(brightness), so a wide dim sky outweighs a small bright
// object. Both centre-weighted; radiances are recovered by dividing out last frame's exposure.
export const LUM_FS = HDR + `
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc, uExpT;
void main() {
  vec4 h = texture(uSrc, vUv);
  vec2 e = max(texture(uExpT, vec2(0.5)).rg, vec2(1e-12));
  float a = clamp(h.a, 0.0, 1.0);
  float ld = max(dot(h.rgb, vec3(0.2126, 0.7152, 0.0722)), 1e-9);
  vec2 q = vUv - 0.5;
  float cw = 0.25 + 0.75 * exp(-dot(q, q) / 0.06);
  float lb = clamp(ld / e.r, 1e-9, 1e8), lg = clamp(ld / e.g, 1e-9, 1e8);
  float wb = a * cw * min(ld, 100.0);
  float wg = (1.0 - a) * cw * sqrt(min(ld, 1e4)) + 1e-6;
  o = vec4(wb * log2(lb), wb, wg * log2(lg), wg);
}`;
// uEyeMode 1: space, background at the eye's dark-adapted exposure uEyeE (stars to ~V 6.8).
// 2: ground, the eye adapts to the sky; a brighter sky raises the star threshold (de Vries-Rose,
//    sqrt law, ~1 mag per 2.5 mag of sky brightening). 0: a camera, one exposure for everything.
export const ADAPT_FS = HDR + `
out vec4 o;
uniform sampler2D uLum, uPrev;
uniform float uDt, uMode, uEyeE, uCapS, uManual;
uniform float uKey;        // body layer key: 0.45 (lit surfaces as mid-tones), higher for the Sun as subject
uniform int uEyeMode;
void main() {
  vec4 m = textureLod(uLum, vec2(0.5), 20.0);
  vec4 prev = texture(uPrev, vec2(0.5));
  float avgG = exp2(m.z / max(m.w, 1e-20));
  // scene key from absolute luminance (Krawczyk 2005); 93 lm/W converts radiance to cd/m2
  float keyG = 0.7 * (1.03 - 2.0 / (2.0 + log(avgG * 93.0 + 1.0) / log(10.0)));
  float eSky = clamp(keyG / max(avgG, 1e-12), 1e-7, 1e6);
  float eBg = uEyeMode == 1 ? uEyeE : uEyeMode == 2 ? min(eSky, uEyeE * min(1.0, sqrt(2.0e-6 / avgG))) : eSky;
  float avgB = m.y > 1e-9 ? exp2(m.x / m.y) : 1.0;
  float eObj = clamp(uKey / avgB, 1e-9, 1e6);
  float eBody = m.y > 1e-9 ? exp(mix(log(eBg), log(eObj), uCapS)) : eBg;
  if (uEyeMode == 0) eBg = eBody;
  if (uMode < 0.5) { eBody = uManual; eBg = uEyeMode == 0 ? uManual : eBg; }
  vec2 e = vec2(eBody, eBg);
  if (prev.r > 0.0 && prev.g > 0.0) e = exp(mix(log(prev.rg), log(e), 1.0 - exp(-uDt * 3.0)));
  o = vec4(e, 0.0, 1.0);
}`;
export const DOWN_FS = HDR + `
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc; uniform vec2 uTexel; uniform int uFirst;
// first pass: clamp each tap (display-referred) so the Sun gives a bounded glare
vec3 tap(vec2 uv, float cmax) { vec3 c = texture(uSrc, uv).rgb; float m = max(c.r, max(c.g, c.b)); return m > cmax ? c * (cmax / m) : c; }
void main() {
  float cmax = uFirst == 1 ? 40.0 : 1e30;
  vec3 c = tap(vUv + uTexel * vec2(-1.0, -1.0), cmax) + tap(vUv + uTexel * vec2(1.0, -1.0), cmax)
         + tap(vUv + uTexel * vec2(-1.0, 1.0), cmax) + tap(vUv + uTexel * vec2(1.0, 1.0), cmax);
  o = vec4(c * 0.25, 1.0);
}`;
export const UP_FS = HDR + `
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc; uniform vec2 uTexel; uniform float uGain;
void main() {
  vec3 c = vec3(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    float w = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0) / 16.0;
    c += w * texture(uSrc, vUv + uTexel * vec2(float(x), float(y))).rgb;
  }
  o = vec4(c * uGain, 1.0);
}`;
export const TONE_FS = HDR + `
in vec2 vUv; out vec4 o;
uniform sampler2D uHdr, uBloom;
uniform float uBloomAmt, uEV;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  float e = exp2(uEV);            // the buffer is already exposed
  vec3 c = texture(uHdr, vUv).rgb + uBloomAmt * texture(uBloom, vUv).rgb;
  c = aces(c * e);
  c = pow(c, vec3(1.0 / 2.2));
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  o = vec4(c + (n - 0.5) / 255.0, 1.0);
}`;

// ---------------------------------------------------------------- sky guides (drawn after tone mapping)
// Display-referred overlays: constellation figures and boundaries as antialiased screen-space quads,
// coordinate grids per pixel. Both pass behind bodies (the HDR alpha is body coverage) and, on the
// ground, stop at the horizon. Directions get the stars' aberration and refraction, so lines meet the
// stars they join.
const APPARENT = `
// catalogue direction -> apparent, as the star shader does it (aberration, then refraction)
vec3 apparent(vec3 d) {
  d = normalize(d + uBeta);
  if (uRefr == 1) {
    float s = dot(d, uUp), alt = asin(clamp(s, -1.0, 1.0));
    if (alt > -0.03) {
      float h = max(degrees(alt), -1.5);
      float R = radians(1.02 / tan(radians(h + 10.3 / (h + 5.11))) / 60.0) * (890.0 / 1010.0) * (283.0 / 285.0);
      vec3 hor = normalize(d - s * uUp);
      d = cos(alt + R) * hor + sin(alt + R) * uUp;
    }
  }
  return d;
}`;
export const SKYLINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aA;        // segment ends, unit vectors (ICRS)
layout(location = 1) in vec3 aB;
layout(location = 2) in vec2 aStar;     // 1 where an end is a star: the figure stops short of it
uniform vec3 uCamR, uCamU, uCamF;
uniform vec2 uTan, uView;               // tan of the half field; framebuffer size, px
uniform vec3 uBeta, uUp;
uniform int uRefr;
uniform float uHalfW, uGap;             // px
out float vD; out float vAlt;
` + APPARENT + `
void main() {
  vec3 a = apparent(aA), b = apparent(aB);
  float altA = dot(a, uUp), altB = dot(b, uUp);
  const float ZN = 1e-4;
  float za = dot(a, uCamF), zb = dot(b, uCamF);
  if (za < ZN && zb < ZN) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 gap = aStar * uGap;
  if (za < ZN) { a = mix(a, b, (ZN - za) / (zb - za)); gap.x = 0.0; }
  else if (zb < ZN) { b = mix(b, a, (ZN - zb) / (za - zb)); gap.y = 0.0; }
  za = dot(a, uCamF); zb = dot(b, uCamF);
  vec2 h = 0.5 * uView;
  vec2 pa = vec2(dot(a, uCamR) / (za * uTan.x), dot(a, uCamU) / (za * uTan.y)) * h;
  vec2 pb = vec2(dot(b, uCamR) / (zb * uTan.x), dot(b, uCamU) / (zb * uTan.y)) * h;
  vec2 dir = pb - pa;
  float L = length(dir);
  dir = L > 1e-4 ? dir / L : vec2(1.0, 0.0);
  pa += dir * min(gap.x, L * 0.3);
  pb -= dir * min(gap.y, L * 0.3);
  float side = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  bool atB = gl_VertexID >= 2;
  float w = uHalfW + 1.0;
  vD = side * w;
  vAlt = atB ? altB : altA;
  gl_Position = vec4(((atB ? pb : pa) + vec2(-dir.y, dir.x) * side * w) / h, 0.0, 1.0);
}`;
export const SKYLINE_FS = `#version 300 es
precision highp float;
in float vD; in float vAlt;
uniform vec4 uColor;                    // display sRGB, opacity
uniform float uHalfW;
uniform sampler2D uHdr;
uniform int uHorizon;
out vec4 o;
void main() {
  float cov = clamp(uHalfW + 0.5 - abs(vD), 0.0, 1.0);
  float m = 1.0 - clamp(texelFetch(uHdr, ivec2(gl_FragCoord.xy), 0).a, 0.0, 1.0);
  if (uHorizon == 1) m *= clamp(vAlt * 600.0 + 0.5, 0.0, 1.0);
  float a = uColor.a * cov * m;
  o = vec4(uColor.rgb * a, a);
}`;
export const GRID_FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform vec3 uCamR, uCamU, uCamF;
uniform vec2 uTan;
uniform vec3 uUp, uBeta;
uniform int uRefr, uHorizon;
uniform mat3 uEq, uEcl, uHor;           // ICRF -> true equator of date, mean ecliptic of date, local horizon (N, E, up)
uniform vec3 uOn;                       // equatorial grid, ecliptic, horizon grid
uniform vec2 uEqSp, uHorSp;             // line spacing, rad: longitude, latitude
uniform float uHalfW, uMinPx;           // px
uniform sampler2D uHdr;
const float PI = 3.14159265;
float cov(float ang, float pix, float hw) { return clamp(hw + 0.5 - ang / pix, 0.0, 1.0); }
// a longitude / latitude grid at v (grid frame): x = ordinary lines, y = the fundamental circle.
// Meridians thin out (spacing doubles) where they crowd towards the poles.
vec2 grid(vec3 v, vec2 sp, float pix) {
  float lat = asin(clamp(v.z, -1.0, 1.0)), lon = atan(v.y, v.x);
  if (lon < 0.0) lon += 2.0 * PI;
  float cl = max(cos(lat), 1e-5);
  float s = sp.x;
  for (int i = 0; i < 8; i++) if (s * cl < uMinPx * pix && s * 2.0 < PI * 0.51) s *= 2.0;
  float dLon = abs(lon - round(lon / s) * s) * cl;
  float dLat = abs(lat - round(lat / sp.y) * sp.y);
  return vec2(max(cov(dLon, pix, uHalfW), cov(dLat, pix, uHalfW)), cov(abs(lat), pix, uHalfW * 1.7));
}
void over(inout vec4 acc, vec3 c, float a) { acc += vec4(c * a, a) * (1.0 - acc.a); }
void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 dA = normalize(uCamF + ndc.x * uTan.x * uCamR + ndc.y * uTan.y * uCamU);   // apparent
  float pix = max(length(dFdx(dA)), length(dFdy(dA)));
  float sA = dot(dA, uUp);
  vec3 d = dA;                          // apparent -> before refraction (Bennett 1982), aberration kept
  if (uRefr == 1) {
    float h = asin(clamp(sA, -1.0, 1.0));
    if (h > -0.03) {
      float hd = max(degrees(h), -1.0);
      float R = radians(1.0 / tan(radians(hd + 7.31 / (hd + 4.4))) / 60.0) * (890.0 / 1010.0) * (283.0 / 285.0);
      vec3 hor = normalize(dA - sA * uUp);
      d = cos(h - R) * hor + sin(h - R) * uUp;
    }
  }
  float m = 1.0 - clamp(texelFetch(uHdr, ivec2(gl_FragCoord.xy), 0).a, 0.0, 1.0);
  float mSky = uHorizon == 1 ? m * clamp(sA / pix + 0.5, 0.0, 1.0) : m;
  float mHor = uHorizon == 1 ? m * clamp((sA / pix + uHalfW * 1.7 + 1.0), 0.0, 1.0) : m;
  vec4 acc = vec4(0.0);
  if (uOn.z > 0.5) { vec2 g = grid(uHor * dA, uHorSp, pix); over(acc, vec3(0.62, 0.86, 0.55), max(g.x * 0.36, g.y * 0.8) * mHor); }
  if (uOn.y > 0.5) { float g = cov(abs(asin(clamp((uEcl * d).z, -1.0, 1.0))), pix, uHalfW * 1.4); over(acc, vec3(1.0, 0.78, 0.38), g * 0.7 * mSky); }
  if (uOn.x > 0.5) { vec2 g = grid(uEq * d, uEqSp, pix); over(acc, vec3(0.45, 0.68, 1.0), max(g.x * 0.36, g.y * 0.75) * mSky); }
  o = acc;
}`;

// ---------------------------------------------------------------- the Sun's outer atmosphere
// Angular structure of the corona on the Sun's rotating frame (a cube map, baked once per face):
// r = latitude offset from the warped neutral line (helmet streamers lie along it), g = radial rays,
// b = streamer brightness along the belt (bundles), a = polar plume threads.
export const CORTEX_FS = HDR + VNOISE + `
in vec2 vUv; out vec4 o;
uniform int uFace;
void main() {
  vec2 q = vUv * 2.0 - 1.0;
  vec3 x = normalize(uFace == 0 ? vec3(1.0, -q.y, -q.x) : uFace == 1 ? vec3(-1.0, -q.y, q.x) : uFace == 2 ? vec3(q.x, 1.0, q.y)
                   : uFace == 3 ? vec3(q.x, -1.0, -q.y) : uFace == 4 ? vec3(q.x, -q.y, 1.0) : vec3(-q.x, -q.y, -1.0));
  float lon = atan(x.y, x.x), lat = asin(clamp(x.z, -1.0, 1.0));
  // heliospheric current sheet in the declining phase of cycle 25: tilted and warped
  float ns = 0.40 * sin(lon + 1.3) + 0.14 * sin(2.0 * lon + 0.4) + 0.12 * (fbm(x * 2.0 + 3.0) - 0.5);
  float amp = smoothstep(0.32, 0.72, fbm(x * 3.0 + 11.0));
  float rays = fbm(x * 14.0) * 0.6 + vnoise(x * 48.0) * 0.4;
  float plume = vnoise(x * 70.0) * 0.6 + vnoise(x * 150.0) * 0.4;
  o = vec4(clamp((lat - ns) / PI + 0.5, 0.0, 1.0), rays, amp, plume);
}`;
// K corona: Thomson scattering of sunlight by free electrons, integrated along the line of sight.
// Electron density: Baumbach-Allen inner terms with Leblanc et al. (1998) outer terms (x 0.82 so the
// point-source scattering matches Baumbach's K brightness near the limb), shaped by streamers,
// coronal holes and plumes. F corona (dust): Baumbach's r^-2.5 term. Chromosphere (off-limb, with
// spicules) emits mostly H-alpha. Everything here is background-layer light.
const CORONA_COMMON = `
uniform mat3 uToBody;          // ICRF -> Sun body frame (rotating)
uniform vec3 uO;               // camera - Sun centre, body frame, solar radii
uniform float uPix;            // rad per pixel
uniform float uRmax;           // solar radii
// ray: body-frame direction, closest approach to the centre, its distance, the camera's distance to it
void coronaRay(out vec3 d, out vec3 C, out float p, out float t0) {
  d = uToBody * viewDir(gl_FragCoord.xy);
  t0 = -dot(uO, d);
  C = uO + t0 * d;
  p = length(C);
}`;
// K corona, half resolution: Thomson scattering of sunlight by free electrons along the line of
// sight. Electron density: Baumbach-Allen inner terms with Leblanc et al. (1998) outer terms (x 0.82
// so the point-source scattering matches Baumbach's K brightness near the limb), shaped by streamers,
// coronal holes and plumes. Output: brightness (K + F) relative to the same without structure.
export const CORK_FS = HDR + SKYDIR + CORONA_COMMON + `
out vec4 o;
uniform samplerCube uCor;
float neC(float r) {           // electrons, 1e14 m^-3
  float r2 = r * r, r4 = r2 * r2, r6 = r4 * r2, r16 = r6 * r6 * r4;
  return 0.82 * (0.0033 / r2 + 0.041 / r4 + 1.55 / r6 + 2.99 / r16);
}
void main() {
  vec3 d, C; float p, t0;
  coronaRay(d, C, p, t0);
  if (p < 0.97 && t0 > 0.0) { o = vec4(1.0, 0.0, 0.0, 0.0); return; }   // well inside the disk: unused
  if (p < 1.0) { C *= 1.0 / max(p, 1e-6); p = 1.0; }      // at the limb: as just outside (the composite masks it)
  if (p > uRmax) { o = vec4(1.0, 0.0, 0.0, 0.0); return; }
  float hq = sqrt(uRmax * uRmax - p * p);
  float ta = max(t0 - hq, 0.0), tb = t0 + hq;
  if (tb <= 0.0) { o = vec4(1.0, 0.0, 0.0, 0.0); return; }
  // t = t0 + p tan(psi): uniform steps in psi crowd the samples where the density peaks
  float pa = atan((ta - t0) / p), pb = atan((tb - t0) / p);
  const int N = 28;
  float dpsi = (pb - pa) / float(N);
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float lodK = log2(uPix / (0.5 * PI / 512.0));
  float sum = 0.0, sum0 = 0.0;
  float psi0 = pa + jit * dpsi;
  vec2 cs0 = vec2(cos(psi0), sin(psi0)), rot = vec2(cos(dpsi), sin(dpsi));   // (cos, sin) of psi, stepped by rotation
  for (int i = 0; i < N; i++) {
    float c = cs0.x, r = p / c, s = p * cs0.y / c;
    cs0 = vec2(cs0.x * rot.x - cs0.y * rot.y, cs0.y * rot.x + cs0.x * rot.y);
    vec3 xh = (C + d * s) / r;
    vec4 S4 = textureLod(uCor, xh, max(lodK + log2(max(t0 + s, 1e-3) / r), 0.0));
    float dl = (S4.r - 0.5) * PI;
    float w = mix(0.42, 0.06, smoothstep(1.15, 2.8, r));          // helmet: wide base, narrow stalk
    float belt = exp(-dl * dl / (w * w));
    float hole = smoothstep(0.55, 0.95, abs(dl));                  // coronal holes, far from the sheet
    float S = mix(0.25 + 4.5 * belt * (0.15 + 0.85 * S4.b), 0.1 + 1.6 * pow(S4.a, 5.0), hole) * (0.65 + 0.7 * S4.g * S4.g);
    float cs = dot(xh, d);
    float om = 2.0 * PI * (1.0 - sqrt(max(1.0 - 1.0 / (r * r), 0.0)));   // solid angle of the Sun
    float k = neC(r) * (1.0 + cs * cs) * om / (c * c);
    sum += k * S; sum0 += k;
  }
  // sigma_T * R_sun * 3 / (16 pi) * 1e14 m^-3
  const float KC = 6.652e-29 * 6.957e8 * 1e14 * 3.0 / (16.0 * PI);
  float K = sum * dpsi * p * KC, K0 = sum0 * dpsi * p * KC;
  float F = 0.0532e-6 * pow(p, -2.5);                              // F corona (dust), Baumbach
  o = vec4((K + F) / (K0 + F), 0.0, 0.0, 0.0);
}`;
// Full resolution: the corona from the half-resolution structure and the chromosphere past the limb
// (with spicules), as background-layer light.
export const CORONA_FS = HDR + ATMO + TRANS_LOOKUP + SKYDIR + VNOISE + CORONA_COMMON + `
out vec4 o;
uniform sampler2D uCorK;       // half-resolution structure ratio
uniform float uLsun;           // mean radiance of the disk, W m^-2 sr^-1
uniform sampler2D uExpT;       // g: background exposure
uniform int uGround; uniform vec3 uUp; uniform float uCamRAtm;
const vec3 HALPHA = vec3(1.0, 0.11, 0.26);   // H-alpha with H-beta and He D3: the chromosphere's pink
void main() {
  vec3 d, C; float p, t0;
  coronaRay(d, C, p, t0);
  // the disk hides what lies behind; within ~1.5 px of the limb its anti-aliased edge lets the rim
  // through, so those rays are moved out to the limb
  if ((p < 1.0 - 1.5 * uPix * max(t0, 0.0) && t0 > 0.0) || p > uRmax) { o = vec4(0.0); return; }
  if (p < 1.0) { C *= 1.0 / max(p, 1e-6); p = 1.0; }
  if (t0 + sqrt(max(uRmax * uRmax - p * p, 0.0)) <= 0.0) { o = vec4(0.0); return; }
  float ratio = texture(uCorK, gl_FragCoord.xy / uView).r;
  float fade = smoothstep(uRmax, uRmax * 0.65, p);
  // physical light (relative to the mean disk radiance): Baumbach's K (x 1.22, the model above) and F
  float L0 = 1.22e-6 * (1.425 * pow(p, -7.0) + 2.565 * pow(p, -17.0)) + 0.0532e-6 * pow(p, -2.5);
  vec3 L = vec3(L0 * ratio * fade);
  // Display. The corona falls ~10^5 from the limb to a few radii and the disk outshines it 10^6: no
  // single exposure shows it. The eye adapts locally, eclipse composites use radially graded filters:
  // the corona is shown relative to the structure-free model at the same radius, on a display profile
  // that falls gently and stays below the disk.
  vec3 G = vec3(ratio * 0.28 * exp(-(p - 1.0) / 0.5) * fade);
  // chromosphere seen past the limb: an emission shell ~1.5 Mm high, spicules make its top ragged
  if (p < 1.04 && t0 > 0.0) {
    float sp = vnoise(C / p * 900.0) * 0.7 + vnoise(C / p * 300.0) * 0.3;
    float H = 0.0013 * (0.4 + 1.4 * sp);
    float ch = exp(-(p - 1.0) / H) * sqrt(p * H / 0.0013);
    L += HALPHA * 4e-5 * ch;
    G += HALPHA * 0.8 * ch;
  }
  // never brighter than the physical light at the background exposure: invisible against a daytime
  // sky, as outside a total eclipse
  vec3 phys = L * uLsun * texture(uExpT, vec2(0.5)).g;
  const vec3 Y = vec3(0.2126, 0.7152, 0.0722);
  vec3 c = G * min(1.0, dot(phys, Y) / max(dot(G, Y), 1e-20));
  if (uGround == 1) c *= transmittanceToTop(uCamRAtm, dot(viewDir(gl_FragCoord.xy), uUp));
  float m = max(c.r, max(c.g, c.b));
  o = vec4(c / (1.0 + m / 1.5), 0.0);
}`;
