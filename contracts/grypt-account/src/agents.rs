//! Agent delegation: grants, updates, status changes and spend enforcement.

use soroban_sdk::{xdr::ToXdr, Address, BytesN, Env, Vec};

use crate::errors::Error;
use crate::events;
use crate::storage::{self, AgentAssetUsage, AgentTxUsage};
use crate::types::{
    AgentPolicy, AgentReport, AgentStatus, AssetAllowance, Delegation, DAY_SECS, KIND_ALL,
};

const MAX_ASSETS: u32 = 10;
const MAX_RECIPIENTS: u32 = 50;
const MAX_AGENTS: u32 = 100;
const MAX_LABEL: u32 = 64;

/// Commitment to a policy: SHA-256 over its XDR encoding.
pub fn policy_hash(env: &Env, policy: &AgentPolicy) -> BytesN<32> {
    env.crypto().sha256(&policy.clone().to_xdr(env)).to_bytes()
}

pub fn validate_policy(env: &Env, p: &AgentPolicy) -> Result<(), Error> {
    if p.label.len() > MAX_LABEL {
        return Err(Error::InvalidAgentPolicy);
    }
    if p.assets.is_empty() || p.assets.len() > MAX_ASSETS {
        return Err(Error::InvalidAgentPolicy);
    }
    for (i, rule) in p.assets.iter().enumerate() {
        if rule.max_per_tx <= 0
            || rule.daily_cap < rule.max_per_tx
            || rule.total_cap < rule.daily_cap
        {
            return Err(Error::InvalidAgentPolicy);
        }
        // no duplicate tokens
        for other in p.assets.iter().skip(i + 1) {
            if other.token == rule.token {
                return Err(Error::InvalidAgentPolicy);
            }
        }
    }
    if p.recipients.len() > MAX_RECIPIENTS || (!p.any_recipient && p.recipients.is_empty()) {
        return Err(Error::InvalidAgentPolicy);
    }
    if p.payment_types == 0 || p.payment_types & !KIND_ALL != 0 {
        return Err(Error::InvalidAgentPolicy);
    }
    if p.valid_until != 0
        && (p.valid_until <= p.valid_from || p.valid_until <= env.ledger().timestamp())
    {
        return Err(Error::InvalidAgentPolicy);
    }
    Ok(())
}

fn clear_usage(env: &Env, d: &Delegation) {
    for rule in d.policy.assets.iter() {
        storage::del_agent_asset_usage(env, &d.agent, &rule.token);
    }
    storage::del_agent_tx_usage(env, &d.agent);
}

/// Grants a new delegation (or re-grants a revoked one with a fresh budget).
pub fn grant(env: &Env, agent: Address, policy: AgentPolicy) -> Result<Delegation, Error> {
    validate_policy(env, &policy)?;
    let now = env.ledger().timestamp();
    let version = match storage::get_delegation(env, &agent) {
        Some(existing) if existing.status != AgentStatus::Revoked => {
            return Err(Error::AgentAlreadyExists)
        }
        Some(existing) => {
            clear_usage(env, &existing);
            existing.version + 1
        }
        None => {
            let mut list = storage::get_agents(env);
            if list.len() >= MAX_AGENTS {
                return Err(Error::InvalidAgentPolicy);
            }
            list.push_back(agent.clone());
            storage::set_agents(env, &list);
            1
        }
    };
    let hash = policy_hash(env, &policy);
    let d = Delegation {
        agent: agent.clone(),
        policy: policy.clone(),
        status: AgentStatus::Active,
        version,
        policy_hash: hash.clone(),
        created_at: now,
        updated_at: now,
    };
    storage::set_delegation(env, &d);
    events::AgentGranted {
        agent,
        version,
        policy_hash: hash,
        policy,
    }
    .publish(env);
    Ok(d)
}

/// Replaces an agent's policy, keeping its usage counters.
pub fn update(env: &Env, agent: Address, policy: AgentPolicy) -> Result<Delegation, Error> {
    validate_policy(env, &policy)?;
    let mut d = storage::get_delegation(env, &agent).ok_or(Error::AgentNotFound)?;
    if d.status == AgentStatus::Revoked {
        return Err(Error::AgentNotActive);
    }
    d.version += 1;
    d.policy = policy.clone();
    d.policy_hash = policy_hash(env, &policy);
    d.updated_at = env.ledger().timestamp();
    storage::set_delegation(env, &d);
    events::AgentUpdated {
        agent,
        version: d.version,
        policy_hash: d.policy_hash.clone(),
        policy,
    }
    .publish(env);
    Ok(d)
}

pub fn set_status(env: &Env, agent: &Address, status: AgentStatus) -> Result<(), Error> {
    let mut d = storage::get_delegation(env, agent).ok_or(Error::AgentNotFound)?;
    if d.status == AgentStatus::Revoked {
        return Err(Error::AgentNotActive);
    }
    if d.status == status {
        return Ok(());
    }
    d.status = status;
    d.updated_at = env.ledger().timestamp();
    storage::set_delegation(env, &d);
    events::AgentStatusChanged {
        agent: agent.clone(),
        status,
    }
    .publish(env);
    Ok(())
}

/// Revokes every non-revoked agent; returns how many were revoked.
pub fn revoke_all(env: &Env) -> u32 {
    let mut n = 0;
    for agent in storage::get_agents(env).iter() {
        if set_status(env, &agent, AgentStatus::Revoked).is_ok() {
            n += 1;
        }
    }
    n
}

/// Checks that the delegation is usable right now.
pub fn check_usable(env: &Env, d: &Delegation) -> Result<(), Error> {
    if d.status != AgentStatus::Active {
        return Err(Error::AgentNotActive);
    }
    let now = env.ledger().timestamp();
    if now < d.policy.valid_from {
        return Err(Error::AgentNotYetValid);
    }
    if d.policy.valid_until != 0 && now > d.policy.valid_until {
        return Err(Error::AgentExpired);
    }
    Ok(())
}

fn rolled_asset(u: AgentAssetUsage, now: u64) -> AgentAssetUsage {
    if u.window_start == 0 || now >= u.window_start.saturating_add(DAY_SECS) {
        AgentAssetUsage {
            window_start: now,
            spent_window: 0,
            spent_total: u.spent_total,
        }
    } else {
        u
    }
}

fn rolled_tx(u: AgentTxUsage, now: u64) -> AgentTxUsage {
    if u.window_start == 0 || now >= u.window_start.saturating_add(DAY_SECS) {
        AgentTxUsage {
            window_start: now,
            txs_window: 0,
            txs_total: u.txs_total,
            last_at: u.last_at,
        }
    } else {
        u
    }
}

/// The state changes an agent spend would make.
pub struct AgentPlan {
    pub agent: Address,
    pub token: Address,
    asset_usage: AgentAssetUsage,
    tx_usage: AgentTxUsage,
    pub remaining_daily: i128,
    pub remaining_total: i128,
}

/// Evaluates every rule of the agent's policy for one payment.
///
/// `kind` must be a single `KIND_*` bit. Nothing is written.
pub fn evaluate_spend(
    env: &Env,
    agent: &Address,
    token: &Address,
    to: &Address,
    amount: i128,
    kind: u32,
) -> Result<AgentPlan, Error> {
    let d = storage::get_delegation(env, agent).ok_or(Error::AgentNotFound)?;
    check_usable(env, &d)?;
    let p = &d.policy;

    if kind == 0 || kind & (kind - 1) != 0 || kind & !KIND_ALL != 0 {
        return Err(Error::InvalidKind);
    }
    if p.payment_types & kind == 0 {
        return Err(Error::PaymentTypeNotAllowed);
    }
    if !p.any_recipient && !p.recipients.contains(to) {
        return Err(Error::RecipientNotAllowed);
    }
    let rule = p
        .assets
        .iter()
        .find(|r| &r.token == token)
        .ok_or(Error::AssetNotAllowed)?;
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    if amount > rule.max_per_tx {
        return Err(Error::AgentPerTxLimitExceeded);
    }

    let now = env.ledger().timestamp();
    let mut au = rolled_asset(storage::get_agent_asset_usage(env, agent, token), now);
    if au.spent_window + amount > rule.daily_cap {
        return Err(Error::AgentDailyCapExceeded);
    }
    if au.spent_total + amount > rule.total_cap {
        return Err(Error::AgentTotalCapExceeded);
    }
    let mut tu = rolled_tx(storage::get_agent_tx_usage(env, agent), now);
    if p.max_txs_per_day != 0 && tu.txs_window + 1 > p.max_txs_per_day {
        return Err(Error::AgentTxCountExceeded);
    }

    au.spent_window += amount;
    au.spent_total += amount;
    tu.txs_window += 1;
    tu.txs_total += 1;
    tu.last_at = now;

    Ok(AgentPlan {
        agent: agent.clone(),
        token: token.clone(),
        remaining_daily: rule.daily_cap - au.spent_window,
        remaining_total: rule.total_cap - au.spent_total,
        asset_usage: au,
        tx_usage: tu,
    })
}

pub fn commit_spend(env: &Env, plan: &AgentPlan) {
    storage::set_agent_asset_usage(env, &plan.agent, &plan.token, &plan.asset_usage);
    storage::set_agent_tx_usage(env, &plan.agent, &plan.tx_usage);
}

/// Gives back `amount` of budget (unused MPP session deposit). The lifetime
/// counter is always credited; the daily window only if it is still current.
pub fn release(env: &Env, agent: &Address, token: &Address, amount: i128, spent_at: u64) {
    let mut u = storage::get_agent_asset_usage(env, agent, token);
    u.spent_total = (u.spent_total - amount).max(0);
    let now = env.ledger().timestamp();
    if u.window_start <= spent_at && now < u.window_start.saturating_add(DAY_SECS) {
        u.spent_window = (u.spent_window - amount).max(0);
    }
    storage::set_agent_asset_usage(env, agent, token, &u);
}

/// Builds a live report of an agent's delegation and remaining allowances.
pub fn report(env: &Env, agent: &Address) -> Option<AgentReport> {
    let d = storage::get_delegation(env, agent)?;
    let now = env.ledger().timestamp();
    let mut allowances = Vec::new(env);
    for rule in d.policy.assets.iter() {
        let u = rolled_asset(storage::get_agent_asset_usage(env, agent, &rule.token), now);
        allowances.push_back(AssetAllowance {
            token: rule.token.clone(),
            max_per_tx: rule.max_per_tx,
            spent_today: u.spent_window,
            remaining_today: (rule.daily_cap - u.spent_window).min(rule.total_cap - u.spent_total),
            spent_total: u.spent_total,
            remaining_total: rule.total_cap - u.spent_total,
            window_resets_at: u.window_start + DAY_SECS,
        });
    }
    let tu = rolled_tx(storage::get_agent_tx_usage(env, agent), now);
    let usable_now = check_usable(env, &d).is_ok();
    Some(AgentReport {
        delegation: d,
        allowances,
        txs_today: tu.txs_window,
        txs_total: tu.txs_total,
        usable_now,
    })
}
