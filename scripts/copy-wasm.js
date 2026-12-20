// Copies the built contract WASM into the SDK (the SDK derives its contract
// spec, and `grypt init` uploads, from sdk/artifacts/grypt_account.wasm).
import fs from 'node:fs';
const src = new URL('../target/wasm32v1-none/release/grypt_account.wasm', import.meta.url);
const dst = new URL('../sdk/artifacts/grypt_account.wasm', import.meta.url);
fs.mkdirSync(new URL('.', dst), { recursive: true });
fs.copyFileSync(src, dst);
console.log(`copied ${fs.statSync(dst).size} bytes to sdk/artifacts/grypt_account.wasm`);
