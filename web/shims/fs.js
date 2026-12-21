// The browser build has no file system: keys live in the encrypted vault and
// the account record in localStorage. File-backed SDK paths are never taken.
const none = () => {
  throw new Error('no file system in the browser');
};
export const existsSync = () => false;
export const readFileSync = none;
export const writeFileSync = none;
export const mkdirSync = () => {};
export const unlinkSync = () => {};
export default { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync };
