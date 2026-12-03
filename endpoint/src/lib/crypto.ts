import { jcs, type Json } from "./jcs";
import { b64url, hex, unb64url, utf8 } from "./bytes";

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
}

export async function sha256hex(data: Uint8Array): Promise<string> {
  return hex(await sha256(data));
}

/** The 32 raw bytes of sha256(JCS(x)): used for claim citations. */
async function digest(x: Json): Promise<Uint8Array> {
  return sha256(utf8(jcs(x)));
}

export async function digestHex(x: Json): Promise<string> {
  return hex(await digest(x));
}

export function isKey(s: unknown): s is string {
  return isBase64url(s, 43, 32);
}

export function isSignature(s: unknown): s is string {
  return isBase64url(s, 86, 64);
}

function isBase64url(s: unknown, length: number, size: number): s is string {
  if (typeof s !== "string" || s.length !== length || !/^[-_A-Za-z0-9]+$/.test(s)) return false;
  try {
    const bytes = unb64url(s);
    return bytes.length === size && b64url(bytes) === s;
  } catch {
    return false;
  }
}
