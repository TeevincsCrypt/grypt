// Minimal POSIX path helpers for module-level path math in the SDK.
const norm = (p) => {
  const out = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop();
    else out.push(s);
  }
  return (p.startsWith('/') ? '/' : '') + out.join('/');
};
export const join = (...ps) => norm(ps.filter(Boolean).join('/'));
export const resolve = (...ps) => norm('/' + ps.filter(Boolean).join('/'));
export const dirname = (p) => norm(p).replace(/\/[^/]*$/, '') || '/';
export const basename = (p) => norm(p).split('/').pop();
export const extname = (p) => (/\.[^./]*$/.exec(basename(p)) ?? [''])[0];
export const normalize = norm;
export const sep = '/';
export default { join, resolve, dirname, basename, extname, normalize, sep };
