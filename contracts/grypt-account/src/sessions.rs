//! MPP session mode.
//!
//! An agent opens a session for one payee with a deposit (the session's
//! maximum). The full deposit is charged against the agent's policy and the
//! account limits up front, so the payee knows the budget is reserved. The
//! agent then pays off-chain by handing the payee *cumulative* vouchers signed
//! with a per-session Ed25519 key; the payee redeems the latest voucher at any
//! time with `mpp_claim`. Closing the session releases the unused deposit back
//! to the agent's allowance.

use soroban_sdk::{xdr::ToXdr, Address, Bytes, BytesN, Env};

use crate::agents;
use crate::errors::Error;
use crate::events;
use crate::limits;
use crate::payments;
use crate::storage;
use crate::types::{Session, SessionStatus, KIND_MPP_SESSION};

const VOUCHER_DOMAIN: &[u8] = b"grypt:mpp-voucher:v1";

/// Digest a voucher key signs: H(domain ‖ account ‖ session id ‖ cumulative).
pub fn voucher_digest(env: &Env, session_id: u64, cumulative: i128) -> BytesN<32> {
    let mut b = Bytes::from_slice(env, VOUCHER_DOMAIN);
    b.append(&env.current_contract_address().to_xdr(env));
    b.append(&Bytes::from_array(env, &session_id.to_be_bytes()));
    b.append(&Bytes::from_array(env, &cumulative.to_be_bytes()));
    env.crypto().sha256(&b).to_bytes()
}

#[allow(clippy::too_many_arguments)]
pub fn open(
    env: &Env,
    agent: Address,
    token: Address,
    payee: Address,
    deposit: i128,
    expires_at: u64,
    voucher_key: BytesN<32>,
    reference: BytesN<32>,
) -> Result<Session, Error> {
    agent.require_auth();
    payments::ensure_not_frozen(env)?;
    let now = env.ledger().timestamp();
    if expires_at <= now {
        return Err(Error::InvalidSession);
    }
    // A session may not outlive the delegation that funds it.
    let d = storage::get_delegation(env, &agent).ok_or(Error::AgentNotFound)?;
    if d.policy.valid_until != 0 && expires_at > d.policy.valid_until {
        return Err(Error::InvalidSession);
    }
    let plan = agents::evaluate_spend(env, &agent, &token, &payee, deposit, KIND_MPP_SESSION)?;
    let acct = limits::evaluate(env, &token, deposit, true)?;
    agents::commit_spend(env, &plan);
    limits::commit(env, &acct);

    let session = Session {
        id: storage::next_session_id(env),
        agent: agent.clone(),
        token,
        payee,
        deposit,
        claimed: 0,
        voucher_key,
        reference,
        opened_at: now,
        expires_at,
        status: SessionStatus::Open,
    };
    storage::set_session(env, &session);
    events::SessionOpened {
        agent,
        session: session.clone(),
    }
    .publish(env);
    Ok(session)
}

/// Redeems a cumulative voucher. Anyone may submit it; funds only ever go to
/// the session's payee.
pub fn claim(
    env: &Env,
    session_id: u64,
    cumulative: i128,
    signature: BytesN<64>,
) -> Result<i128, Error> {
    payments::ensure_not_frozen(env)?;
    let mut s = storage::get_session(env, session_id).ok_or(Error::SessionNotFound)?;
    if s.status != SessionStatus::Open {
        return Err(Error::SessionClosed);
    }
    if env.ledger().timestamp() > s.expires_at {
        return Err(Error::SessionExpired);
    }
    if cumulative > s.deposit {
        return Err(Error::VoucherExceedsDeposit);
    }
    if cumulative <= s.claimed {
        return Err(Error::VoucherNotIncreasing);
    }
    let digest: Bytes = voucher_digest(env, session_id, cumulative).into();
    env.crypto()
        .ed25519_verify(&s.voucher_key, &digest, &signature);

    let delta = cumulative - s.claimed;
    s.claimed = cumulative;
    storage::set_session(env, &s);
    payments::transfer_out(env, &s.token, &s.payee, delta);

    let report = agents::report(env, &s.agent);
    let (rd, rt) = report
        .and_then(|r| r.allowances.iter().find(|a| a.token == s.token))
        .map(|a| (a.remaining_today, a.remaining_total))
        .unwrap_or((0, 0));
    payments::record(
        env,
        Some(s.agent.clone()),
        KIND_MPP_SESSION,
        &s.token,
        &s.payee,
        delta,
        s.reference.clone(),
        s.id,
        rd,
        rt,
    );
    Ok(delta)
}

/// Closes a session. The agent or payee may close at any time; after expiry
/// anyone may. The unclaimed deposit is released back to the allowances.
pub fn close(env: &Env, caller: Address, session_id: u64) -> Result<i128, Error> {
    let mut s = storage::get_session(env, session_id).ok_or(Error::SessionNotFound)?;
    if s.status != SessionStatus::Open {
        return Err(Error::SessionClosed);
    }
    let expired = env.ledger().timestamp() > s.expires_at;
    if !expired && caller != s.agent && caller != s.payee {
        return Err(Error::NotSessionParty);
    }
    caller.require_auth();

    let released = s.deposit - s.claimed;
    s.status = SessionStatus::Closed;
    storage::set_session(env, &s);
    if released > 0 {
        agents::release(env, &s.agent, &s.token, released, s.opened_at);
        limits::release(env, &s.token, released);
    }
    events::SessionClosed {
        session_id,
        claimed: s.claimed,
        released,
        closed_by: caller,
    }
    .publish(env);
    Ok(released)
}
