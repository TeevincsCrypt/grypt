// Key material: ML-DSA approvers / guardians, Ed25519 keys and the local
// keystore used by the CLI, agent and dashboard.
//
// Every ML-DSA key is derived deterministically from a 32-byte seed (FIPS 204
// ML-DSA.KeyGen_internal), so the keystore only stores seeds.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { Keypair } from '@stellar/stellar-sdk';
import { AUTH_CONTEXT, RECOVERY_CONTEXT, ML_DSA_LEVELS } from './constants.js';

const ML_DSA = { 44: ml_dsa44, 65: ml_dsa65, 87: ml_dsa87 };

export function mlDsa(level) {
  const impl = ML_DSA[level];
  if (!impl) throw new Error(`unsupported ML-DSA level ${level} (use ${ML_DSA_LEVELS.join('/')})`);
  return impl;
}

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
export const randomSeed = () => hex(crypto.randomBytes(32));

/** An ML-DSA key pair derived from a seed. */
export class PqKeyPair {
  constructor(level, seedHex) {
    this.level = Number(level);
    this.seed = seedHex;
    const { publicKey, secretKey } = mlDsa(this.level).keygen(unhex(seedHex));
    this.publicKey = publicKey;
    this.secretKey = secretKey;
  }

  static generate(level = 44) {
    return new PqKeyPair(level, randomSeed());
  }

  /** SHA-256 fingerprint (matches the contract's `pq_key_id`). */
  get keyId() {
    return crypto.createHash('sha256').update(this.publicKey).digest('hex');
  }

  sign(message, context = AUTH_CONTEXT) {
    return mlDsa(this.level).sign(message, this.secretKey, { context });
  }

  verify(sig, message, context = AUTH_CONTEXT) {
    return mlDsa(this.level).verify(sig, message, this.publicKey, { context });
  }

  /** `PqKey` contract value. */
  toPqKey() {
    return { level: this.level, public_key: Buffer.from(this.publicKey) };
  }
}

/**
 * A human approver: an ML-DSA key, an Ed25519 key, or both (hybrid).
 * `id` is assigned by the contract at registration.
 */
export class Approver {
  constructor({ label, weight = 1, level = null, pqSeed = null, edSeed = null, id = null }) {
    this.label = label;
    this.weight = weight;
    this.id = id;
    this.pq = pqSeed ? new PqKeyPair(level, pqSeed) : null;
    this.ed = edSeed ? Keypair.fromRawEd25519Seed(Buffer.from(edSeed, 'hex')) : null;
    this.edSeed = edSeed;
  }

  static generate({ label, weight = 1, level = 44, pq = true, ed = true }) {
    return new Approver({
      label,
      weight,
      level: pq ? level : null,
      pqSeed: pq ? randomSeed() : null,
      edSeed: ed ? randomSeed() : null,
    });
  }

  get kind() {
    return this.pq && this.ed ? 'hybrid' : this.pq ? 'pq' : 'ed25519';
  }

  /** `ApproverKeys` contract enum value. */
  toKeys() {
    const pq = this.pq?.toPqKey();
    const ed = this.ed ? this.ed.rawPublicKey() : null;
    if (pq && ed) return { tag: 'Hybrid', values: [pq, ed] };
    if (pq) return { tag: 'Pq', values: [pq] };
    return { tag: 'Ed25519', values: [ed] };
  }

  /** `ApproverInput` contract value. */
  toInput() {
    return { label: this.label, weight: this.weight, keys: this.toKeys() };
  }

  /**
   * Signs a 32-byte authorization payload. Returns an `ApproverSig` value.
   * @param {{pq?: boolean, ed?: boolean}} use - which schemes to sign with
   */
  signPayload(payload, { pq = true, ed = true } = {}) {
    if (this.id == null) throw new Error(`approver "${this.label}" has no on-chain id yet`);
    return {
      id: this.id,
      pq: pq && this.pq ? Buffer.from(this.pq.sign(payload, AUTH_CONTEXT)) : undefined,
      ed25519: ed && this.ed ? this.ed.sign(Buffer.from(payload)) : undefined,
    };
  }

  toJSON() {
    return {
      label: this.label,
      weight: this.weight,
      id: this.id,
      level: this.pq?.level ?? null,
      pqSeed: this.pq?.seed ?? null,
      edSeed: this.edSeed,
    };
  }
}

/** A recovery guardian (ML-DSA only). */
export class Guardian {
  constructor({ label, level = 44, seed }) {
    this.label = label;
    this.key = new PqKeyPair(level, seed);
  }
  static generate(label, level = 44) {
    return new Guardian({ label, level, seed: randomSeed() });
  }
  toGuardian() {
    return { label: this.label, pq: this.key.toPqKey() };
  }
  signDigest(digest) {
    return Buffer.from(this.key.sign(digest, RECOVERY_CONTEXT));
  }
  toJSON() {
    return { label: this.label, level: this.key.level, seed: this.key.seed };
  }
}

// ---------------------------------------------------------------------------
// keystore
// ---------------------------------------------------------------------------

/**
 * Keystore location. Each network gets its own keys: testnet keeps the
 * original `.grypt/keystore.json`, any other network uses
 * `.grypt/<network>/keystore.json`, so demo keys are never reused on mainnet.
 * GRYPT_KEYSTORE overrides it (GRYPT_<NETWORK>_KEYSTORE per network).
 */
export function defaultKeystorePath(network = process.env.GRYPT_NETWORK || 'testnet') {
  const env = process.env[`GRYPT_${network.toUpperCase()}_KEYSTORE`] || process.env.GRYPT_KEYSTORE;
  if (env) return env;
  const dir = path.resolve(process.cwd(), '.grypt');
  return network === 'testnet' ? path.join(dir, 'keystore.json') : path.join(dir, network, 'keystore.json');
}

/**
 * Local keystore (JSON, mode 0600). Holds seeds for approvers, guardians,
 * agents and the operator (fee-paying G account). Never commit it.
 */
export class Keystore {
  constructor(file = defaultKeystorePath(), data = null) {
    this.file = file;
    const d = data ?? (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
    this.operator = d.operator ?? null; // secret seed S...
    this.approvers = (d.approvers ?? []).map((a) => new Approver(a));
    this.guardians = (d.guardians ?? []).map((g) => new Guardian(g));
    this.agents = d.agents ?? []; // [{label, secret}]
    this.sessionKeys = d.sessionKeys ?? {}; // sessionId -> ed25519 seed hex
  }

  static exists(file = defaultKeystorePath()) {
    return fs.existsSync(file);
  }

  toJSON() {
    return {
      operator: this.operator,
      approvers: this.approvers.map((a) => a.toJSON()),
      guardians: this.guardians.map((g) => g.toJSON()),
      agents: this.agents,
      sessionKeys: this.sessionKeys,
    };
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.toJSON(), null, 2), { mode: 0o600 });
  }

  /** Fee payer: a Keypair, or a wallet signer (see `Chain.signTx`). */
  operatorKeypair() {
    if (!this.operator) throw new Error('keystore has no operator account (run `grypt keys init`)');
    return Keypair.fromSecret(this.operator);
  }

  // Approver keys proposed by a pending guardian recovery, kept until it is
  // finalized (pending-recovery.json next to the keystore).
  get pendingRecoveryFile() {
    return this.file.replace(/keystore\.json$/, 'pending-recovery.json');
  }

  hasPendingRecovery() {
    return fs.existsSync(this.pendingRecoveryFile);
  }

  savePendingRecovery(approvers) {
    fs.writeFileSync(this.pendingRecoveryFile, JSON.stringify(approvers.map((a) => a.toJSON()), null, 2), { mode: 0o600 });
  }

  /** Returns the pending approvers (or null) and forgets them. */
  takePendingRecovery() {
    if (!this.hasPendingRecovery()) return null;
    const list = JSON.parse(fs.readFileSync(this.pendingRecoveryFile, 'utf8')).map((a) => new Approver(a));
    fs.unlinkSync(this.pendingRecoveryFile);
    return list;
  }

  approver(selector) {
    const a = this.approvers.find((x) => x.label === selector || String(x.id) === String(selector));
    if (!a) throw new Error(`unknown approver "${selector}"`);
    return a;
  }

  /** Approvers selected by comma-separated labels/ids, or all when empty. */
  selectApprovers(spec) {
    if (!spec) return this.approvers;
    return String(spec)
      .split(',')
      .map((s) => this.approver(s.trim()));
  }

  addAgent(label) {
    const existing = this.agents.find((a) => a.label === label);
    if (existing) return Keypair.fromSecret(existing.secret);
    const kp = Keypair.random();
    this.agents.push({ label, secret: kp.secret() });
    return kp;
  }

  agentKeypair(selector) {
    const a = this.agents.find(
      (x) => x.label === selector || Keypair.fromSecret(x.secret).publicKey() === selector,
    );
    if (!a) throw new Error(`unknown agent "${selector}" in keystore`);
    return Keypair.fromSecret(a.secret);
  }

  agentLabel(address) {
    return this.agents.find((a) => Keypair.fromSecret(a.secret).publicKey() === address)?.label;
  }
}
