// Encrypted key vault for accounts created in the browser.
//
// The keystore (approver, guardian, agent and operator keys) is encrypted with
// AES-256-GCM under a key derived from the user's password (PBKDF2-SHA256,
// 600k iterations) and stored in localStorage. The derived key is
// non-extractable and only kept in memory while the vault is unlocked.

const VAULT = (n) => `grypt-vault:${n}`;
const RECORD = (n) => `grypt-account:${n}`;
const ITER = 600_000;

const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(password, salt, iterations = ITER) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function seal(key, salt, iterations, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(data)));
  return { v: 1, kdf: 'PBKDF2-SHA256', iterations, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}

export const hasVault = (network) => !!localStorage.getItem(VAULT(network));
export const loadRecord = (network) => JSON.parse(localStorage.getItem(RECORD(network)) ?? 'null');
export const saveRecord = (network, rec) => localStorage.setItem(RECORD(network), JSON.stringify(rec));

/** An unlocked vault: holds the derived key and re-encrypts on every save. */
export class Vault {
  constructor(network, key, salt, iterations, data) {
    this.network = network;
    this.key = key;
    this.salt = salt;
    this.iterations = iterations;
    this.data = data;
    this.writing = Promise.resolve();
  }

  static async create(network, password, data) {
    if (String(password).length < 8) throw new Error('password: at least 8 characters');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(password, salt);
    const v = new Vault(network, key, salt, ITER, data);
    await v.save(data);
    return v;
  }

  static async unlock(network, password) {
    const blob = JSON.parse(localStorage.getItem(VAULT(network)) ?? 'null');
    if (!blob) throw new Error(`no Grypt account stored in this browser for ${network}`);
    const salt = unb64(blob.salt);
    const key = await deriveKey(password, salt, blob.iterations);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.ct));
    } catch {
      throw new Error('wrong password');
    }
    return new Vault(network, key, salt, blob.iterations, JSON.parse(new TextDecoder().decode(plain)));
  }

  /** Encrypts and stores `data` (writes are serialized). */
  save(data = this.data) {
    this.data = data;
    this.writing = this.writing.then(async () => {
      localStorage.setItem(VAULT(this.network), JSON.stringify(await seal(this.key, this.salt, this.iterations, data)));
    });
    return this.writing;
  }
}

/** Backup file: the encrypted vault plus the public account record. */
export function exportBackup(network) {
  const vault = JSON.parse(localStorage.getItem(VAULT(network)) ?? 'null');
  if (!vault) throw new Error('nothing to back up');
  return { grypt: 'browser-backup', v: 1, network, exportedAt: new Date().toISOString(), record: loadRecord(network), vault };
}

/** Restores a backup file (still encrypted; the password unlocks it later). */
export function importBackup(text, network) {
  let b;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error('not a Grypt backup file');
  }
  if (b?.grypt !== 'browser-backup' || !b.vault?.ct) throw new Error('not a Grypt backup file');
  if (b.network !== network) throw new Error(`this backup is for ${b.network}; switch to ${b.network} first`);
  localStorage.setItem(VAULT(network), JSON.stringify(b.vault));
  if (b.record) saveRecord(network, b.record);
  return b.record;
}

export function forget(network) {
  localStorage.removeItem(VAULT(network));
  localStorage.removeItem(RECORD(network));
}
