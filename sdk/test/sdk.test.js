// Offline unit tests for the JS SDK (node --test sdk/test/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Asset, Networks } from '@stellar/stellar-sdk';
import {
  Approver,
  Guardian,
  PqKeyPair,
  GryptClient,
  Chain,
  agentPolicy,
  toUnits,
  parseDuration,
  parseKinds,
  kindsToNames,
  fmtAmount,
  toRef,
  contractErrorCode,
  GryptError,
  KIND,
  AUTH_CONTEXT,
  RECOVERY_CONTEXT,
  buildTimeline,
} from '../index.js';

test('ML-DSA keys are deterministic from seed and sign with the Grypt context', () => {
  for (const level of [44, 65, 87]) {
    const a = new PqKeyPair(level, '11'.repeat(32));
    const b = new PqKeyPair(level, '11'.repeat(32));
    assert.deepEqual(a.publicKey, b.publicKey);
    const msg = new Uint8Array(32).fill(5);
    const sig = a.sign(msg);
    assert.equal(sig.length, { 44: 2420, 65: 3309, 87: 4627 }[level]);
    assert.ok(a.verify(sig, msg, AUTH_CONTEXT));
    // a signature for the auth context is not valid as a recovery signature
    assert.ok(!a.verify(sig, msg, RECOVERY_CONTEXT));
  }
});

test('approver keys map to the contract ApproverKeys enum', () => {
  assert.equal(Approver.generate({ label: 'h', level: 65, ed: true }).toKeys().tag, 'Hybrid');
  assert.equal(Approver.generate({ label: 'p', level: 44, ed: false }).toKeys().tag, 'Pq');
  assert.equal(Approver.generate({ label: 'e', pq: false, ed: true }).toKeys().tag, 'Ed25519');
});

test('approver signatures encode as GryptAuth::Approvers sorted by id', () => {
  const client = new GryptClient({ contractId: Asset.native().contractId(Networks.TESTNET), chain: new Chain('testnet') });
  const a = Approver.generate({ label: 'a', level: 44 });
  const b = Approver.generate({ label: 'b', level: 87, ed: false });
  a.id = 2;
  b.id = 1;
  const scv = client.approverSignature([a, b], new Uint8Array(32).fill(1), { pq: true, ed: true });
  const native = client.spec.scValToNative(scv, client.authType);
  assert.equal(native.tag, 'Approvers');
  assert.deepEqual(native.values[0].map((s) => s.id), [1, 2]);
  assert.equal(native.values[0][0].ed25519 ?? null, null); // b has no Ed25519 key
  assert.equal(native.values[0][1].pq.length, 2420);
});

test('policy builder converts friendly values', () => {
  const merchant = Keypair.random().publicKey();
  const p = agentPolicy({ label: 'bot', token: 'CTOKEN', maxPerTx: '1.5', daily: '10', total: '100', recipients: [merchant], kinds: 'x402,mpp-charge', expiresIn: '7d', maxTxsPerDay: 20 });
  assert.equal(p.assets[0].max_per_tx, 15_000_000n);
  assert.equal(p.payment_types, KIND.X402 | KIND.MPP_CHARGE);
  assert.ok(p.valid_until > BigInt(Math.floor(Date.now() / 1000)));
  assert.equal(p.max_txs_per_day, 20);
});

test('amount, duration and kind helpers', () => {
  assert.equal(toUnits('0.0000001'), 1n);
  assert.equal(toUnits('12'), 120_000_000n);
  assert.throws(() => toUnits('1.123456789'));
  assert.equal(fmtAmount(15_000_000n), '1.5');
  assert.equal(parseDuration('2h'), 7200);
  assert.equal(parseKinds('all'), 15);
  assert.deepEqual(kindsToNames(6), ['x402', 'mpp-charge']);
  assert.throws(() => parseKinds('bitcoin'));
  assert.equal(toRef('invoice-42').length, 32);
  assert.equal(toRef('ab'.repeat(32)).toString('hex'), 'ab'.repeat(32));
});

test('contract errors are decoded from host error strings', () => {
  assert.equal(contractErrorCode('HostError: Error(Contract, #29)\n...'), 29);
  const e = new GryptError(29);
  assert.equal(e.errorName, 'AgentPerTxLimitExceeded');
  assert.match(e.message, /per-transaction/);
});

test('guardians sign recovery digests with the recovery context', () => {
  const g = Guardian.generate('g');
  const digest = new Uint8Array(32).fill(9);
  assert.ok(g.key.verify(g.signDigest(digest), digest, RECOVERY_CONTEXT));
});

test('timeline labels human and agent actions', () => {
  const agent = Keypair.random().publicKey();
  const tl = buildTimeline([
    { txHash: 'a', ledger: 1, name: 'HumanAuthorized', data: { class: 'delegate', approvers: [1, 2], weight: 2, mode: 0, pq_verified: 2, ed25519_verified: 0 } },
    { txHash: 'a', ledger: 1, name: 'AgentGranted', data: { agent, version: 1, policy_hash: Buffer.alloc(32), policy: { label: 'bot', payment_types: 2 } } },
    { txHash: 'b', ledger: 2, name: 'Payment', data: { initiator: 'agent', kind: 2, receipt: { id: 1n, agent, kind: 2, to: agent, amount: 10_000_000n } } },
  ]);
  assert.deepEqual(tl.map((t) => t.initiator), ['human', 'agent']);
  assert.match(tl[0].by, /2 ML-DSA/);
  assert.match(tl[1].summary, /via x402/);
});
