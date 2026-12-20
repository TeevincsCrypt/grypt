import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import {
  voucherDigest,
  parsePaymentChallenge,
  formatPaymentChallenge,
  parseOffers,
  PaymentGate,
  b64url,
  Chain,
} from '../index.js';

const ACCOUNT = 'CASBK7VRJRHI5ESUUREHPOBKTOAFMFMNLI2BOWG4VI3GA2U5P7PUAGPZ';

test('voucher digest matches the contract (vector read from testnet voucher_digest)', () => {
  const d = voucherDigest(ACCOUNT, 7, 123456789n);
  assert.equal(Buffer.from(d).toString('hex'), 'f85dd003d5588c5bb2d887825010bf44d4c0c0d641b3de1428b1456275bf15d7');
});

test('MPP challenges round-trip through WWW-Authenticate', () => {
  const c = {
    id: 'ab'.repeat(32),
    realm: 'shop',
    method: 'stellar',
    intent: 'charge',
    request: { amount: '10000000', currency: 'CXLM', recipient: 'GPAY' },
  };
  const parsed = parsePaymentChallenge(formatPaymentChallenge(c));
  assert.deepEqual(parsed, c);
  assert.equal(parsePaymentChallenge('Bearer abc'), null);
});

test('402 responses yield x402 and MPP offers', () => {
  const www = formatPaymentChallenge({ id: '01', realm: 'r', method: 'stellar', intent: 'session', request: { amount: '1' } });
  const res = new Response('{}', { status: 402, headers: { 'www-authenticate': www } });
  const offers = parseOffers(res, '{}', 'http://x/a');
  assert.equal(offers.length, 1);
  assert.equal(offers[0].protocol, 'mpp-session');

  const body = JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'stellar:testnet', amount: '5' }, { scheme: 'exact', network: 'base' }] });
  const res2 = new Response(body, { status: 402 });
  const offers2 = parseOffers(res2, body, 'http://x/b');
  assert.deepEqual(offers2.map((o) => o.protocol), ['x402']);
});

test('merchant gate rejects unknown, reused, expired and re-priced challenges', async () => {
  const gate = new PaymentGate({ chain: new Chain('testnet'), payee: Keypair.random(), token: 'CTOKEN', challengeTtlSecs: 60 });
  const cred = (id) => `Payment ${b64url({ challenge: { id }, source: ACCOUNT, payload: { type: 'other' } })}`;

  await assert.rejects(gate.mppVerify(cred('ff'.repeat(32)), { amount: 1n }), /unknown challenge/);

  const { challenge } = gate.mppChallenge({ intent: 'charge', amount: 100n, description: 'x' });
  await assert.rejects(gate.mppVerify(cred(challenge.id), { amount: 200n }), /different price/);

  const second = gate.mppChallenge({ intent: 'charge', amount: 100n, description: 'x' }).challenge;
  await assert.rejects(gate.mppVerify(cred(second.id), { amount: 100n }), /unsupported credential/);

  const third = gate.mppChallenge({ intent: 'charge', amount: 100n, description: 'x' }).challenge;
  gate.challenges.get(third.id).used = true;
  await assert.rejects(gate.mppVerify(cred(third.id), { amount: 100n }), /already used/);

  const fourth = gate.mppChallenge({ intent: 'charge', amount: 100n, description: 'x' }).challenge;
  gate.challenges.get(fourth.id).expires = Date.now() - 1;
  await assert.rejects(gate.mppVerify(cred(fourth.id), { amount: 100n }), /expired/);
});

test('x402 requirements carry a fresh reference and the merchant terms', () => {
  const payee = Keypair.random();
  const gate = new PaymentGate({ chain: new Chain('testnet'), payee, token: 'CTOKEN' });
  const a = gate.x402Requirement({ resource: 'http://m/r', amount: 25n, description: 'd' });
  const b = gate.x402Requirement({ resource: 'http://m/r', amount: 25n, description: 'd' });
  assert.equal(a.payTo, payee.publicKey());
  assert.equal(a.network, 'stellar:testnet');
  assert.equal(a.amount, '25');
  assert.notEqual(a.extra.reference, b.extra.reference);
  const ch = gate.x402Challenge(a);
  assert.equal(ch.status, 402);
  assert.equal(ch.body.accepts[0], a);
});
