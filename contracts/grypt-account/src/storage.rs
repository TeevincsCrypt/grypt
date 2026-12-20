//! Storage layout and TTL management.
//!
//! * **Instance** storage holds small, always-needed configuration (policy,
//!   approver ids, counters, freeze flag). It shares the contract's TTL.
//! * **Persistent** storage holds per-entity records (approvers with their
//!   large ML-DSA keys, delegations, usage counters, receipts, sessions).
//!   Every read or write extends the entry's TTL (in small increments) so
//!   active accounts stay live.

use soroban_sdk::{contracttype, Address, Env, IntoVal, TryFromVal, Val, Vec};

use crate::types::{
    Approver, AssetLimit, Delegation, FreezeState, PendingRecovery, Receipt, RecoveryConfig,
    Session, SignaturePolicy, Velocity, WindowUsage,
};

const DAY_LEDGERS: u32 = 17_280; // ~5s ledgers
/// Entries touched by a call are extended when they are within a day of
/// expiring…
pub const BUMP_THRESHOLD: u32 = DAY_LEDGERS;
/// …back up to a week. Increments stay small so no single caller (often an
/// agent) is billed a large rent payment. Long-term retention of the shared
/// code entry is an explicit, permissionless maintenance step
/// (`ExtendFootprintTtl`, see `scripts/maintain.sh`); archived entries are
/// restored automatically (Protocol 23+) if it is ever skipped.
pub const BUMP_TO: u32 = 7 * DAY_LEDGERS;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    // ---- instance ----
    Policy,
    ApproverIds,
    NextApproverId,
    Freeze,
    Velocity,
    VelocityUsage,
    NextReceiptId,
    NextSessionId,
    RecoveryNonce,
    // ---- persistent ----
    Approver(u32),
    Recovery,
    PendingRecovery,
    AccountLimit(Address),
    AccountUsage(Address),
    Agents,
    Agent(Address),
    /// (agent, token) amount usage in the agent's 24h window + lifetime.
    AgentAssetUsage(Address, Address),
    /// agent tx count usage in the 24h window (+ lifetime in `amount`).
    AgentTxUsage(Address),
    Receipt(u64),
    Session(u64),
}

// ---------------------------------------------------------------------------
// generic helpers
// ---------------------------------------------------------------------------

/// Extends the contract instance (not the large, shared code entry).
pub fn bump_instance(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        BUMP_THRESHOLD,
        BUMP_TO,
    );
}

fn get_p<V: TryFromVal<Env, Val>>(env: &Env, key: &DataKey) -> Option<V> {
    let s = env.storage().persistent();
    let v: Option<V> = s.get(key);
    if v.is_some() {
        s.extend_ttl(key, BUMP_THRESHOLD, BUMP_TO);
    }
    v
}

fn set_p<V: IntoVal<Env, Val>>(env: &Env, key: &DataKey, v: &V) {
    let s = env.storage().persistent();
    s.set(key, v);
    s.extend_ttl(key, BUMP_THRESHOLD, BUMP_TO);
}

fn del_p(env: &Env, key: &DataKey) {
    env.storage().persistent().remove(key);
}

fn get_i<V: TryFromVal<Env, Val>>(env: &Env, key: &DataKey) -> Option<V> {
    env.storage().instance().get(key)
}

fn set_i<V: IntoVal<Env, Val>>(env: &Env, key: &DataKey, v: &V) {
    env.storage().instance().set(key, v);
}

fn next_counter(env: &Env, key: &DataKey, start: u64) -> u64 {
    let id: u64 = get_i(env, key).unwrap_or(start);
    set_i(env, key, &(id + 1));
    id
}

// ---------------------------------------------------------------------------
// policy & approvers
// ---------------------------------------------------------------------------

pub fn get_policy(env: &Env) -> SignaturePolicy {
    get_i(env, &DataKey::Policy).unwrap()
}
pub fn set_policy(env: &Env, p: &SignaturePolicy) {
    set_i(env, &DataKey::Policy, p);
}

pub fn get_approver_ids(env: &Env) -> Vec<u32> {
    get_i(env, &DataKey::ApproverIds).unwrap_or(Vec::new(env))
}
pub fn set_approver_ids(env: &Env, ids: &Vec<u32>) {
    set_i(env, &DataKey::ApproverIds, ids);
}
pub fn next_approver_id(env: &Env) -> u32 {
    next_counter(env, &DataKey::NextApproverId, 1) as u32
}
pub fn get_approver(env: &Env, id: u32) -> Option<Approver> {
    get_p(env, &DataKey::Approver(id))
}
pub fn set_approver(env: &Env, a: &Approver) {
    set_p(env, &DataKey::Approver(a.id), a);
}
pub fn del_approver(env: &Env, id: u32) {
    del_p(env, &DataKey::Approver(id));
}
pub fn all_approvers(env: &Env) -> Vec<Approver> {
    let mut out = Vec::new(env);
    for id in get_approver_ids(env).iter() {
        if let Some(a) = get_approver(env, id) {
            out.push_back(a);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// freeze
// ---------------------------------------------------------------------------

pub fn get_freeze(env: &Env) -> Option<FreezeState> {
    get_i(env, &DataKey::Freeze)
}
pub fn set_freeze(env: &Env, f: &FreezeState) {
    set_i(env, &DataKey::Freeze, f);
}
pub fn clear_freeze(env: &Env) {
    env.storage().instance().remove(&DataKey::Freeze);
}

// ---------------------------------------------------------------------------
// account limits
// ---------------------------------------------------------------------------

pub fn get_account_limit(env: &Env, token: &Address) -> Option<AssetLimit> {
    get_p(env, &DataKey::AccountLimit(token.clone()))
}
pub fn set_account_limit(env: &Env, token: &Address, l: &AssetLimit) {
    set_p(env, &DataKey::AccountLimit(token.clone()), l);
}
pub fn del_account_limit(env: &Env, token: &Address) {
    del_p(env, &DataKey::AccountLimit(token.clone()));
}
pub fn get_account_usage(env: &Env, token: &Address) -> WindowUsage {
    get_p(env, &DataKey::AccountUsage(token.clone())).unwrap_or_default()
}
pub fn set_account_usage(env: &Env, token: &Address, u: &WindowUsage) {
    set_p(env, &DataKey::AccountUsage(token.clone()), u);
}
pub fn get_velocity(env: &Env) -> Option<Velocity> {
    get_i(env, &DataKey::Velocity)
}
pub fn set_velocity(env: &Env, v: &Velocity) {
    set_i(env, &DataKey::Velocity, v);
}
pub fn clear_velocity(env: &Env) {
    env.storage().instance().remove(&DataKey::Velocity);
}
pub fn get_velocity_usage(env: &Env) -> WindowUsage {
    get_i(env, &DataKey::VelocityUsage).unwrap_or_default()
}
pub fn set_velocity_usage(env: &Env, u: &WindowUsage) {
    set_i(env, &DataKey::VelocityUsage, u);
}

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

pub fn get_agents(env: &Env) -> Vec<Address> {
    get_p(env, &DataKey::Agents).unwrap_or(Vec::new(env))
}
pub fn set_agents(env: &Env, a: &Vec<Address>) {
    set_p(env, &DataKey::Agents, a);
}
pub fn get_delegation(env: &Env, agent: &Address) -> Option<Delegation> {
    get_p(env, &DataKey::Agent(agent.clone()))
}
pub fn set_delegation(env: &Env, d: &Delegation) {
    set_p(env, &DataKey::Agent(d.agent.clone()), d);
}
pub fn get_agent_asset_usage(env: &Env, agent: &Address, token: &Address) -> AgentAssetUsage {
    get_p(env, &DataKey::AgentAssetUsage(agent.clone(), token.clone())).unwrap_or_default()
}
pub fn set_agent_asset_usage(env: &Env, agent: &Address, token: &Address, u: &AgentAssetUsage) {
    set_p(
        env,
        &DataKey::AgentAssetUsage(agent.clone(), token.clone()),
        u,
    );
}
pub fn del_agent_asset_usage(env: &Env, agent: &Address, token: &Address) {
    del_p(env, &DataKey::AgentAssetUsage(agent.clone(), token.clone()));
}
pub fn get_agent_tx_usage(env: &Env, agent: &Address) -> AgentTxUsage {
    get_p(env, &DataKey::AgentTxUsage(agent.clone())).unwrap_or_default()
}
pub fn set_agent_tx_usage(env: &Env, agent: &Address, u: &AgentTxUsage) {
    set_p(env, &DataKey::AgentTxUsage(agent.clone()), u);
}
pub fn del_agent_tx_usage(env: &Env, agent: &Address) {
    del_p(env, &DataKey::AgentTxUsage(agent.clone()));
}

/// Amount usage of one agent for one asset.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AgentAssetUsage {
    pub window_start: u64,
    pub spent_window: i128,
    pub spent_total: i128,
}

/// Payment-count usage of one agent.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AgentTxUsage {
    pub window_start: u64,
    pub txs_window: u32,
    pub txs_total: u32,
    pub last_at: u64,
}

// ---------------------------------------------------------------------------
// receipts & sessions
// ---------------------------------------------------------------------------

pub fn next_receipt_id(env: &Env) -> u64 {
    next_counter(env, &DataKey::NextReceiptId, 1)
}
pub fn receipt_count(env: &Env) -> u64 {
    get_i::<u64>(env, &DataKey::NextReceiptId).unwrap_or(1) - 1
}
pub fn get_receipt(env: &Env, id: u64) -> Option<Receipt> {
    get_p(env, &DataKey::Receipt(id))
}
pub fn set_receipt(env: &Env, r: &Receipt) {
    set_p(env, &DataKey::Receipt(r.id), r);
}

pub fn next_session_id(env: &Env) -> u64 {
    next_counter(env, &DataKey::NextSessionId, 1)
}
pub fn get_session(env: &Env, id: u64) -> Option<Session> {
    get_p(env, &DataKey::Session(id))
}
pub fn set_session(env: &Env, s: &Session) {
    set_p(env, &DataKey::Session(s.id), s);
}

// ---------------------------------------------------------------------------
// recovery
// ---------------------------------------------------------------------------

pub fn get_recovery(env: &Env) -> Option<RecoveryConfig> {
    get_p(env, &DataKey::Recovery)
}
pub fn set_recovery(env: &Env, c: &RecoveryConfig) {
    set_p(env, &DataKey::Recovery, c);
}
pub fn get_pending_recovery(env: &Env) -> Option<PendingRecovery> {
    get_p(env, &DataKey::PendingRecovery)
}
pub fn set_pending_recovery(env: &Env, p: &PendingRecovery) {
    set_p(env, &DataKey::PendingRecovery, p);
}
pub fn del_pending_recovery(env: &Env) {
    del_p(env, &DataKey::PendingRecovery);
}
pub fn recovery_nonce(env: &Env) -> u64 {
    get_i(env, &DataKey::RecoveryNonce).unwrap_or(0)
}
pub fn bump_recovery_nonce(env: &Env) {
    let n = recovery_nonce(env) + 1;
    set_i(env, &DataKey::RecoveryNonce, &n);
}
