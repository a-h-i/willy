import { timingSafeEqual } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const CODE_LENGTH = 20;

/** A random setup code of 20 base32 characters. */
export function newSetupCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (b) => BASE32[b % BASE32.length]).join("");
}

const digest = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest();

/** Compares two codes in constant time. */
export function sameCode(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}
