//! Agent push payments (`pay`), dry runs (`can_pay`) and receipts.

use soroban_sdk::{symbol_short, token, Address, BytesN, Env};

use crate::agents;
use crate::errors::Error;
use crate::events;
use crate::limits;
use crate::storage;
use crate::types::{PaymentRequest, PolicyDecision, Receipt, KIND_MPP_SESSION};

pub fn ensure_not_frozen(env: &Env) -> Result<(), Error> {
    if storage::get_freeze(env).is_some() {
        return Err(Error::Frozen);
    }
    Ok(())
}

/// Moves `amount` of `token` out of the account. The account contract is the
/// direct invoker of the token, so its own authorization is implicit.
pub fn transfer_out(env: &Env, token: &Address, to: &Address, amount: i128) {
    token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
}

/// Stores a receipt and emits the `payment` event.
#[allow(clippy::too_many_arguments)]
pub fn record(
    env: &Env,
    agent: Option<Address>,
    kind: u32,
    token: &Address,
    to: &Address,
    amount: i128,
    reference: BytesN<32>,
    session_id: u64,
    remaining_daily: i128,
    remaining_total: i128,
) -> Receipt {
    let initiator = if agent.is_some() {
        symbol_short!("agent")
    } else {
        symbol_short!("human")
    };
    let receipt = Receipt {
        id: storage::next_receipt_id(env),
        agent,
        kind,
        token: token.clone(),
        to: to.clone(),
        amount,
        reference,
        session_id,
        ledger: env.ledger().sequence(),
        timestamp: env.ledger().timestamp(),
        remaining_daily,
        remaining_total,
    };
    storage::set_receipt(env, &receipt);
    events::Payment {
        initiator,
        kind,
        receipt: receipt.clone(),
    }
    .publish(env);
    receipt
}

/// Agent-initiated payment. The agent authorizes the call with its own key;
/// the account enforces the agent's policy and the account-level limits,
/// then pays from its own balance and returns a receipt.
pub fn pay(env: &Env, agent: Address, req: PaymentRequest) -> Result<Receipt, Error> {
    agent.require_auth();
    ensure_not_frozen(env)?;
    if req.kind == KIND_MPP_SESSION {
        // sessions have their own lifecycle (mpp_open_session / mpp_claim)
        return Err(Error::InvalidKind);
    }
    let plan = agents::evaluate_spend(env, &agent, &req.token, &req.to, req.amount, req.kind)?;
    let acct = limits::evaluate(env, &req.token, req.amount, true)?;
    agents::commit_spend(env, &plan);
    limits::commit(env, &acct);
    transfer_out(env, &req.token, &req.to, req.amount);
    Ok(record(
        env,
        Some(agent),
        req.kind,
        &req.token,
        &req.to,
        req.amount,
        req.reference,
        0,
        plan.remaining_daily,
        plan.remaining_total,
    ))
}

/// Dry run of `pay` (or of an agent auth-entry payment): evaluates the same
/// rules without changing state and reports the verdict and the remaining
/// allowance.
pub fn can_pay(env: &Env, agent: &Address, req: &PaymentRequest) -> PolicyDecision {
    let res = ensure_not_frozen(env)
        .and_then(|_| agents::evaluate_spend(env, agent, &req.token, &req.to, req.amount, req.kind))
        .and_then(|plan| limits::evaluate(env, &req.token, req.amount, true).map(|_| plan));
    match res {
        Ok(plan) => PolicyDecision {
            allowed: true,
            code: 0,
            remaining_daily: plan.remaining_daily,
            remaining_total: plan.remaining_total,
        },
        Err(e) => PolicyDecision {
            allowed: false,
            code: e as u32,
            remaining_daily: 0,
            remaining_total: 0,
        },
    }
}
