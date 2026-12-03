import { blake3 } from "@noble/hashes/blake3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { unhex, utf8 } from "./bytes";
import { HASH, isU64, lp, u64, U64_MAX, type U64 } from "./git";

export type Stamp = { scope: string; payload: string; challenge: string; counter: U64; bits: number };
export type BitCode = "bad_stamp" | "weak_stamp" | "stamp_mismatch" | "stale_challenge";
const SCOPE = /^[a-z0-9_.:/-]{1,64}$/;

function isBits(x: unknown): x is number {
  return typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 255;
}

export function isStamp(input: unknown): input is Stamp {
  if (!input || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  return Object.keys(value).length === 5 &&
    ["scope", "payload", "challenge", "counter", "bits"].every(key => Object.hasOwn(value, key)) &&
    typeof value.scope === "string" && SCOPE.test(value.scope) &&
    typeof value.payload === "string" && HASH.test(value.payload) &&
    typeof value.challenge === "string" && HASH.test(value.challenge) &&
    isU64(value.counter) && isBits(value.bits);
}

export function work(scope: string, payload: string, challenge: string, counter: U64): Uint8Array {
  if (!SCOPE.test(scope) || !HASH.test(payload) || !HASH.test(challenge)) throw new TypeError("bad stamp input");
  return blake3(concatBytes(utf8("bit/1\0"), lp(utf8(scope)), unhex(payload), unhex(challenge), u64(counter)));
}

export function leadingZeroBits(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) {
    if (byte) return count + Math.clz32(byte) - 24;
    count += 8;
  }
  return count;
}

export function verifyStamp(input: unknown, minimum: number, known: ReadonlySet<string>,
  used: Set<string>, expected?: { scope: string; payload: string }): BitCode | null {
  if (!isStamp(input)) return "bad_stamp";
  if (!isBits(minimum)) throw new RangeError("minimum is not a u8");
  const { scope, payload, challenge, counter, bits } = input;
  if (bits < minimum) return "weak_stamp";
  if (!known.has(challenge) || used.has(challenge)) return "stale_challenge";
  if ((expected && (expected.scope !== scope || expected.payload !== payload)) ||
    leadingZeroBits(work(scope, payload, challenge, counter)) < bits) return "stamp_mismatch";
  used.add(challenge);
  return null;
}

export function mint(scope: string, payload: string, challenge: string, bits: number): Stamp {
  if (!isBits(bits)) throw new RangeError("bits is not a u8");
  for (let counter = 0n; counter <= U64_MAX; counter++) {
    if (leadingZeroBits(work(scope, payload, challenge, counter)) >= bits)
      return { scope, payload, challenge, counter: counter <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(counter) : counter, bits };
  }
  throw new RangeError("no u64 counter satisfies the requested work");
}
