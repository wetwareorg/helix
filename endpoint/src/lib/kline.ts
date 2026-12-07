// Local replay of `deep1` compositions and `kline1` K-lines (wetwareorg/web contract §16–§17), so a reactor can
// derive a `port/1` trust cone from K-lines it has recalled itself. Only integer critics are replayed: a K-line
// scored by the default PSNR critic is refused here, because float log10 is not bit-identical across runtimes.
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { hex, unhex, utf8 } from "./bytes";
import { applyStageUnpacked, exactDecodeUnpacked, unpackWeb1, WebRefusal, type UnpackedWeb1 } from "./web";

const LEVELS = 256;
const MAX_STAGES = 64;
export const RECALL = 2;
export const CRITIC_PROGRAM = (name: string) =>
  `trace1-critic/1 recall=2 uses=replayed utility=${name} rises=strict size=16`;
export const INV_MAE_2DP = "1b015f716524e9939d7b94cc3d8385a980811b5e351d92a69f3c5bd8862cb6ff";

export type KlineCode = "bad_kline" | "unknown_critic" | "unpinned" | "root_mismatch" | "bad_stage" | "mismatch";
export class KlineRefusal extends Error {
  constructor(readonly code: KlineCode, detail = "") { super(detail ? `${code}: ${detail}` : code); }
}

const digest = (b: Uint8Array) => hex(sha256(b));

/** `inv-mae-2dp` in cents: 25500 - round_half_even(100 sum|a - t| / n), or null when the lengths differ. */
export function invMae2dp(levels: Uint8Array, target: Uint8Array): number | null {
  if (levels.length !== target.length || !levels.length) return null;
  let s = 0;
  for (let i = 0; i < levels.length; i++) s += Math.abs(levels[i] - target[i]);
  const n = levels.length;
  let q = Math.floor((100 * s) / n);
  const r = 100 * s - q * n;
  if (2 * r > n || (2 * r === n && q % 2 === 1)) q += 1;
  return 25500 - q;
}

export function fmtCents(c: number | null): string {
  return c === null ? "none" : `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
}

const rises = (after: number | null, before: number | null) => after !== null && (before === null || after > before);

type Webs = (root: string) => Uint8Array | undefined;
export type Composed = { head: string; levels: Uint8Array[]; d: number[]; grid: number[] };

function unpack(blob: Uint8Array): UnpackedWeb1 {
  try {
    return unpackWeb1(blob);
  } catch (e) {
    if (e instanceof WebRefusal) throw new KlineRefusal("bad_stage", e.message);
    throw e;
  }
}

/** `deep.compose` and `deep.record`'s head: stage 0 decoded on its own grid, each later stage on the interface. */
export function compose(blobs: Uint8Array[], decoded = new Map<string, Uint8Array>()): Composed {
  if (blobs.length < 1 || blobs.length > MAX_STAGES) throw new KlineRefusal("bad_stage", `${blobs.length} stages`);
  const ws = blobs.map(unpack);
  for (let i = 1; i < ws.length; i++) {
    if (ws[i].grid.length !== ws[i - 1].dOut || !ws[i].grid.every(g => g === LEVELS))
      throw new KlineRefusal("bad_stage", `stage ${i} does not read the interface of stage ${i - 1}`);
  }
  const r0 = digest(blobs[0]);
  let first = decoded.get(r0);
  if (!first) decoded.set(r0, first = exactDecodeUnpacked(ws[0]));
  const levels = [first];
  for (const w of ws.slice(1)) levels.push(applyStageUnpacked(w, levels[levels.length - 1]));
  let h = sha256(utf8("deep1"));
  for (let i = 0; i < blobs.length; i++) h = sha256(concatBytes(h, unhex(digest(blobs[i])), sha256(levels[i])));
  return { head: hex(h), levels, d: ws.map(w => w.dOut), grid: ws[0].grid };
}

export function klineHead(roots: string[]): string {
  let h = sha256(utf8("kline1"));
  for (const r of roots) h = sha256(concatBytes(h, unhex(r)));
  return hex(h);
}

/** A use's inputs and target levels; `shape` is the target's grid + (d,), by default the deep net's output shape. */
export type KlineUse = { inputs: Uint8Array[]; target: Uint8Array; shape?: number[] };
export type ReplayedUse = { deep: string; levels: Uint8Array; d: number; supports: boolean };
export type Replayed = { head: string; critic: string; recalled: boolean; uses: ReplayedUse[] };

const HEADER = /^%kline1 stages=([1-9][0-9]?) in=([13]) out=([13]) uses=(0|[1-9][0-9]*)(?: critic=([0-9a-f]{64}))?$/;

/** Replay a kline1 record from local webs and targets; refuses unless it re-renders byte for byte. */
export function replayKline(text: string, webs: Webs, uses: KlineUse[], decoded = new Map<string, Uint8Array>()): Replayed {
  if (!text.endsWith("\n") || text.includes("\r")) throw new KlineRefusal("bad_kline", "lines must end with LF");
  const lines = text.slice(0, -1).split("\n");
  const m = HEADER.exec(lines[0]);
  if (!m) throw new KlineRefusal("bad_kline", "header");
  if (m[5] !== INV_MAE_2DP) throw new KlineRefusal("unknown_critic", m[5] ?? "psnr-2dp is not replayed in integers");
  const n = Number(m[1]);
  if (n > MAX_STAGES || lines.length !== 2 + n + Number(m[4])) throw new KlineRefusal("bad_kline", "stage or use count");
  const roots: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = new RegExp(`^%stage ${i} web=([0-9a-f]{64}) d=[13]$`).exec(lines[1 + i]);
    if (!s) throw new KlineRefusal("bad_kline", `stage line ${i}`);
    roots.push(s[1]);
  }
  const stages = roots.map(r => {
    const b = webs(r);
    if (!b) throw new KlineRefusal("unpinned", `stage ${r}`);
    if (digest(b) !== r) throw new KlineRefusal("root_mismatch", r);
    return b;
  });
  const ws = stages.map(unpack);
  const dIn = ws[0].grid.length;
  if ((dIn !== 1 && dIn !== 3) || !ws[0].grid.every(g => g === LEVELS))
    throw new KlineRefusal("bad_stage", "a K-line's first stage reads an interface");
  const head = klineHead(roots);
  const out = [`%kline1 stages=${n} in=${dIn} out=${ws[n - 1].dOut} uses=${uses.length} critic=${INV_MAE_2DP}`];
  ws.forEach((w, i) => out.push(`%stage ${i} web=${roots[i]} d=${w.dOut}`));
  out.push("%head " + head);
  const replayed: ReplayedUse[] = [];
  const supported = new Set<string>();
  uses.forEach((u, j) => {
    const c = compose([...u.inputs, ...stages], decoded);
    const shape = u.shape ?? [...c.grid, c.d[c.d.length - 1]];
    const k = u.inputs.length - 1;
    const same = (d: number) => shape.length === c.grid.length + 1 && c.grid.every((g, i) => g === shape[i]) && shape[c.grid.length] === d;
    const us = c.levels.slice(k).map((l, i) => same(c.d[k + i]) ? invMae2dp(l, u.target) : null);
    const t = digest(u.target);
    const supports = us.slice(1).every((a, i) => rises(a, us[i]));
    if (supports) supported.add(t);
    out.push(`%use ${j} deep=${c.head} target=${t} utility=${us.map(fmtCents).join(",")}`);
    replayed.push({ deep: c.head, levels: c.levels[c.levels.length - 1], d: c.d[c.d.length - 1], supports });
  });
  const replay = out.join("\n") + "\n";
  if (replay !== text) {
    const at = replay.split("\n").findIndex((l, i) => l !== lines[i]);
    throw new KlineRefusal("mismatch", `line ${at} does not replay`);
  }
  return { head, critic: INV_MAE_2DP, recalled: supported.size >= RECALL, uses: replayed };
}
