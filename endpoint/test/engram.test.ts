import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import vectors from "../../critic/vectors/engram-1.json";
import { hex, unhex, utf8 } from "../src/lib/bytes";
import { CRITIC_PROGRAM, INV_MAE_2DP, compose, fmtCents, invMae2dp, replayKline, type KlineUse } from "../src/lib/kline";
import { isId, predicateError, type Claim } from "../src/lib/model";
import { isGraphId } from "../src/msg";
import { exactDecode } from "../src/lib/web";

const webs = new Map(Object.entries(vectors.webs).map(([root, w]) => [root, unhex(w.hex)]));
const get = (r: string) => webs.get(r);
const uses: KlineUse[] = vectors.uses.map(u => ({ inputs: u.inputs.map(r => webs.get(r)!), target: unhex(u.target) }));
const digest = (b: Uint8Array) => hex(sha256(b));

describe("engram-1 golden vectors from wetwareorg/web", () => {
  it("pins the inv-mae-2dp critic and matches web's integer utility bit for bit", () => {
    expect(vectors.critic.program).toBe(CRITIC_PROGRAM("inv-mae-2dp"));
    expect(digest(utf8(vectors.critic.program))).toBe(INV_MAE_2DP);
    expect(vectors.critic.id).toBe(INV_MAE_2DP);
    for (const v of vectors.inv_mae) expect(fmtCents(invMae2dp(unhex(v.a), unhex(v.b)))).toBe(v.utility);
    expect(invMae2dp(Uint8Array.of(1), Uint8Array.of(1, 2))).toBeNull();
    for (let c = 0; c <= 25500; c += 37) expect(fmtCents(c)).toBe((c / 100).toFixed(2));
  });

  it("reproduces exact_decode of every pinned web1 on its own grid", () => {
    for (const [root, want] of Object.entries(vectors.exact_decode)) expect(digest(exactDecode(webs.get(root)!))).toBe(want);
    const big = webs.get(vectors.uses[0].inputs[0])!.slice();
    new DataView(big.buffer).setUint16(8, 1025, true);
    new DataView(big.buffer).setUint16(10, 1025, true);
    expect(() => exactDecode(big)).toThrow(/too_large/);
  });

  it("replays both K-lines: deep heads, output levels and recall", () => {
    for (const k of vectors.klines) {
      const r = replayKline(k.text, get, uses);
      expect(r.head).toBe(k.head);
      expect(r.recalled).toBe(k.recalled);
      expect(r.uses.map(u => u.deep)).toEqual(k.deep);
      expect(r.uses.map(u => digest(u.levels))).toEqual(k.levels);
    }
    const [inputs] = [uses[0].inputs];
    const distance = vectors.klines[0];
    expect(compose([...inputs, webs.get(vectors.port.id.iface)!]).head).toBe(distance.deep[0]);
  });

  it("refuses a K-line it cannot replay exactly", () => {
    const text = vectors.klines[0].text;
    const code = (t: string, w = get, u = uses) => {
      try { replayKline(t, w, u); return "ok"; } catch (e) { return (e as { code: string }).code; }
    };
    expect(code(text)).toBe("ok");
    expect(code(text.replace("237.97", "237.98"))).toBe("mismatch");
    expect(code(text.replace(` critic=${INV_MAE_2DP}`, ""))).toBe("unknown_critic");
    expect(code(text.replace(INV_MAE_2DP, "0".repeat(64)))).toBe("unknown_critic");
    expect(code(text.slice(0, -1))).toBe("bad_kline");
    expect(code(text, () => undefined)).toBe("unpinned");
    expect(code(text, r => r === vectors.port.id.iface ? Uint8Array.of(1) : get(r))).toBe("root_mismatch");
    expect(code(text, get, [uses[1], uses[0]])).toBe("mismatch");
    expect(code(text, get, uses.slice(0, 1))).toBe("mismatch");
    // A target of another shape scores none, as in web, even when its byte count matches.
    const flat = uses.map(u => ({ ...u, shape: [u.target.length, 1] }));
    expect(code(text, get, uses.map(u => ({ ...u, shape: [32, 32, 1] })))).toBe("ok");
    const none = text.replace(/utility=[0-9.]+,[0-9.]+/g, "utility=none,none");
    expect(code(none, get, flat)).toBe("ok");
    expect(replayKline(none, get, flat).recalled).toBe(false);
  });
});

describe("web1:/kline1: page namespaces (K4)", () => {
  const h64 = vectors.port.id.iface;
  it("accept exactly 64 lowercase hex, never across kinds", () => {
    expect(isId("web1:" + h64)).toBe(true);
    expect(isId("kline1:" + vectors.klines[0].head)).toBe(true);
    for (const bad of ["web1:" + h64.toUpperCase(), "web1:" + h64.slice(1), "web1:" + h64 + "0", "kline1:" + h64.slice(0, 32),
      "dna:" + h64, "web:" + h64, "web1:" + "g".repeat(64), "hgnc:" + "1".repeat(64)]) expect(isId(bad), bad).toBe(false);
    expect(isId("dna:" + h64.slice(0, 32))).toBe(true);
    expect(isGraphId("git:" + h64)).toBe(false);
  });
  it("keep dna-only predicates off web1 pages", () => {
    const claim: Claim = { subject: "web1:" + h64, predicate: "sequence-root", object: { lit: h64 }, strand: "template",
      pin: null, read: "metadata-only" };
    expect(predicateError(claim)).toBe("bad_predicate");
    expect(predicateError({ ...claim, subject: "dna:" + h64.slice(0, 32) })).toBeNull();
    // Other pages cite content heads through id predicates.
    expect(predicateError({ subject: "pmid:4913914", predicate: "part-of", object: { id: "web1:" + h64 }, strand: "scratch",
      pin: null, read: "unread" })).toBeNull();
    expect(predicateError({ subject: "pmid:4913914", predicate: "part-of", object: { id: "web1:" + h64.slice(32) },
      strand: "scratch", pin: null, read: "unread" })).toBe("bad_id");
  });
});
