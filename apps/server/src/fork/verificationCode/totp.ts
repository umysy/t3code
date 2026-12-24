// oxlint-disable-next-line effecttsgo/node-builtin-import -- TOTP uses Node HMAC-SHA-1 and constant-time comparison.
import * as NodeCrypto from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_MS = 30_000;

/** SHA-1's own output size, which every authenticator app accepts and which needs no Base32 padding. */
export const TOTP_KEY_BYTES = 20;

export const encodeTotpKey = (key: Uint8Array): string => {
  let bits = 0;
  let accumulator = 0;
  let text = "";
  for (const byte of key) {
    accumulator = ((accumulator << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[(accumulator >>> bits) & 0x1f];
    }
  }
  return text;
};

export const decodeTotpKey = (text: string): Uint8Array | undefined => {
  if (!/^[A-Z2-7]{32}$/.test(text)) return undefined;
  const key = new Uint8Array(TOTP_KEY_BYTES);
  let bits = 0;
  let accumulator = 0;
  let offset = 0;
  for (const character of text) {
    accumulator = ((accumulator << 5) | BASE32.indexOf(character)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      key[offset++] = (accumulator >>> bits) & 0xff;
    }
  }
  return key;
};

const codeForStep = (key: Uint8Array, step: number): string => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = NodeCrypto.createHmac("sha1", key).update(counter).digest();
  const offset = digest[19]! & 0x0f;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
};

/** The steps within one of `nowMs` whose code this is, newest first. Phones run a little off. */
export const matchingTotpSteps = (
  key: Uint8Array,
  code: string,
  nowMs: number,
): ReadonlyArray<number> => {
  const given = Buffer.from(code);
  const current = Math.floor(nowMs / STEP_MS);
  return [current + 1, current, current - 1].filter((step) => {
    if (step < 0) return false;
    const expected = Buffer.from(codeForStep(key, step));
    return given.length === expected.length && NodeCrypto.timingSafeEqual(given, expected);
  });
};
