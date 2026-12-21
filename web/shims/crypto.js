// The parts of node:crypto the SDK uses, on top of WebCrypto and @noble/hashes.
import { sha256 } from '@noble/hashes/sha2.js';
import { Buffer } from 'buffer';

const bytes = (d) => (typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d.buffer ?? d, d.byteOffset ?? 0, d.byteLength ?? d.length));

export function createHash(alg) {
  if (alg !== 'sha256') throw new Error(`unsupported hash ${alg}`);
  const h = sha256.create();
  return {
    update(d) {
      h.update(bytes(d));
      return this;
    },
    digest(enc) {
      const out = Buffer.from(h.digest());
      return enc ? out.toString(enc) : out;
    },
  };
}

export function randomBytes(n) {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(n)));
}

export default { createHash, randomBytes };
