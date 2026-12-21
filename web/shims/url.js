export const fileURLToPath = (u) => String(u).replace(/^[a-z]+:\/\/[^/]*/i, '');
export const pathToFileURL = (p) => new URL(`file://${p}`);
export default { fileURLToPath, pathToFileURL };
