// Node globals that the SDK and stellar-sdk expect.
import { Buffer } from 'buffer';
globalThis.Buffer ??= Buffer;
globalThis.global ??= globalThis;
globalThis.process ??= { env: {}, cwd: () => '/', versions: {}, browser: true, nextTick: (f, ...a) => queueMicrotask(() => f(...a)) };
export { Buffer };
