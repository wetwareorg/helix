// Minimal zero-dependency canonical `web1` parser and Q30 `exact_forward` evaluator.
// Byte-identical to `wetwareorg/web` `ref/web.py` (§2–§3) and `catalog/vectors/ref/web1.py`.

const MAX_BYTES = 64 * 1024;
const ACT_SINE = 1;
const DTYPE_F16 = 1;
const LEVELS = 256;
const EXACT_Q = 30n;
const WEIGHT_Q = 24n;
const SINE_BITS = 16n;
const PI = 314159265358979323846264338327950288419716939937510582097494459n;
const PI_SCALE = 10n ** 62n;
const TURN = ((1n << 98n) * PI_SCALE + PI) / (2n * PI);
const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xffffffffn;
const MASK_WQ = (1n << WEIGHT_Q) - 1n;
const HALF_WQ = 1n << (WEIGHT_Q - 1n);

export class WebRefusal extends Error {
  constructor(readonly code: string, detail = "") {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type UnpackedWeb1 = {
  grid: number[];
  dOut: number;
  hidden: number;
  omega0: number;
  w1: bigint[][];
  b1: bigint[];
  w2: bigint[][];
  b2: bigint[];
  w3: bigint[][];
  b3: bigint[];
};

function readU16LE(blob: Uint8Array, offset: number): number {
  return blob[offset] | (blob[offset + 1] << 8);
}

function f16BitsToQ24(bits: number): bigint {
  const sign = (bits >> 15) & 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0x1f) throw new WebRefusal("bad_weight", "NaN or infinity");
  let val: bigint;
  if (exp === 0) {
    if (frac === 0) {
      if (sign) throw new WebRefusal("bad_weight", "negative zero");
      return 0n;
    }
    val = BigInt(frac);
  } else {
    val = BigInt(1024 + frac) << BigInt(exp - 1);
  }
  return sign ? -val : val;
}

export function unpackWeb1(blob: Uint8Array): UnpackedWeb1 {
  if (blob.length > MAX_BYTES) throw new WebRefusal("too_large", `${blob.length} bytes`);
  if (blob.length < 8) throw new WebRefusal("truncated");
  if (blob[0] !== 0x77 || blob[1] !== 0x65 || blob[2] !== 0x62 || blob[3] !== 0x31) {
    throw new WebRefusal("bad_magic");
  }
  const act = blob[4];
  const omega0 = readU16LE(blob, 5);
  const dIn = blob[7];
  if (act !== ACT_SINE || omega0 < 1 || omega0 > 255 || (dIn !== 1 && dIn !== 2 && dIn !== 3)) {
    throw new WebRefusal("bad_header", "activation, omega0, or rank");
  }
  const headerLen = 12 + 2 * dIn;
  if (blob.length < headerLen) throw new WebRefusal("truncated");
  const grid: number[] = [];
  for (let i = 0; i < dIn; i++) grid.push(readU16LE(blob, 8 + 2 * i));
  const dOut = blob[8 + 2 * dIn];
  const hidden = readU16LE(blob, 9 + 2 * dIn);
  const dtype = blob[11 + 2 * dIn];
  if (Math.min(...grid) < 2 || (dOut !== 1 && dOut !== 3) || hidden < 1 || hidden > 256 || dtype !== DTYPE_F16) {
    throw new WebRefusal("bad_header", "grid, channels, width, or dtype");
  }
  let pos = headerLen;
  const readVec = (len: number): bigint[] => {
    const end = pos + 2 * len;
    if (end > blob.length) throw new WebRefusal("truncated");
    const out: bigint[] = new Array(len);
    for (let i = 0; i < len; i++) out[i] = f16BitsToQ24(readU16LE(blob, pos + 2 * i));
    pos = end;
    return out;
  };
  const readMat = (rows: number, cols: number): bigint[][] => {
    const flat = readVec(rows * cols);
    const out: bigint[][] = new Array(rows);
    for (let r = 0; r < rows; r++) out[r] = flat.slice(r * cols, (r + 1) * cols);
    return out;
  };
  const w1 = readMat(dIn, hidden);
  const b1 = readVec(hidden);
  const w2 = readMat(hidden, hidden);
  const b2 = readVec(hidden);
  const w3 = readMat(hidden, dOut);
  const b3 = readVec(dOut);
  if (pos !== blob.length) throw new WebRefusal("trailing_bytes");
  return { grid, dOut, hidden, omega0, w1, b1, w2, b2, w3, b3 };
}

function rdiv(a: bigint, b: bigint): bigint {
  // Floor division matching Python divmod(a, b) with b > 0, then round half to even.
  let q = a / b;
  let r = a % b;
  if (r < 0n) {
    r += b;
    q -= 1n;
  }
  const twice = 2n * r;
  if (twice > b || (twice === b && (q & 1n) !== 0n)) q += 1n;
  return q;
}

const SINE_N = Number(1n << SINE_BITS);
const SINE_QUARTER = SINE_N / 4;
const SINE_HALF = SINE_N / 2;
const SINE_THREE_QUARTERS = (3 * SINE_N) / 4;
const SINE_PREC = 200n;
let cachedQuarterSin: BigInt64Array | null = null;

function quarterSin(k: number): bigint {
  if (!cachedQuarterSin) {
    cachedQuarterSin = new BigInt64Array(SINE_QUARTER + 1);
    cachedQuarterSin.fill(-1n);
  }
  const hit = cachedQuarterSin[k];
  if (hit >= 0n) return hit;
  const x = (2n * PI * BigInt(k) << SINE_PREC) / (PI_SCALE << SINE_BITS);
  let s = 0n;
  let term = x;
  let j = 1n;
  while (term !== 0n) {
    s += term;
    const denom = ((j + 1n) * (j + 2n)) << (2n * SINE_PREC);
    // Python floor division on negative numerators
    const num = -term * x * x;
    let next = num / denom;
    if (num % denom !== 0n && num < 0n) next -= 1n;
    term = next;
    j += 2n;
  }
  const value = (s + (1n << (SINE_PREC - EXACT_Q - 1n))) >> (SINE_PREC - EXACT_Q);
  cachedQuarterSin[k] = value;
  return value;
}

function sineAt(k: number): bigint {
  const m = k % SINE_N;
  if (m <= SINE_QUARTER) return quarterSin(m);
  if (m <= SINE_HALF) return quarterSin(SINE_HALF - m);
  if (m <= SINE_THREE_QUARTERS) return -quarterSin(m - SINE_HALF);
  return -quarterSin(SINE_N - m);
}

const axes = new Map<number, bigint[]>();
/** The §3 axis of size n in Q30: round_half_even((2i - (n - 1)) 2^30 / (n - 1)). */
function exactAxis(n: number): bigint[] {
  const hit = axes.get(n);
  if (hit) return hit;
  const out: bigint[] = new Array(n);
  const denom = BigInt(n - 1);
  for (let i = 0; i < n; i++) out[i] = rdiv((2n * BigInt(i) - denom) << EXACT_Q, denom);
  axes.set(n, out);
  return out;
}

function exactSinScalar(z: bigint): bigint {
  const a = z < 0n ? -z : z;
  let ph = ((a * TURN) >> 64n) & MASK64;
  if (z < 0n) ph = (-ph) & MASK64;
  const idx = Number(ph >> (64n - SINE_BITS));
  const frac = (ph >> (32n - SINE_BITS)) & MASK32;
  const s0 = sineAt(idx);
  const s1 = sineAt(idx + 1);
  return s0 + (((s1 - s0) * frac) >> 32n);
}

function exactMatmulVec(h: bigint[], w: bigint[][]): bigint[] {
  const cols = w[0].length;
  const out: bigint[] = new Array(cols);
  for (let c = 0; c < cols; c++) {
    let hi = 0n;
    let lo = 0n;
    for (let r = 0; r < h.length; r++) {
      const hv = h[r];
      const wv = w[r][c];
      hi += hv * (wv >> WEIGHT_Q);
      lo += hv * (wv & MASK_WQ);
    }
    out[c] = hi + ((lo + HALF_WQ) >> WEIGHT_Q);
  }
  return out;
}

function exactLevelScalar(y: bigint): number {
  const n = (y + (1n << EXACT_Q)) * 255n;
  const q = n >> (EXACT_Q + 1n);
  const r = n & ((1n << (EXACT_Q + 1n)) - 1n);
  const half = 1n << EXACT_Q;
  let v = q + (r > half || (r === half && (q & 1n) === 1n) ? 1n : 0n);
  if (v < 0n) v = 0n;
  if (v > 255n) v = 255n;
  return Number(v);
}

function exactForward(w: UnpackedWeb1, points: number, at: (i: number) => bigint[]): Uint8Array {
  const shift = EXACT_Q - WEIGHT_Q;
  const omega0 = BigInt(w.omega0);
  const b1s = w.b1.map(v => v << shift);
  const b2s = w.b2.map(v => v << shift);
  const b3s = w.b3.map(v => v << shift);
  const out = new Uint8Array(points * w.dOut);
  let pos = 0;
  for (let i = 0; i < points; i++) {
    const z1 = exactMatmulVec(at(i), w.w1);
    const h1 = z1.map((v, j) => exactSinScalar(omega0 * (v + b1s[j])));
    const z2 = exactMatmulVec(h1, w.w2);
    const h2 = z2.map((v, j) => exactSinScalar(v + b2s[j]));
    const y = exactMatmulVec(h2, w.w3);
    for (let j = 0; j < b3s.length; j++) out[pos++] = exactLevelScalar(y[j] + b3s[j]);
  }
  return out;
}

export function applyStageUnpacked(w: UnpackedWeb1, srcLevels: Uint8Array): Uint8Array {
  const dIn = w.grid.length;
  if (!w.grid.every(g => g === LEVELS)) throw new WebRefusal("bad_stage", "stage grid must be 256 per channel");
  if (!srcLevels.length || srcLevels.length % dIn !== 0) {
    throw new WebRefusal("bad_stage", "source levels length must be divisible by input channels");
  }
  const axis = exactAxis(LEVELS);
  return exactForward(w, srcLevels.length / dIn, i => {
    const x: bigint[] = new Array(dIn);
    for (let k = 0; k < dIn; k++) x[k] = axis[srcLevels[i * dIn + k]];
    return x;
  });
}

/** The largest grid exactDecode evaluates, in output bytes: a pinned volume past it is not a port source. */
export const MAX_DECODE_BYTES = 1 << 20;

/** `exact_decode`: the web's own grid as uint8 levels, row-major over grid + (dOut,), in Q30 integers. */
export function exactDecodeUnpacked(w: UnpackedWeb1): Uint8Array {
  const grid = w.grid;
  const ax = grid.map(exactAxis);
  const points = grid.reduce((a, b) => a * b, 1);
  if (points * w.dOut > MAX_DECODE_BYTES) throw new WebRefusal("too_large", `decodes to ${points * w.dOut} bytes`);
  return exactForward(w, points, i => {
    const x: bigint[] = new Array(grid.length);
    for (let k = grid.length - 1; k >= 0; k--) {
      x[k] = ax[k][i % grid[k]];
      i = Math.floor(i / grid[k]);
    }
    return x;
  });
}

export function exactDecode(blob: Uint8Array): Uint8Array {
  return exactDecodeUnpacked(unpackWeb1(blob));
}

export function applyStage(pinBlob: Uint8Array, srcLevels: Uint8Array): Uint8Array {
  return applyStageUnpacked(unpackWeb1(pinBlob), srcLevels);
}
