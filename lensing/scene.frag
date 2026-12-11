#version 300 es
// Binary neutron star inspiral: per-pixel ray tracing.
// Same physics as blender/build_binary.py (data exported by nsgen/export_web.py).
// Lensing modes:
//   0 off;
//   1 thin lens: exact Schwarzschild deflection per star applied at closest approach (fast, seams
//     where two lenses overlap);
//   2 traced: null geodesics integrated through both stars, x'' = -3 M h^2 x / r^5 per star with
//     h = |x x v| (exact Schwarzschild orbit equation u'' + u = 3 M u^2; superposed for two stars),
//     RK4 with steps 0.2-0.25 x distance to the nearest star (leapfrog where the GW-plane slab forces
//     shorter steps); weak-field tail beyond R_end. Validated against the exact deflection table: < 0.02 deg.
//     Adaptive (uPass 1+2): rays traced on a 4x-coarser grid; full-res pixels interpolate the ray outcome
//     (escape direction / star emission point / plane hit) where the 4 corners agree and the field is smooth,
//     and shade per pixel (sky texture, caps, grid). Elsewhere they trace their own ray.
// Moving stars (optional): stars seen at retarded time along each ray (traced mode) and
// Doppler-shifted surfaces T -> delta T (exact for a blackbody; all modes).
precision highp float;
precision highp int;
precision highp sampler2D;

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 out1;      // coarse pass only (see packTrace)
layout(location = 2) out vec4 out2;

uniform vec2 uRes;
uniform vec2 uJitter;            // sub-pixel offset for progressive anti-aliasing
uniform int uSpp;                // rays per pixel per frame (1, 2, 4)
uniform vec3 uCamPos;
uniform mat3 uCamBasis;          // columns: right, up, forward
uniform float uTanHF;
uniform float uT;                // real time relative to contact [s]

uniform sampler2D uInsp;         // N x 1: (phi_orb, x, a_km, f_gw), uniform in t
uniform float uInspT0, uInspDT;
uniform int uInspN;
uniform sampler2D uDefl;         // N x 2: deflection(u = R_inf/b) per star
uniform int uDeflN;
uniform sampler2D uSky;
uniform mat3 uSkyRot;
uniform float uSkyScale;

// orbit at time uT (stars at retarded times are extrapolated with omega)
uniform float uPhi, uOmega, uA;
uniform float uSFac[2];          // +m2/M, -m1/M
uniform float uSM[2];            // GM/c^2 [km]
uniform float uSR[2];            // coordinate radius [km]
uniform float uEpsC[2];          // (1 + k2) (M'/M) R^3: tidal elongation = uEpsC / a^3
uniform float uSpin[2];          // spin angle at uT
uniform float uSP[2];            // spin period [s]
uniform float uSRinf[2], uSU[2], uSAlpha[2], uSChi[2], uSTpole[2], uSTcap[2], uSTeff[2];
uniform vec3 uCapC[4], uCapE1[4], uCapE2[4];
uniform float uCapF[36];
uniform vec3 uRGB[31];
uniform float uLogTLo, uLogTHi, uKmax, uT0V;

uniform float uXc, uAmp, uRmax, uLam0, uLbar, uLamLoc;
uniform vec3 uGWPos, uGWNeg;
uniform float uGWStrength;

uniform int uLensMode;
uniform int uPass;               // 0 direct, 1 coarse grid (traced mode), 2 adaptive full resolution
uniform highp sampler2D uCo0, uCo1, uCo2;
uniform float uPlane, uGrid, uTides, uMoving;
uniform float uExposure, uStarBright, uMott;

const float PI = 3.14159265359;
const float C_KM = 299792.458;
const int MAX_STEPS = 400;

// ------------------------------------------------------------------ tables
vec4 insp(float t) {
    float x = clamp((t - uInspT0) / uInspDT, 0.0, float(uInspN - 1) - 1e-3);
    int i = int(x);
    return mix(texelFetch(uInsp, ivec2(i, 0), 0), texelFetch(uInsp, ivec2(i + 1, 0), 0), fract(x));
}

float defl(int k, float u) {
    float x = clamp((u - 1e-6) / (1.0 - 1e-6), 0.0, 1.0) * float(uDeflN - 1);
    int i = min(int(x), uDeflN - 2);
    return mix(texelFetch(uDefl, ivec2(i, k), 0).r, texelFetch(uDefl, ivec2(i + 1, k), 0).r, x - float(i));
}

vec3 sky(vec3 d) {
    vec3 s = uSkyRot * d;
    vec2 uv = vec2(atan(s.y, -s.x) / (2.0 * PI) + 0.5, atan(s.z, length(s.xy)) / PI + 0.5);
    return textureLod(uSky, uv, 0.0).rgb * uSkyScale;
}

// ------------------------------------------------------------------ stars: state at time uT + dt
struct Star { vec3 p; vec3 n; float eps; float spin; vec3 beta; };

Star starAt(int k, float dt) {
    float ph = uPhi + uOmega * dt;
    vec3 e = vec3(cos(ph), sin(ph), 0.0);
    Star s;
    s.p = uSFac[k] * uA * e;
    s.n = e;
    s.eps = uEpsC[k] / (uA * uA * uA) * uTides;
    s.spin = uSpin[k] + 2.0 * PI * dt / uSP[k];
    s.beta = uSFac[k] * uA * uOmega / C_KM * vec3(-e.y, e.x, 0.0);
    return s;
}

// ray vs tidally stretched sphere of radius Rs: semi-axes Rs(1+eps) along n, Rs(1-eps/2) across
bool ellipsoidHit(Star s, float Rs, vec3 o, vec3 d, out float t, out vec3 N) {
    float a1 = Rs * (1.0 + s.eps), a2 = Rs * (1.0 - 0.5 * s.eps);
    vec3 q = o - s.p;
    float k1 = 1.0 / a1 - 1.0 / a2;
    vec3 qs = q / a2 + k1 * dot(q, s.n) * s.n;
    vec3 ds = d / a2 + k1 * dot(d, s.n) * s.n;
    float A = dot(ds, ds), B = dot(qs, ds), Cc = dot(qs, qs) - 1.0;
    vec3 p;
    if (Cc <= 0.0) {          // origin already inside (a moving star can step over the ray end): hit here
        t = 0.0;
        p = q;
    } else {
        float disc = B * B - A * Cc;
        if (disc < 0.0) return false;
        t = (-B - sqrt(disc)) / A;
        if (t <= 0.0) return false;
        p = q + d * t;
    }
    N = normalize(p / (a2 * a2) + (1.0 / (a1 * a1) - 1.0 / (a2 * a2)) * dot(p, s.n) * s.n);
    return true;
}

float hash3(vec3 p) {
    p = fract(p * 0.3183099 + 0.1) * 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float vnoise(vec3 x) {
    vec3 i = floor(x), f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}

float fbm(vec3 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; }
    return s / 0.96875;
}

vec3 bbColor(float T) {
    float x = clamp((log(T) / log(10.0) - uLogTLo) / (uLogTHi - uLogTLo), 0.0, 1.0) * 30.0;
    int i = min(int(x), 29);
    return mix(uRGB[i], uRGB[i + 1], x - float(i));
}

float planckRel(float T, float T0, float Tref) {
    return (exp(T0 / Tref) - 1.0) / (exp(T0 / T) - 1.0);
}

vec3 toBody(vec3 v, float spin) {    // world -> spinning body frame
    float c = cos(spin), s = sin(spin);
    return vec3(c * v.x + s * v.y, -s * v.x + c * v.y, v.z);
}

float doppler(Star st, vec3 nObs) {          // delta = 1 / (gamma (1 - beta.n)); blackbody: T -> delta T
    if (uMoving < 0.5) return 1.0;
    return sqrt(max(1.0 - dot(st.beta, st.beta), 1e-6)) / (1.0 - dot(st.beta, nObs));
}

// S: emission point in the spinning body frame (unit); delta: Doppler factor
vec3 starShadeB(int k, vec3 S, float delta) {
    float a = uSAlpha[k];
    float c = dot(S, vec3(sin(a), 0.0, cos(a)));
    float c2 = c * c;
    float cosT2 = 4.0 * c2 / (1.0 + 3.0 * c2);
    float Tbg = pow(cosT2 * (1.0 - uSChi[k]) + uSChi[k], 0.25) * uSTpole[k];
    Tbg *= 1.0 + (fbm(S * 6.0 + float(k) * 7.31) - 0.5) * 2.0 * uMott;
    float w = 0.0;
    for (int j = 0; j < 2; j++) {
        int ci = 2 * k + j;
        float ang = acos(min(dot(S, uCapC[ci]), 1.0));
        float ph = atan(dot(S, uCapE2[ci]), dot(S, uCapE1[ci]));
        float tb = uCapF[9 * ci];
        for (int m = 1; m <= 4; m++) {
            tb += uCapF[9 * ci + 2 * m - 1] * cos(float(m) * ph) + uCapF[9 * ci + 2 * m] * sin(float(m) * ph);
        }
        w += 1.0 - smoothstep(0.6, 1.4, ang / tb);
    }
    float Tc = uSTcap[k] / 1e6, Tb = Tbg / 1e6;
    float T = pow(w * Tc * Tc * Tc * Tc + Tb * Tb * Tb * Tb, 0.25) * 1e6 * delta;
    return bbColor(T) * planckRel(T, uT0V, uSTeff[k]) * uStarBright * uKmax;
}

// S: emission point (unit, world-aligned, star-centred); nObs: photon direction toward observer
vec3 starShade(int k, Star st, vec3 S, vec3 nObs) {
    return starShadeB(k, toBody(S, st.spin), doppler(st, nObs));
}

vec3 halo(int k, float dist) {       // soft glow (presentation), dist = closest approach - R_inf
    return bbColor(uSTeff[k]) * uStarBright * 0.35 * exp(-max(dist, 0.0) / (0.35 * uSRinf[k]));
}

// ------------------------------------------------------------------ GW plane
float planeW(float r) {
    float w = clamp((r - uLbar) / (2.0 * uLbar), 0.0, 1.0);
    return w * w * (3.0 - 2.0 * w) * clamp((uRmax - r) / (0.15 * uRmax), 0.0, 1.0);
}

float planeH(vec2 p) {
    float r = length(p);
    float w = planeW(r);
    if (w <= 0.0) return 0.0;
    vec4 I = insp(uT - r / C_KM);
    return I.y / uXc * cos(2.0 * (I.x - atan(p.y, p.x))) * w;
}

float gridLine(float v, float fw) {
    float dist = 0.5 - abs(fract(v) - 0.5);
    float lw = 0.018;
    return (1.0 - smoothstep(lw, lw + max(fw, 1e-4), dist)) * clamp(0.06 / max(fw, 0.06), 0.0, 1.0);
}

float planeL(float pathLen, vec3 d) { return pathLen / max(abs(d.z), 0.08); }

vec3 planeShade(vec3 p, float pl) {
    float r = length(p.xy);
    float w = planeW(r);
    float h = planeH(p.xy);
    vec3 col = h < 0.0 ? mix(vec3(0.05, 0.05, 0.07), uGWNeg, -h) : mix(vec3(0.05, 0.05, 0.07), uGWPos, h);
    float foot = pl * 2.0 * uTanHF / uRes.y;
    float lines = 0.0;
    if (uGrid > 0.5) {
        lines = max(gridLine(r / (uLam0 / 8.0), foot / (uLam0 / 8.0)),
                    gridLine(atan(p.y, p.x) * 36.0 / PI, foot / max(r * PI / 36.0, 1e-3)));
    }
    return col * (abs(h) * 0.5 + lines * 0.6 + 0.04) * w * uGWStrength;
}

float planeG(vec3 q) { return q.z - uAmp * planeH(q.xy); }

// first crossing of the displaced plane on the straight segment o + t d, t in [t0, t1]
bool planeHit(vec3 o, vec3 d, float t0, float t1, out vec3 hit) {
    float H = abs(uAmp) * 1.05 + 1e-3;
    if (abs(d.z) < 1e-7) return false;
    float ta = (-H - o.z) / d.z, tb = (H - o.z) / d.z;
    float lo = max(t0, min(ta, tb)), hi = min(t1, max(ta, tb));
    float A = dot(d.xy, d.xy), B = dot(o.xy, d.xy), Cc = dot(o.xy, o.xy) - uRmax * uRmax;
    float disc = B * B - A * Cc;
    if (disc < 0.0 || A < 1e-12) return false;
    float sq = sqrt(disc);
    lo = max(lo, (-B - sq) / A);
    hi = min(hi, (-B + sq) / A);
    if (lo >= hi) return false;
    int N = int(clamp(ceil((hi - lo) / (uLamLoc / 12.0)), 8.0, 56.0));   // >= 12 samples per GW wavelength
    float dt = (hi - lo) / float(N);
    float tp = lo;
    float gp = planeG(o + d * tp);
    for (int i = 1; i <= N; i++) {
        float tc = lo + dt * float(i);
        float g = planeG(o + d * tc);
        if (sign(g) != sign(gp)) {
            float a = tp, b = tc;
            for (int j = 0; j < 7; j++) {
                float m = 0.5 * (a + b);
                float gm = planeG(o + d * m);
                if (sign(gm) == sign(gp)) { a = m; gp = gm; } else { b = m; }
            }
            hit = o + d * (0.5 * (a + b));
            return true;
        }
        tp = tc;
        gp = g;
    }
    return false;
}

// ------------------------------------------------------------------ mode 0/1: straight + thin lens
vec3 renderThin(vec3 o, vec3 d) {
    vec3 col = vec3(0.0);
    bool planeDone = uPlane < 0.5;
    Star st[2];
    st[0] = starAt(0, 0.0);
    st[1] = starAt(1, 0.0);
    int first = dot(st[0].p - o, d) <= dot(st[1].p - o, d) ? 0 : 1;
    int nl = uLensMode == 1 ? 2 : 0;
    for (int i = 0; i <= 2; i++) {
        bool last = i >= nl;
        int k = i == 0 ? first : 1 - first;
        float tk = dot(st[k].p - o, d);
        float lensT = last ? 1e6 : max(tk, 0.0);
        int hk = -1;
        float th = 1e9, t;
        vec3 N, Nk;
        for (int j = 0; j < 2; j++) {
            if (ellipsoidHit(st[j], uSRinf[j], o, d, t, Nk) && t < th) { th = t; hk = j; N = Nk; }
        }
        bool hitS = hk >= 0 && th <= lensT;
        vec3 ph;
        if (!planeDone && planeHit(o, d, 0.0, hitS ? th : lensT, ph)) {
            col += planeShade(ph, planeL(length(ph - uCamPos), d));
            planeDone = true;
        }
        if (hitS) {
            // Beloborodov (2002) on the apparent sphere: image angle -> emission point
            vec3 V = -d;
            float cosA = max(dot(N, V), 0.0);
            float cpsi = max(1.0 - (1.0 - cosA) / (1.0 - uSU[hk]), -1.0);
            float spsi = sqrt(max(1.0 - cpsi * cpsi, 0.0));
            vec3 tv = N - V * cosA;
            vec3 tdir = dot(tv, tv) > 1e-12 ? normalize(tv) : vec3(0.0);
            return col + starShade(hk, st[hk], normalize(V * cpsi + tdir * spsi), -d);
        }
        if (last) break;
        vec3 qv = o + d * tk - st[k].p;
        float b = max(length(qv), 1e-6);
        if (tk > 0.0) col += halo(k, b - uSRinf[k]);
        float frac = 0.5 * (1.0 + tk / sqrt(tk * tk + b * b));
        float dl = defl(k, min(uSRinf[k] / b, 1.0)) * frac;
        o += d * max(tk, 0.0);
        d = normalize(d * cos(dl) - (qv / b) * sin(dl));
    }
    return col + sky(d);
}

// ------------------------------------------------------------------ mode 2: traced null geodesics
vec3 accel(vec3 x, vec3 v, Star s0, Star s1) {
    vec3 q0 = x - s0.p, q1 = x - s1.p;
    vec3 c0 = cross(q0, v), c1 = cross(q1, v);
    float r0 = length(q0), r1 = length(q1);
    return -3.0 * (uSM[0] * dot(c0, c0) * q0 / pow(r0, 5.0) + uSM[1] * dot(c1, c1) * q1 / pow(r1, 5.0));
}

// star state one path length ds further along the ray (earlier emission time; linear in ds)
Star advance(Star st, float ds) {
    st.p -= uMoving * st.beta * ds;
    return st;
}

// nearest star hit on the chord a -> a + d L (bounding-sphere culled); th = path length incl. sOff.
// Solved in the star's frame: relative position q + (d + beta) s, exact for straight star motion.
void segHits(Star s0, Star s1, vec3 a, vec3 d, float L, float sOff, inout float th, inout int hk, inout vec3 hp) {
    float t;
    vec3 Nk;
    vec3 d0 = d + uMoving * s0.beta, d1 = d + uMoving * s1.beta;
    if (length(a - s0.p) < 1.2 * L + 1.6 * uSR[0] && ellipsoidHit(s0, uSR[0], a, d0, t, Nk) && t <= L && sOff + t < th) {
        th = sOff + t; hk = 0; hp = a + d0 * t - s0.p;
    }
    if (length(a - s1.p) < 1.2 * L + 1.6 * uSR[1] && ellipsoidHit(s1, uSR[1], a, d1, t, Nk) && t <= L && sOff + t < th) {
        th = sOff + t; hk = 1; hp = a + d1 * t - s1.p;
    }
}

// Bilinear interpolation error of the deflection across a block of 4 px, for a ray with closest approach b
// at path length s (block width in impact parameter db = 4 thp s): second difference of the exact
// Schwarzschild deflection alpha(b) / 8. Unsafe if > 0.25 px, or if the block reaches the apparent limb.
bool strongField(int k, float b, float s, float thp) {
    float R = uSRinf[k], db = 4.0 * thp * s;
    if (b - db < 1.02 * R) return true;
    float d2 = defl(k, R / (b + db)) - 2.0 * defl(k, R / b) + defl(k, R / (b - db));
    return abs(d2) > 2.0 * thp;
}

// outcome of one traced ray; shading is separate so outcomes can be interpolated
struct Trace {
    int k;          // -1 sky, 0/1 star hit, 2 captured / out of steps
    bool plane;     // crossed the GW plane in front of the outcome
    vec3 v;         // sky: escape direction; star: emission point in the body frame
    vec3 pp;        // plane hit point
    float pl;       // plane: path length / |d.z|
    vec3 halo;
    float delta;    // star: Doppler factor
    bool unsafe;    // strong-field or limb ray: neighbours must not interpolate through it
};

Trace trace(vec3 o, vec3 d) {
    Trace tr;
    tr.k = 2; tr.plane = false; tr.v = vec3(0.0); tr.pp = vec3(0.0); tr.pl = 0.0;
    tr.halo = vec3(0.0); tr.delta = 1.0; tr.unsafe = false;
    float thp = 2.0 * uTanHF / uRes.y;               // pixel angle
    float sm0 = 0.0, sm1 = 0.0;                      // path length at closest approach
    bool planeDone = uPlane < 0.5;
    float H = abs(uAmp) * 1.05 + 1e-3;
    float D0 = length(uCamPos);
    float Rend = max(1500.0, 1.05 * uRmax);
    float Mtot = uSM[0] + uSM[1];
    vec3 x = o, v = d;
    float s = 0.0;                                   // path length from the camera
    float gp = planeG(x);
    float dmin0 = 1e9, dmin1 = 1e9;
    bool escaped = false;
    for (int i = 0; i < MAX_STEPS; i++) {
        float dt = -uMoving * (s - D0) / C_KM;      // retarded time (camera-centre arrival = uT)
        Star s0 = starAt(0, dt), s1 = starAt(1, dt);
        float r0 = length(x - s0.p), r1 = length(x - s1.p);
        if (r0 < dmin0) { dmin0 = r0; sm0 = s; }
        if (r1 < dmin1) { dmin1 = r1; sm1 = s; }
        float rr = min(r0 / uSRinf[0], r1 / uSRinf[1]), rmin = min(r0, r1);
        // step: RK4 at 0.2-0.25 r (validated < 0.02 deg); where the GW-plane slab forces shorter steps,
        // leapfrog is accurate enough (its validated schedule 0.04-0.25 r) and half the cost
        float h = clamp(0.2 * sqrt(rr), 0.2, 0.25) * rmin;
        if (!planeDone && abs(x.z) < 2.0 * H && dot(x.xy, x.xy) < uRmax * uRmax) h = min(h, uLamLoc / 6.0);
        vec3 xn, vn;
        Star m0 = advance(s0, 0.5 * h), m1 = advance(s1, 0.5 * h);   // lenses at mid-step time
        if (h <= clamp(0.04 * sqrt(rr), 0.04, 0.25) * rmin) {
            vec3 vh = v + 0.5 * h * accel(x, v, m0, m1);
            xn = x + h * vh;
            vn = vh + 0.5 * h * accel(xn, vh, m0, m1);
        } else {
            vec3 a1 = accel(x, v, m0, m1);
            vec3 v2 = v + 0.5 * h * a1;
            vec3 a2 = accel(x + 0.5 * h * v, v2, m0, m1);
            vec3 v3 = v + 0.5 * h * a2;
            vec3 a3 = accel(x + 0.5 * h * v2, v3, m0, m1);
            vec3 v4 = v + h * a3;
            vec3 a4 = accel(x + h * v3, v4, m0, m1);
            xn = x + h / 6.0 * (v + 2.0 * (v2 + v3) + v4);
            vn = v + h / 6.0 * (a1 + 2.0 * (a2 + a3) + a4);
        }
        vec3 seg = xn - x;
        float L = length(seg);
        vec3 dir = seg / L;
        // star hits: two chords through the cubic-Hermite midpoint (keeps the limb exact with long steps)
        int hk = -1;
        float th = 1e9;
        vec3 hp, hd = dir;
        if (min(r0 - 1.6 * uSR[0], r1 - 1.6 * uSR[1]) < 1.2 * L) {
            vec3 xm = 0.5 * (x + xn) + h * (v - vn) / 8.0;
            vec3 da = xm - x, db = xn - xm;
            float La = length(da), Lb = length(db);
            segHits(s0, s1, x, da / La, La, 0.0, th, hk, hp);
            if (hk >= 0) hd = da / La;
            else { segHits(advance(s0, La), advance(s1, La), xm, db / Lb, Lb, La, th, hk, hp); hd = db / Lb; }
        }
        // plane crossing on this segment (sign change, then bisection); g = z outside the slab
        if (!planeDone) {
            float g = (abs(x.z) > H && abs(xn.z) > H && x.z * xn.z > 0.0) ? xn.z : planeG(xn);
            if (sign(g) != sign(gp)) {
                float a = 0.0, b = L, ga = gp;
                for (int j = 0; j < 7; j++) {
                    float m = 0.5 * (a + b);
                    float gm = planeG(x + dir * m);
                    if (sign(gm) == sign(ga)) { a = m; ga = gm; } else { b = m; }
                }
                float tp = 0.5 * (a + b);
                if (hk < 0 || tp < th) {
                    tr.plane = true; tr.pp = x + dir * tp; tr.pl = planeL(s + tp, dir);
                    planeDone = true;
                }
            }
            gp = g;
        }
        if (hk >= 0) {
            Star sh = advance(s0, th);
            if (hk == 1) sh = advance(s1, th);
            vec3 Sw = normalize(hp);
            tr.k = hk; tr.v = toBody(Sw, sh.spin); tr.delta = doppler(sh, -hd);
            // near the limb the emission point varies fast; the other star may lens strongly
            tr.unsafe = dot(Sw, -hd) < 0.35 ||
                        strongField(1 - hk, hk == 0 ? dmin1 : dmin0, hk == 0 ? sm1 : sm0, thp);
            return tr;
        }
        s += L;
        x = xn;
        v = vn;
        if (dot(x, x) > Rend * Rend && dot(x, v) > 0.0) { escaped = true; break; }
    }
    tr.halo = halo(0, dmin0 - uSR[0] * 1.2) + halo(1, dmin1 - uSR[1] * 1.2);
    tr.unsafe = strongField(0, dmin0, sm0, thp) || strongField(1, dmin1, sm1, thp);
    if (!escaped) return tr;                         // captured / out of steps
    // weak-field tail of a point mass Mtot at the origin, from x to infinity
    vec3 vn = normalize(v);
    float z = dot(x, vn);
    vec3 pc = x - vn * z;
    float b = max(length(pc), 1e-3);
    float dl = 2.0 * Mtot / b * (1.0 - z / sqrt(z * z + b * b));
    vn = normalize(vn * cos(dl) - (pc / b) * sin(dl));
    vec3 ph;
    if (!planeDone && planeHit(x, vn, 0.0, 1e6, ph)) { tr.plane = true; tr.pp = ph; tr.pl = planeL(s + length(ph - x), vn); }
    tr.k = -1; tr.v = vn;
    return tr;
}

vec3 shadeTrace(Trace tr) {
    vec3 col = tr.plane ? planeShade(tr.pp, tr.pl) : vec3(0.0);
    if (tr.k == 0 || tr.k == 1) return col + starShadeB(tr.k, tr.v, tr.delta);
    col += tr.halo;
    if (tr.k < 0) col += sky(tr.v);
    return col;
}

// ------------------------------------------------------------------ adaptive: coarse grid + interpolation
// pack: code = (k + 1) + 4 plane + 8 unsafe
void packTrace(Trace tr) {
    float code = float(tr.k + 1) + (tr.plane ? 4.0 : 0.0) + (tr.unsafe ? 8.0 : 0.0);
    outColor = vec4(tr.v, code);
    out1 = vec4(tr.pp, tr.pl);
    out2 = vec4(tr.halo, tr.delta);
}

// p: full-res pixel position without jitter (corner (i, j) of the coarse grid sits at 4 (i, j) + 0.5)
bool interpTrace(vec2 p, out Trace tr) {
    vec2 g = (p - 0.5) / 4.0;
    ivec2 i0 = clamp(ivec2(floor(g)), ivec2(0), textureSize(uCo0, 0) - 2);
    vec2 f = g - vec2(i0);
    vec4 a00 = texelFetch(uCo0, i0, 0), a10 = texelFetch(uCo0, i0 + ivec2(1, 0), 0);
    vec4 a01 = texelFetch(uCo0, i0 + ivec2(0, 1), 0), a11 = texelFetch(uCo0, i0 + ivec2(1, 1), 0);
    float code = a00.w;
    if (code >= 8.0 || a10.w != code || a01.w != code || a11.w != code) return false;
    float thp = 2.0 * uTanHF / uRes.y;
    int k = int(mod(code, 4.0)) - 1;
    tr.k = k; tr.plane = code >= 4.0; tr.unsafe = false;
    tr.v = mix(mix(a00.xyz, a10.xyz, f.x), mix(a01.xyz, a11.xyz, f.x), f.y);
    if (k < 2) {                                     // backstop against jumps (accuracy: strongField)
        float lim = cos(k < 0 ? 0.1 : 0.15);
        if (min(dot(a00.xyz, a11.xyz), dot(a10.xyz, a01.xyz)) < lim) return false;
        tr.v = normalize(tr.v);
    }
    vec4 b00 = texelFetch(uCo1, i0, 0), b10 = texelFetch(uCo1, i0 + ivec2(1, 0), 0);
    vec4 b01 = texelFetch(uCo1, i0 + ivec2(0, 1), 0), b11 = texelFetch(uCo1, i0 + ivec2(1, 1), 0);
    vec4 B = mix(mix(b00, b10, f.x), mix(b01, b11, f.x), f.y);
    if (tr.plane && max(distance(b00.xyz, b11.xyz), distance(b10.xyz, b01.xyz)) > 8.0 * thp * B.w) return false;
    tr.pp = B.xyz; tr.pl = B.w;
    vec4 C = mix(mix(texelFetch(uCo2, i0, 0), texelFetch(uCo2, i0 + ivec2(1, 0), 0), f.x),
                 mix(texelFetch(uCo2, i0 + ivec2(0, 1), 0), texelFetch(uCo2, i0 + ivec2(1, 1), 0), f.x), f.y);
    tr.halo = C.rgb; tr.delta = C.w;
    return true;
}



// ------------------------------------------------------------------ main
vec3 tonemap(vec3 c) {             // ACES fit (Narkowicz 2015) -> sRGB
    c *= exp2(uExposure) * 0.8;
    c = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), 0.0, 1.0);
    return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

vec3 rayDir(vec2 p) {
    vec2 ndc = (2.0 * (p + uJitter) - uRes) / uRes.y;
    return normalize(uCamBasis * vec3(ndc * uTanHF, 1.0));
}

void main() {
    if (uPass == 1) {                                 // coarse grid: one traced ray per 4x4 block corner
        packTrace(trace(uCamPos, rayDir(4.0 * (gl_FragCoord.xy - 0.5) + 0.5)));
        return;
    }
    // rotated-grid sub-pixel offsets
    vec2 offs[4] = vec2[4](vec2(0.125, 0.375), vec2(-0.375, 0.125), vec2(0.375, -0.125), vec2(-0.125, -0.375));
    vec3 acc = vec3(0.0);
    for (int i = 0; i < 4; i++) {
        if (i >= uSpp) break;
        vec2 p = gl_FragCoord.xy + (uSpp == 1 ? vec2(0.0) : offs[i]);
        vec3 c;
        if (uLensMode == 2) {
            Trace tr;
            if (uPass != 2 || !interpTrace(p, tr)) tr = trace(uCamPos, rayDir(p));
            c = shadeTrace(tr);
        } else {
            c = renderThin(uCamPos, rayDir(p));
        }
        acc += tonemap(c);
    }
    outColor = vec4(acc / float(uSpp), 1.0);
    out1 = vec4(0.0);
    out2 = vec4(0.0);
}
