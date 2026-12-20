// Error types that carry the contract's policy decision.

import { ERRORS } from './constants.js';

/** A contract-level refusal (policy, auth, state). */
export class GryptError extends Error {
  constructor(code, detail) {
    const [name, description] = ERRORS[code] ?? [`Error${code}`, 'unknown contract error'];
    super(`${name} (#${code}): ${description}${detail ? ` — ${detail}` : ''}`);
    this.name = 'GryptError';
    this.code = code;
    this.errorName = name;
    this.description = description;
  }
}

/** Returns the contract error code embedded in a host/RPC error string. */
export function contractErrorCode(text) {
  const m = /Error\(Contract, #(\d+)\)/.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

/** Throws a GryptError when `text` contains a contract error, else a plain Error. */
export function raiseFrom(text, context) {
  const code = contractErrorCode(text);
  if (code !== null) throw new GryptError(code, context);
  const first = String(text).split('\n').find((l) => l.trim()) ?? String(text);
  // The host reports any failed __check_auth as a generic auth error.
  const hint = /Error\(Auth, InvalidAction\)/.test(String(text))
    ? ' — account authorization refused (not enough approver weight for this operation class, wrong signature scheme for the policy, or a frozen/limited account)'
    : '';
  throw new Error(`${context ? context + ': ' : ''}${first.slice(0, 400)}${hint}`);
}

export function describeCode(code) {
  const [name, description] = ERRORS[code] ?? [`Error${code}`, 'unknown'];
  return { code, name, description };
}
