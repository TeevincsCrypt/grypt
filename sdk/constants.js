// Shared constants: networks, payment kinds, signature modes, error catalog.

import { Networks } from '@stellar/stellar-sdk';

export const NETWORKS = {
  testnet: {
    name: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    // Grypt needs the ML-DSA host functions (CAP-87), first shipped in protocol 30.
    minProtocol: 30,
    passphrase: Networks.TESTNET,
    friendbot: 'https://friendbot.stellar.org',
    caip2: 'stellar:testnet',
    explorer: 'https://stellar.expert/explorer/testnet',
  },
  mainnet: {
    name: 'mainnet',
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    minProtocol: 30,
    passphrase: Networks.PUBLIC,
    friendbot: null,
    caip2: 'stellar:pubnet',
    explorer: 'https://stellar.expert/explorer/public',
  },
};

/** Networks the tools can switch between. */
export const NETWORK_NAMES = Object.keys(NETWORKS);

/**
 * RPC endpoint for a network. GRYPT_<NETWORK>_RPC_URL wins; GRYPT_RPC_URL
 * applies to the network selected by GRYPT_NETWORK only, so a testnet RPC
 * override never leaks into mainnet calls (or the other way round).
 */
export function rpcUrlFor(network) {
  const env = process.env[`GRYPT_${network.toUpperCase()}_RPC_URL`];
  if (env) return env;
  if (process.env.GRYPT_RPC_URL && network === (process.env.GRYPT_NETWORK || 'testnet')) return process.env.GRYPT_RPC_URL;
  return NETWORKS[network].rpcUrl;
}

/** Payment kinds (bit flags, mirrors the contract). */
export const KIND = Object.freeze({
  TRANSFER: 1,
  X402: 2,
  MPP_CHARGE: 4,
  MPP_SESSION: 8,
  ALL: 15,
});

export const KIND_NAMES = {
  1: 'transfer',
  2: 'x402',
  4: 'mpp-charge',
  8: 'mpp-session',
};

/** Parses "transfer,x402" (or "all") into a bit set. */
export function parseKinds(spec) {
  if (typeof spec === 'number') return spec;
  if (!spec || spec === 'all') return KIND.ALL;
  return spec.split(',').reduce((acc, raw) => {
    const name = raw.trim().toLowerCase();
    const entry = Object.entries(KIND_NAMES).find(([, n]) => n === name);
    if (!entry) throw new Error(`unknown payment type "${raw}" (use ${Object.values(KIND_NAMES).join(', ')})`);
    return acc | Number(entry[0]);
  }, 0);
}

export function kindsToNames(bits) {
  return Object.entries(KIND_NAMES)
    .filter(([b]) => bits & Number(b))
    .map(([, n]) => n);
}

export const SIG_MODE = Object.freeze({ PqOnly: 0, Hybrid: 1, Either: 2 });
export const SIG_MODE_NAMES = ['pq-only', 'hybrid', 'either'];
export const AGENT_STATUS = ['active', 'paused', 'revoked'];

/** ML-DSA parameter sets supported by Protocol 30. */
export const ML_DSA_LEVELS = [44, 65, 87];

/** ML-DSA context strings (must match contracts/grypt-account/src/crypto.rs). */
export const AUTH_CONTEXT = new TextEncoder().encode('grypt:auth:v1');
export const RECOVERY_CONTEXT = new TextEncoder().encode('grypt:recovery:v1');

/** Contract error codes → [name, human explanation]. */
export const ERRORS = {
  1: ['InsufficientApprovals', 'not enough approver weight for this operation class / signature mode'],
  2: ['UnknownApprover', 'a signature references an unknown approver id'],
  3: ['DuplicateApprover', 'approver ids must be unique and increasing'],
  4: ['InvalidKey', 'malformed key, or signature for a key the approver does not hold'],
  5: ['InvalidSignatureLength', 'signature has the wrong length for its scheme'],
  6: ['InvalidPolicy', 'signature policy is invalid or cannot be satisfied by the approvers'],
  7: ['DuplicateKey', 'key already registered to another approver'],
  8: ['ApproverNotFound', 'approver not found'],
  10: ['Frozen', 'the account is frozen; no value can leave it'],
  11: ['NotFrozen', 'the account is not frozen'],
  20: ['AgentNotFound', 'no delegation exists for this agent'],
  21: ['AgentAlreadyExists', 'agent already has an active delegation (use update)'],
  22: ['AgentNotActive', 'agent delegation is paused or revoked'],
  23: ['AgentExpired', 'agent delegation has expired'],
  24: ['AgentNotYetValid', 'agent delegation is not valid yet'],
  25: ['PaymentTypeNotAllowed', 'payment type not allowed by the agent policy'],
  26: ['RecipientNotAllowed', 'recipient is not on the agent whitelist'],
  27: ['AssetNotAllowed', 'asset is not allowed by the agent policy'],
  28: ['InvalidAmount', 'amount must be positive'],
  29: ['AgentPerTxLimitExceeded', 'amount exceeds the agent per-transaction limit'],
  30: ['AgentDailyCapExceeded', 'payment would exceed the agent daily cap'],
  31: ['AgentTotalCapExceeded', 'payment would exceed the agent lifetime cap'],
  32: ['AgentTxCountExceeded', 'agent reached its daily payment count'],
  33: ['InvalidAgentPolicy', 'agent policy is invalid'],
  34: ['InvalidKind', 'invalid payment kind for this entry point'],
  40: ['AccountPerTxLimitExceeded', 'amount exceeds the account-wide per-transaction limit'],
  41: ['AccountWindowLimitExceeded', 'payment would exceed the account-wide window limit'],
  42: ['AccountVelocityExceeded', 'account-wide velocity limit reached'],
  43: ['InvalidLimit', 'limit configuration is invalid'],
  50: ['UnsupportedContext', 'agents may only authorize token transfers from the account'],
  51: ['InvalidDelegates', 'agent auth needs exactly one CAP-71 delegated signer'],
  60: ['RecoveryNotConfigured', 'recovery is not configured'],
  61: ['RecoveryPending', 'a recovery is already pending'],
  62: ['NoRecoveryPending', 'no recovery is pending'],
  63: ['RecoveryTimelockActive', 'recovery timelock has not elapsed yet'],
  64: ['InsufficientGuardianSignatures', 'not enough valid guardian signatures'],
  65: ['InvalidRecoveryConfig', 'recovery configuration is invalid'],
  70: ['SessionNotFound', 'session not found'],
  71: ['SessionClosed', 'session is closed'],
  72: ['SessionExpired', 'session has expired'],
  73: ['VoucherExceedsDeposit', 'voucher exceeds the session deposit'],
  74: ['VoucherNotIncreasing', 'voucher must exceed the amount already claimed'],
  75: ['NotSessionParty', 'only the agent or payee may close before expiry'],
  76: ['InvalidSession', 'invalid session parameters'],
};

/** Stroops per XLM / default 7-decimal token unit. */
export const UNIT = 10_000_000n;
