// Ephemeris, time scales and orientation models for the solar-system explorer.
//
// Positions: Chebyshev tables from precompute/ephem.py (our N-body simulation, initialised from and
// validated against JPL Horizons). km, ICRF axes, solar-system barycentre origin, TDB.
// Orientation: IAU WGCCRE pole and prime-meridian models (Archinal et al. 2011/2018). Earth uses
// IAU 2006 precession, the leading IAU 2000B nutation terms and the Earth Rotation Angle.

export const DEG = Math.PI / 180;
export const C_KM_S = 299792.458;
export const AU = 149597870.7;
const J2000 = 2451545.0;

// ------------------------------------------------------------------ vectors (plain arrays)
export const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
};
// 3x3 matrices as row-major arrays of 9
export const m3 = {
  mulv: (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]],
  tmulv: (m, v) => [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]],
  mul: (a, b) => {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[3 * i + j] = a[3 * i] * b[j] + a[3 * i + 1] * b[3 + j] + a[3 * i + 2] * b[6 + j];
    return r;
  },
  T: (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]],
  rx: (a) => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; },
  ry: (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; },
  rz: (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1]; },
};

// ------------------------------------------------------------------ time
// The app keeps time as JD(UTC). TT = UTC + 69.184 s (37 leap seconds, none announced after 2016);
// TDB - TT (< 2 ms) and UT1 - UTC (< 0.9 s) are neglected.
export const TT_UTC = 69.184;
export const jdTT = (jdUtc) => jdUtc + TT_UTC / 86400;
export function jdFromDate(d) { return d.getTime() / 86400000 + 2440587.5; }
export function dateFromJd(jd) { return new Date((jd - 2440587.5) * 86400000); }

// ------------------------------------------------------------------ ephemeris tables
export class Ephemeris {
  constructor(meta, buf) {
    this.meta = meta;
    this.data = new Float64Array(buf);
    this.jd0 = meta.jd0_tdb;
    this.span = meta.span_days;
    this.tab = {};
    for (const [k, l] of Object.entries(meta.layout)) {
      const edges = this.data.subarray(l.off, l.off + l.nseg + 1);
      const coef = this.data.subarray(l.off + l.nseg + 1, l.off + l.nseg + 1 + l.nseg * l.n * 3);
      this.tab[k] = { ...l, edges, coef, last: 0 };
    }
    this.gm = meta.gm;
    this.systems = meta.systems;
    this.delta = meta.delta;
    this.sysOf = {};
    for (const [b, keys] of Object.entries(meta.systems)) for (const k of keys) this.sysOf[k] = b;
  }
  range() { return [this.jd0 - this.span, this.jd0 + this.span]; }

  // position (and velocity, km/day) of table k relative to its parent at t (days from jd0)
  _evalTab(k, t, wantVel) {
    const T = this.tab[k];
    const e = T.edges;
    let i = T.last;
    if (!(t >= e[i] && t <= e[i + 1])) {
      let lo = 0, hi = T.nseg - 1;
      if (t <= e[0]) i = 0; else if (t >= e[T.nseg]) i = T.nseg - 1;
      else { while (lo < hi) { const m = (lo + hi + 1) >> 1; if (e[m] <= t) lo = m; else hi = m - 1; } i = lo; }
      T.last = i;
    }
    const a = e[i], b = e[i + 1];
    const x = Math.max(-1, Math.min(1, (2 * t - a - b) / (b - a)));
    const n = T.n, base = i * n * 3;
    const p = [0, 0, 0], v = [0, 0, 0];
    // Clenshaw would be faster; n <= 14 so direct recursion is fine
    let T0 = 1, T1 = x, U0 = 0, U1 = 1;        // T_k and derivatives T'_k
    for (let k = 0; k < n; k++) {
      let Tk, dTk;
      if (k === 0) { Tk = 1; dTk = 0; } else if (k === 1) { Tk = x; dTk = 1; } else {
        Tk = 2 * x * T1 - T0; dTk = 2 * T1 + 2 * x * U1 - U0;
        T0 = T1; T1 = Tk; U0 = U1; U1 = dTk;
      }
      for (let c = 0; c < 3; c++) {
        const co = T.coef[base + k * 3 + c];
        p[c] += co * Tk;
        if (wantVel) v[c] += co * dTk;
      }
    }
    if (wantVel) { const s = 2 / (b - a); v[0] *= s; v[1] *= s; v[2] *= s; }
    return [p, v];
  }

  // Barycentric (SSB) state of every body at JD(TDB). Returns {key: {p:[km], v:[km/s]}}
  states(jdTdb) {
    const t = Math.max(-this.span, Math.min(this.span, jdTdb - this.jd0));
    const out = {};
    const tab = (k) => this._evalTab(k, t, true);
    for (const k of this.meta.level1) {
      if (k === "moon") continue;
      const [p, v] = tab(k);
      out[k] = { p, v: v3.mul(v, 1 / 86400) };
    }
    { const [p, v] = tab("moon"); out.moon = { p: v3.add(out.earth.p, p), v: v3.add(out.earth.v, v3.mul(v, 1 / 86400)) }; }
    for (const [b, keys] of Object.entries(this.systems)) {
      const B = out[b], d = this.delta[b];
      const mp = this.gm[keys[0]];
      let sp = [0, 0, 0], sv = [0, 0, 0];
      for (const k of keys.slice(1)) {
        const [p, v] = tab(k);
        const vs = v3.mul(v, 1 / 86400);
        out[k] = { p: v3.add(v3.add(B.p, d), p), v: v3.add(B.v, vs) };
        sp = v3.add(sp, v3.mul(p, this.gm[k])); sv = v3.add(sv, v3.mul(vs, this.gm[k]));
      }
      out[keys[0]] = { p: v3.add(v3.add(B.p, d), v3.mul(sp, -1 / mp)), v: v3.add(B.v, v3.mul(sv, -1 / mp)) };
    }
    return out;
  }
}

// ------------------------------------------------------------------ IAU orientation models
// Each returns [alpha0, delta0, W] in degrees for T (Julian centuries TDB) and d (days TDB) from J2000.
const sin = (x) => Math.sin(x * DEG), cos = (x) => Math.cos(x * DEG);
const ROT = {
  sun: (T, d) => [286.13, 63.87, 84.176 + 14.1844000 * d],
  mercury: (T, d) => [281.0103 - 0.0328 * T, 61.4155 - 0.0049 * T, 329.5988 + 6.1385108 * d],
  venus: (T, d) => [272.76, 67.16, 160.20 - 1.4813688 * d],
  earth: (T, d) => [0.00 - 0.641 * T, 90.00 - 0.557 * T, 190.147 + 360.9856235 * d],   // overridden by earthMatrix()
  moon: (T, d) => {
    const E = [0, 125.045 - 0.0529921 * d, 250.089 - 0.1059842 * d, 260.008 + 13.0120009 * d, 176.625 + 13.3407154 * d,
      357.529 + 0.9856003 * d, 311.589 + 26.4057084 * d, 134.963 + 13.0649930 * d, 276.617 + 0.3287146 * d,
      34.226 + 1.7484877 * d, 15.134 - 0.1589763 * d, 119.743 + 0.0036096 * d, 239.961 + 0.1643573 * d, 25.053 + 12.9590088 * d];
    const a = 269.9949 + 0.0031 * T - 3.8787 * sin(E[1]) - 0.1204 * sin(E[2]) + 0.0700 * sin(E[3]) - 0.0172 * sin(E[4])
      + 0.0072 * sin(E[6]) - 0.0052 * sin(E[10]) + 0.0043 * sin(E[13]);
    const dd = 66.5392 + 0.0130 * T + 1.5419 * cos(E[1]) + 0.0239 * cos(E[2]) - 0.0278 * cos(E[3]) + 0.0068 * cos(E[4])
      - 0.0029 * cos(E[6]) + 0.0009 * cos(E[7]) + 0.0008 * cos(E[10]) - 0.0009 * cos(E[13]);
    const W = 38.3213 + 13.17635815 * d - 1.4e-12 * d * d + 3.5610 * sin(E[1]) + 0.1208 * sin(E[2]) - 0.0642 * sin(E[3])
      + 0.0158 * sin(E[4]) + 0.0252 * sin(E[5]) - 0.0066 * sin(E[6]) - 0.0047 * sin(E[7]) - 0.0046 * sin(E[8])
      + 0.0028 * sin(E[9]) + 0.0052 * sin(E[10]) + 0.0040 * sin(E[11]) + 0.0019 * sin(E[12]) - 0.0044 * sin(E[13]);
    return [a, dd, W];
  },
  mars: (T, d) => [317.269202 - 0.10927547 * T, 54.432516 - 0.05827105 * T, 176.049863 + 350.891982443297 * d],
  phobos: (T, d) => {
    const M1 = 169.51 - 0.4357640 * d, M2 = 192.93 + 1128.4096700 * d + 8.864 * T * T;
    return [317.67 - 0.108 * T + 1.79 * sin(M1), 52.90 - 0.061 * T - 1.08 * cos(M1),
      35.06 + 1128.8445850 * d + 8.864 * T * T - 1.42 * sin(M1) - 0.78 * sin(M2)];
  },
  deimos: (T, d) => {
    const M3 = 53.47 - 0.0181510 * d;
    return [316.65 - 0.108 * T + 2.98 * sin(M3), 53.52 - 0.061 * T - 1.78 * cos(M3),
      79.41 + 285.1618970 * d - 0.520 * T * T - 2.58 * sin(M3) + 0.19 * cos(M3)];
  },
  jupiter: (T, d) => [268.056595 - 0.006499 * T, 64.495303 + 0.002413 * T, 284.95 + 870.5360000 * d],
  io: (T, d) => { const J = jupArgs(T); return [268.05 - 0.009 * T + 0.094 * sin(J[3]) + 0.024 * sin(J[4]), 64.50 + 0.003 * T + 0.040 * cos(J[3]) + 0.011 * cos(J[4]), 200.39 + 203.4889538 * d - 0.085 * sin(J[3]) - 0.022 * sin(J[4])]; },
  europa: (T, d) => { const J = jupArgs(T); return [268.08 - 0.009 * T + 1.086 * sin(J[4]) + 0.060 * sin(J[5]) + 0.015 * sin(J[6]) + 0.009 * sin(J[7]), 64.51 + 0.003 * T + 0.468 * cos(J[4]) + 0.026 * cos(J[5]) + 0.007 * cos(J[6]) + 0.002 * cos(J[7]), 36.022 + 101.3747235 * d - 0.980 * sin(J[4]) - 0.054 * sin(J[5]) - 0.014 * sin(J[6]) - 0.008 * sin(J[7])]; },
  ganymede: (T, d) => { const J = jupArgs(T); return [268.20 - 0.009 * T - 0.037 * sin(J[4]) + 0.431 * sin(J[5]) + 0.091 * sin(J[6]), 64.57 + 0.003 * T - 0.016 * cos(J[4]) + 0.186 * cos(J[5]) + 0.039 * cos(J[6]), 44.064 + 50.3176081 * d + 0.033 * sin(J[4]) - 0.389 * sin(J[5]) - 0.082 * sin(J[6])]; },
  callisto: (T, d) => { const J = jupArgs(T); return [268.72 - 0.009 * T - 0.068 * sin(J[5]) + 0.590 * sin(J[6]) + 0.010 * sin(J[8]), 64.83 + 0.003 * T - 0.029 * cos(J[5]) + 0.254 * cos(J[6]) - 0.004 * cos(J[8]), 259.51 + 21.5710715 * d + 0.061 * sin(J[5]) - 0.533 * sin(J[6]) - 0.009 * sin(J[8])]; },
  saturn: (T, d) => [40.589 - 0.036 * T, 83.537 - 0.004 * T, 38.90 + 810.7939024 * d],
  mimas: (T, d) => { const S = satArgs(T); return [40.66 - 0.036 * T + 13.56 * sin(S[3]), 83.52 - 0.004 * T - 1.53 * cos(S[3]), 333.46 + 381.9945550 * d - 13.48 * sin(S[3]) - 44.85 * sin(S[5])]; },
  enceladus: (T, d) => [40.66 - 0.036 * T, 83.52 - 0.004 * T, 6.32 + 262.7318996 * d],
  tethys: (T, d) => { const S = satArgs(T); return [40.66 - 0.036 * T + 9.66 * sin(S[4]), 83.52 - 0.004 * T - 1.09 * cos(S[4]), 8.95 + 190.6979085 * d - 9.60 * sin(S[4]) + 2.23 * sin(S[5])]; },
  dione: (T, d) => [40.66 - 0.036 * T, 83.52 - 0.004 * T, 357.6 + 131.5349316 * d],
  rhea: (T, d) => { const S = satArgs(T); return [40.38 - 0.036 * T + 3.10 * sin(S[6]), 83.55 - 0.004 * T - 0.35 * cos(S[6]), 235.16 + 79.6900478 * d - 3.08 * sin(S[6])]; },
  titan: (T, d) => [39.4827, 83.4279, 186.5855 + 22.5769768 * d],
  hyperion: (T, d) => [40.0, 60.0, 0.0 + 27.0 * d],          // chaotic tumbling: no IAU model (illustrative spin)
  iapetus: (T, d) => [318.16 - 3.949 * T, 75.03 - 1.143 * T, 355.2 + 4.5379572 * d],
  uranus: (T, d) => [257.311, -15.175, 203.81 - 501.1600928 * d],
  miranda: (T, d) => { const U = uraArgs(T); return [257.43 + 4.41 * sin(U[11]) - 0.04 * sin(2 * U[11]), -15.08 + 4.25 * cos(U[11]) - 0.02 * cos(2 * U[11]), 30.70 - 254.6906892 * d - 1.27 * sin(U[12]) + 0.15 * sin(2 * U[12]) + 1.15 * sin(U[11]) - 0.09 * sin(2 * U[11])]; },
  ariel: (T, d) => [257.43, -15.10, 156.22 - 142.8356681 * d],
  umbriel: (T, d) => [257.43, -15.10, 108.05 - 86.8688923 * d],
  titania: (T, d) => [257.43, -15.10, 77.74 - 41.3514316 * d],
  oberon: (T, d) => [257.43, -15.10, 6.77 - 26.7394932 * d],
  neptune: (T, d) => { const N = 357.85 + 52.316 * T; return [299.36 + 0.70 * sin(N), 43.46 - 0.51 * cos(N), 249.978 + 541.1397757 * d - 0.48 * sin(N)]; },
  triton: (T, d) => {
    const N7 = 177.85 + 52.316 * T;
    const sa = [-32.35, -6.28, -2.08, -0.74, -0.28, -0.11, -0.07, -0.02, -0.01];
    const cd = [22.55, 2.10, 0.55, 0.16, 0.05, 0.02, 0.01, 0, 0];
    const sw = [22.25, 6.73, 2.05, 0.74, 0.28, 0.11, 0.05, 0.02, 0.01];
    let a = 299.36, dd = 41.17, W = 296.53 - 61.2572637 * d;
    for (let k = 1; k <= 9; k++) { a += sa[k - 1] * sin(k * N7); dd += cd[k - 1] * cos(k * N7); W += sw[k - 1] * sin(k * N7); }
    return [a, dd, W];
  },
  nereid: (T, d) => [269.0, 69.0, 0.0 + 745.2 * d],          // 11.6 h period (K2 light curve); pole unknown
  pluto: (T, d) => [132.993, -6.163, 302.695 + 56.3625225 * d],
  charon: (T, d) => [132.993, -6.163, 122.695 + 56.3625225 * d],
  ceres: (T, d) => [291.418, 66.764, 170.650 + 952.1532 * d],
};
function jupArgs(T) { return [0, 0, 0, 283.90 + 4850.7 * T, 355.80 + 1191.3 * T, 119.90 + 262.1 * T, 229.80 + 64.3 * T, 352.25 + 2382.6 * T, 113.35 + 6070.0 * T]; }
function satArgs(T) { return [0, 0, 0, 177.40 - 36505.5 * T, 300.00 - 7225.9 * T, 316.45 + 506.2 * T, 345.20 - 1016.3 * T]; }
function uraArgs(T) { const U = new Array(13).fill(0); U[11] = 102.23 - 2024.22 * T; U[12] = 316.41 + 2863.96 * T; return U; }

// ICRF -> body-fixed rotation (rows: body x (prime meridian), y, z (north pole)), for JD(TDB)
export function bodyMatrix(key, jdTdb) {
  if (key === "earth") return earthMatrix(jdTdb - TT_UTC / 86400);
  const d = jdTdb - J2000, T = d / 36525;
  const [a, dd, W] = ROT[key](T, d);
  return m3.mul(m3.rz(W * DEG), m3.mul(m3.rx((90 - dd) * DEG), m3.rz((90 + a) * DEG)));
}
export function poleOf(key, jdTdb) {
  const m = bodyMatrix(key, jdTdb);
  return [m[6], m[7], m[8]];
}

// ------------------------------------------------------------------ Earth orientation
// GCRS -> ITRS ignoring polar motion: R3(ERA) * [CIO-based] approximated by the equinox-based
// R3(GAST) * N * P with IAU 2006 precession and the largest nutation terms (~0.1" overall).
function nutation(T) {
  // IAU 2000B leading terms: [l, l', F, D, Om multipliers, dpsi sin (0.1 uas), deps cos (0.1 uas)]
  const L = (134.96340251 + 1717915923.2178 / 3600 * T) * DEG;
  const Lp = (357.52910918 + 129596581.0481 / 3600 * T) * DEG;
  const F = (93.27209062 + 1739527262.8478 / 3600 * T) * DEG;
  const D = (297.85019547 + 1602961601.2090 / 3600 * T) * DEG;
  const Om = (125.04455501 - 6962890.5431 / 3600 * T) * DEG;
  const terms = [
    [0, 0, 0, 0, 1, -172064161, -174666, 92052331, 9086],
    [0, 0, 2, -2, 2, -13170906, -1675, 5730336, -3015],
    [0, 0, 2, 0, 2, -2276413, -234, 978459, -485],
    [0, 0, 0, 0, 2, 2074554, 207, -897492, 470],
    [0, 1, 0, 0, 0, 1475877, -3633, 73871, -184],
    [0, 1, 2, -2, 2, -516821, 1226, 224386, -677],
    [1, 0, 0, 0, 0, 711159, 73, -6750, 0],
    [0, 0, 2, 0, 1, -387298, -367, 200728, 18],
    [1, 0, 2, 0, 2, -301461, -36, 129025, -63],
    [0, -1, 2, -2, 2, 215829, -494, -95929, 299],
    [0, 0, 2, -2, 1, 128227, 137, -68982, -9],
    [-1, 0, 2, 0, 2, 123457, 11, -53311, 32],
    [-1, 0, 0, 2, 0, 156994, 10, -1235, 0],
    [1, 0, 0, 0, 1, 63110, 63, -33228, 0],
    [-1, 0, 0, 0, 1, -57976, -63, 31429, 0],
  ];
  let dpsi = 0, deps = 0;
  for (const t of terms) {
    const arg = t[0] * L + t[1] * Lp + t[2] * F + t[3] * D + t[4] * Om;
    dpsi += (t[5] + t[6] * T) * Math.sin(arg);
    deps += (t[7] + t[8] * T) * Math.cos(arg);
  }
  const as = DEG / 3600 * 1e-7;
  return [dpsi * as, deps * as];
}
// precession (IAU 2006, classical zeta, z, theta) and nutation (IAU 2000B-like series above)
function precNut(jdUtc) {
  const jdTt = jdTT(jdUtc), T = (jdTt - J2000) / 36525;
  const asec = DEG / 3600;
  const zeta = (2.650545 + 2306.083227 * T + 0.2988499 * T * T + 0.01801828 * T ** 3) * asec;
  const z = (-2.650545 + 2306.077181 * T + 1.0927348 * T * T + 0.01826837 * T ** 3) * asec;
  const theta = (2004.191903 * T - 0.4294934 * T * T - 0.04182264 * T ** 3) * asec;
  const P = m3.mul(m3.rz(-z), m3.mul(m3.ry(theta), m3.rz(-zeta)));
  const eps0 = (84381.406 - 46.836769 * T - 0.0001831 * T * T) * asec;
  const [dpsi, deps] = nutation(T);
  const N = m3.mul(m3.rx(-(eps0 + deps)), m3.mul(m3.rz(-dpsi), m3.rx(eps0)));
  return { T, P, N, eps0, dpsi, deps };
}
// ICRF -> true equator and equinox of date (rows): apparent right ascension and declination
export function trueEquatorMatrix(jdUtc) { const { P, N } = precNut(jdUtc); return m3.mul(N, P); }
// ICRF -> mean ecliptic and equinox of date (rows)
export function eclipticOfDateMatrix(jdUtc) { const { P, eps0 } = precNut(jdUtc); return m3.mul(m3.rx(eps0), P); }
export function earthMatrix(jdUtc) {
  const { T, P, N, eps0, dpsi, deps } = precNut(jdUtc);
  const asec = DEG / 3600;
  // GMST (IAU 2006, UT1 ~ UTC) + equation of the equinoxes
  const du = jdUtc - J2000;
  const era = 2 * Math.PI * ((0.7790572732640 + 1.00273781191135448 * du) % 1);
  const gmst = era + (0.014506 + 4612.156534 * T + 1.3915817 * T * T) * asec;
  const gast = gmst + dpsi * Math.cos(eps0 + deps);
  return m3.mul(m3.rz(gast), m3.mul(N, P));
}
export function meanObliquity(jdUtc) {
  const T = (jdTT(jdUtc) - J2000) / 36525;
  return (84381.406 - 46.836769 * T) / 3600 * DEG;
}

// geodetic (deg, deg, km) -> ITRS position (km), WGS84
export function geodeticToItrs(latDeg, lonDeg, hKm) {
  const a = 6378.137, f = 1 / 298.257223563, e2 = f * (2 - f);
  const la = latDeg * DEG, lo = lonDeg * DEG;
  const N = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
  return [(N + hKm) * Math.cos(la) * Math.cos(lo), (N + hKm) * Math.cos(la) * Math.sin(lo), (N * (1 - e2) + hKm) * Math.sin(la)];
}

// atmospheric refraction (Saemundsson 1986), apparent - true altitude in radians, for true alt (rad)
export function refraction(altTrue, pressureMbar = 890, tempC = 12) {
  const h = Math.max(altTrue / DEG, -1.5);
  const Rarc = 1.02 / Math.tan((h + 10.3 / (h + 5.11)) * DEG);
  return (Rarc / 60) * DEG * (pressureMbar / 1010) * (283 / (273 + tempC));
}
