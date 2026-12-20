//! `__check_auth` logic: how the account decides whether an authorization
//! entry is valid.
//!
//! Two kinds of signers exist:
//!
//! * **Human approvers** (`GryptAuth::Approvers`): ML-DSA and/or Ed25519
//!   signatures verified directly. Each authorized context is classified and
//!   must meet the threshold and signature mode of its class.
//! * **Agents** (`GryptAuth::Agent`): a registered agent attached as the single
//!   CAP-71 delegated signer. The account forwards authentication to the agent
//!   (`delegate_auth`) and only approves `token.transfer` calls that satisfy
//!   the agent's policy. This lets standard x402 / MPP facilitators settle
//!   pull payments from a Grypt account using ordinary Soroban auth entries.

use soroban_sdk::{
    auth::{Context, ContractContext},
    crypto::Hash,
    symbol_short, Address, Bytes, BytesN, Env, MuxedAddress, Symbol, TryFromVal, Vec,
};

use crate::agents;
use crate::crypto;
use crate::errors::Error;
use crate::events;
use crate::limits;
use crate::payments;
use crate::storage;
use crate::types::{AgentAuthMeta, ApproverSig, KIND_MPP_CHARGE, KIND_TRANSFER, KIND_X402};

/// Operation classes for calls the account makes on itself, ordered by the
/// authority they require.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum OpClass {
    None = 0,
    Safe = 1,
    Delegate = 2,
    Admin = 3,
}

/// Self-calls that can only *reduce* risk: one approver is enough so that an
/// emergency response is never blocked on gathering a quorum.
const SAFE_FNS: [&str; 4] = ["freeze", "revoke_agent", "pause_agent", "cancel_recovery"];
/// Self-calls that grant or widen agent spending power.
const DELEGATE_FNS: [&str; 3] = ["grant_agent", "update_agent", "resume_agent"];

fn classify_self(env: &Env, fn_name: &Symbol) -> OpClass {
    for name in SAFE_FNS {
        if *fn_name == Symbol::new(env, name) {
            return OpClass::Safe;
        }
    }
    for name in DELEGATE_FNS {
        if *fn_name == Symbol::new(env, name) {
            return OpClass::Delegate;
        }
    }
    OpClass::Admin
}

struct Spend {
    token: Address,
    to: Address,
    amount: i128,
}

/// Recognises `token.transfer(from = this account, to, amount)`. `to` may be a
/// plain or muxed address (CAP-67 token interface).
fn parse_transfer(env: &Env, me: &Address, c: &ContractContext) -> Option<Spend> {
    if c.fn_name != symbol_short!("transfer") || c.args.len() != 3 {
        return None;
    }
    let from = Address::try_from_val(env, &c.args.get_unchecked(0)).ok()?;
    if &from != me {
        return None;
    }
    let to = MuxedAddress::try_from_val(env, &c.args.get_unchecked(1))
        .ok()?
        .address();
    let amount = i128::try_from_val(env, &c.args.get_unchecked(2)).ok()?;
    Some(Spend {
        token: c.contract.clone(),
        to,
        amount,
    })
}

fn zero_ref(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0u8; 32])
}

/// Verifies human approvals against every context of the authorization.
pub fn check_approvers(
    env: &Env,
    payload: &Hash<32>,
    sigs: Vec<ApproverSig>,
    contexts: &Vec<Context>,
) -> Result<(), Error> {
    let me = env.current_contract_address();
    let msg = Bytes::from_array(env, &payload.to_array());
    let tally = crypto::tally_approvals(env, &msg, &sigs)?;
    let policy = storage::get_policy(env);

    let admin_w = tally.weight(policy.admin_mode);
    let spend_w = tally.weight(policy.spend_mode);
    // Reaching admin quorum (always PQ) escalates spends past account limits.
    let escalated = admin_w >= policy.admin_threshold;

    let mut top = OpClass::None;
    let mut spent = false;

    for ctx in contexts.iter() {
        match ctx {
            Context::Contract(c) if c.contract == me => {
                let class = classify_self(env, &c.fn_name);
                let ok = match class {
                    OpClass::Safe => tally.either >= 1,
                    OpClass::Delegate => admin_w >= policy.delegate_threshold,
                    _ => escalated,
                };
                if !ok {
                    return Err(Error::InsufficientApprovals);
                }
                if class > top {
                    top = class;
                }
            }
            Context::Contract(c) => match parse_transfer(env, &me, &c) {
                Some(sp) => {
                    if sp.amount <= 0 {
                        return Err(Error::InvalidAmount);
                    }
                    payments::ensure_not_frozen(env)?;
                    if !escalated && spend_w < policy.spend_threshold {
                        return Err(Error::InsufficientApprovals);
                    }
                    let plan = limits::evaluate(env, &sp.token, sp.amount, !escalated)?;
                    limits::commit(env, &plan);
                    payments::record(
                        env,
                        None,
                        KIND_TRANSFER,
                        &sp.token,
                        &sp.to,
                        sp.amount,
                        zero_ref(env),
                        0,
                        -1,
                        -1,
                    );
                    spent = true;
                }
                // Any other external call (approve, DeFi, …) could move value
                // in arbitrary ways: it needs full admin authority.
                None => {
                    if !escalated {
                        return Err(Error::InsufficientApprovals);
                    }
                    top = OpClass::Admin;
                }
            },
            // Deploying contracts from the account is an admin action.
            _ => {
                if !escalated {
                    return Err(Error::InsufficientApprovals);
                }
                top = OpClass::Admin;
            }
        }
    }

    let (class, mode, weight) = match top {
        OpClass::Admin => (symbol_short!("admin"), policy.admin_mode, admin_w),
        OpClass::Delegate => (symbol_short!("delegate"), policy.admin_mode, admin_w),
        OpClass::Safe if !spent => (symbol_short!("safe"), policy.spend_mode, tally.either),
        _ if escalated => (symbol_short!("spend_esc"), policy.admin_mode, admin_w),
        _ => (symbol_short!("spend"), policy.spend_mode, spend_w),
    };
    events::HumanAuthorized {
        class,
        approvers: tally.ids,
        weight,
        mode,
        pq_verified: tally.pq_count,
        ed25519_verified: tally.ed_count,
    }
    .publish(env);
    Ok(())
}

/// Verifies an agent pull-payment authorization (CAP-71 delegated signer).
pub fn check_agent(env: &Env, meta: AgentAuthMeta, contexts: &Vec<Context>) -> Result<(), Error> {
    let delegates = env.custom_account().get_delegated_signers();
    if delegates.len() != 1 {
        return Err(Error::InvalidDelegates);
    }
    let agent = delegates.get_unchecked(0);
    // The agent must have signed exactly this payload and call tree.
    env.custom_account().delegate_auth(&agent);

    payments::ensure_not_frozen(env)?;
    if meta.kind != KIND_X402 && meta.kind != KIND_MPP_CHARGE {
        return Err(Error::InvalidKind);
    }
    if contexts.is_empty() {
        return Err(Error::UnsupportedContext);
    }
    let me = env.current_contract_address();
    for ctx in contexts.iter() {
        let c = match ctx {
            Context::Contract(c) => c,
            _ => return Err(Error::UnsupportedContext),
        };
        let sp = parse_transfer(env, &me, &c).ok_or(Error::UnsupportedContext)?;
        let plan = agents::evaluate_spend(env, &agent, &sp.token, &sp.to, sp.amount, meta.kind)?;
        let acct = limits::evaluate(env, &sp.token, sp.amount, true)?;
        agents::commit_spend(env, &plan);
        limits::commit(env, &acct);
        payments::record(
            env,
            Some(agent.clone()),
            meta.kind,
            &sp.token,
            &sp.to,
            sp.amount,
            meta.reference.clone(),
            0,
            plan.remaining_daily,
            plan.remaining_total,
        );
    }
    Ok(())
}
