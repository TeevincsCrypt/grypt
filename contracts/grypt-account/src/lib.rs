//! # Grypt Account
//!
//! A quantum-resistant Soroban smart account that delegates limited,
//! rule-bound spending power to AI agents.
//!
//! * Human approvers authenticate with **ML-DSA** (FIPS 204, verified by the
//!   Protocol 30 host functions) and optionally **Ed25519** (hybrid mode).
//! * Authority-granting operations always require post-quantum signatures and
//!   a configurable weighted quorum.
//! * Agents spend only within an on-chain policy (per-tx / daily / lifetime
//!   caps, recipient and asset allow-lists, payment types, validity window,
//!   tx count), through `pay`, MPP sessions, or CAP-71 delegated auth entries
//!   (x402 / MPP charge pull payments).
//! * Account-wide limits, velocity control, emergency freeze and a timelocked
//!   ML-DSA guardian recovery protect the whole account.
//! * Every action emits an event; every payment produces a stored receipt.
//!
//! Module map:
//!
//! | module      | responsibility                                  |
//! |-------------|-------------------------------------------------|
//! | `account`   | `__check_auth`: approvals and agent auth         |
//! | `crypto`    | ML-DSA / Ed25519 verification, approval tally    |
//! | `approvers` | approver set and signature policy                |
//! | `agents`    | delegations and agent policy enforcement         |
//! | `limits`    | account-level limits and velocity                |
//! | `payments`  | `pay`, `can_pay`, receipts                       |
//! | `sessions`  | MPP session mode                                 |
//! | `recovery`  | guardian recovery                                |
//! | `storage`   | storage layout and TTL                           |
//! | `events`    | audit events                                     |

#![no_std]

mod account;
mod agents;
mod approvers;
mod crypto;
mod errors;
mod events;
mod limits;
mod payments;
mod recovery;
mod sessions;
mod storage;
mod types;

#[cfg(test)]
mod test;

pub use errors::Error;
pub use types::*;

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    panic_with_error, Address, BytesN, ContractExecutable, Env, String, Vec,
};

/// Contract interface version.
pub const VERSION: u32 = 1;

#[contract]
pub struct GryptAccount;

/// Requires the account's own authorization, i.e. human approvals checked by
/// `__check_auth` against the operation class of the calling function.
fn require_self(env: &Env) {
    storage::bump_instance(env);
    env.current_contract_address().require_auth();
}

fn unwrap<T>(env: &Env, r: Result<T, Error>) -> T {
    match r {
        Ok(v) => v,
        Err(e) => panic_with_error!(env, e),
    }
}

#[contractimpl]
impl GryptAccount {
    /// Creates the account with its approvers, signature policy and optional
    /// recovery configuration.
    pub fn __constructor(
        env: Env,
        approvers: Vec<ApproverInput>,
        policy: SignaturePolicy,
        recovery: Option<RecoveryConfig>,
    ) {
        if approvers.is_empty() {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        for a in approvers.iter() {
            unwrap(&env, approvers::add(&env, a));
        }
        unwrap(&env, approvers::validate_policy(&env, &policy));
        storage::set_policy(&env, &policy);
        let recovery_enabled = recovery.is_some();
        if let Some(c) = recovery {
            unwrap(&env, recovery::set_config(&env, c));
        }
        storage::bump_instance(&env);
        events::AccountInitialized {
            approvers: approvers.len(),
            policy,
            recovery_enabled,
        }
        .publish(&env);
    }

    // =====================================================================
    // Admin (admin_threshold @ admin_mode)
    // =====================================================================

    pub fn add_approver(env: Env, approver: ApproverInput) -> Result<u32, Error> {
        require_self(&env);
        approvers::add(&env, approver)
    }

    /// Removes an approver; fails if the current policy could no longer be met.
    pub fn remove_approver(env: Env, id: u32) -> Result<(), Error> {
        require_self(&env);
        approvers::remove(&env, id)?;
        if storage::get_approver_ids(&env).is_empty() {
            return Err(Error::InvalidPolicy);
        }
        approvers::validate_policy(&env, &storage::get_policy(&env))
    }

    pub fn set_policy(env: Env, policy: SignaturePolicy) -> Result<(), Error> {
        require_self(&env);
        approvers::validate_policy(&env, &policy)?;
        storage::set_policy(&env, &policy);
        events::PolicyUpdated { policy }.publish(&env);
        Ok(())
    }

    /// Sets (or with `None` removes) the account-wide limit for a token.
    pub fn set_account_limit(
        env: Env,
        token: Address,
        limit: Option<AssetLimit>,
    ) -> Result<(), Error> {
        require_self(&env);
        match &limit {
            Some(l) => {
                limits::validate_limit(l)?;
                storage::set_account_limit(&env, &token, l);
            }
            None => storage::del_account_limit(&env, &token),
        }
        events::AccountLimitSet { token, limit }.publish(&env);
        Ok(())
    }

    /// Sets (or with `None` removes) the account-wide velocity control.
    pub fn set_velocity(env: Env, velocity: Option<Velocity>) -> Result<(), Error> {
        require_self(&env);
        match &velocity {
            Some(v) => {
                limits::validate_velocity(v)?;
                storage::set_velocity(&env, v);
            }
            None => storage::clear_velocity(&env),
        }
        events::VelocitySet { velocity }.publish(&env);
        Ok(())
    }

    pub fn set_recovery_config(env: Env, config: RecoveryConfig) -> Result<(), Error> {
        require_self(&env);
        recovery::set_config(&env, config)
    }

    pub fn unfreeze(env: Env) -> Result<(), Error> {
        require_self(&env);
        let f = storage::get_freeze(&env).ok_or(Error::NotFrozen)?;
        storage::clear_freeze(&env);
        events::Unfrozen {
            frozen_since: f.since,
        }
        .publish(&env);
        Ok(())
    }

    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        require_self(&env);
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(wasm_hash.clone()));
        events::Upgraded { wasm_hash }.publish(&env);
    }

    // =====================================================================
    // Delegation (delegate_threshold @ admin_mode)
    // =====================================================================

    /// Delegates limited spending power to `agent` under `policy`.
    pub fn grant_agent(env: Env, agent: Address, policy: AgentPolicy) -> Result<Delegation, Error> {
        require_self(&env);
        agents::grant(&env, agent, policy)
    }

    /// Replaces an agent's policy (usage counters are kept).
    pub fn update_agent(
        env: Env,
        agent: Address,
        policy: AgentPolicy,
    ) -> Result<Delegation, Error> {
        require_self(&env);
        agents::update(&env, agent, policy)
    }

    pub fn resume_agent(env: Env, agent: Address) -> Result<(), Error> {
        require_self(&env);
        agents::set_status(&env, &agent, AgentStatus::Active)
    }

    // =====================================================================
    // Safe operations (any single approver)
    // =====================================================================

    /// Emergency freeze: blocks every outflow (human, agent, sessions).
    pub fn freeze(env: Env, reason: String) -> Result<(), Error> {
        require_self(&env);
        if storage::get_freeze(&env).is_none() {
            storage::set_freeze(
                &env,
                &FreezeState {
                    reason: reason.clone(),
                    since: env.ledger().timestamp(),
                },
            );
            events::Frozen { reason }.publish(&env);
        }
        Ok(())
    }

    /// Instantly and permanently revokes an agent's delegation.
    pub fn revoke_agent(env: Env, agent: Address) -> Result<(), Error> {
        require_self(&env);
        agents::set_status(&env, &agent, AgentStatus::Revoked)
    }

    pub fn pause_agent(env: Env, agent: Address) -> Result<(), Error> {
        require_self(&env);
        agents::set_status(&env, &agent, AgentStatus::Paused)
    }

    pub fn cancel_recovery(env: Env) -> Result<(), Error> {
        require_self(&env);
        recovery::cancel(&env)
    }

    // =====================================================================
    // Agent execution
    // =====================================================================

    /// Agent push payment (standard transfer, x402 or MPP charge). Returns a
    /// verifiable receipt; fails with a specific `Error` when policy blocks it.
    pub fn pay(env: Env, agent: Address, request: PaymentRequest) -> Result<Receipt, Error> {
        storage::bump_instance(&env);
        payments::pay(&env, agent, request)
    }

    /// Opens an MPP session reserving `deposit` for `payee`.
    #[allow(clippy::too_many_arguments)]
    pub fn mpp_open_session(
        env: Env,
        agent: Address,
        token: Address,
        payee: Address,
        deposit: i128,
        expires_at: u64,
        voucher_key: BytesN<32>,
        reference: BytesN<32>,
    ) -> Result<Session, Error> {
        storage::bump_instance(&env);
        sessions::open(
            &env,
            agent,
            token,
            payee,
            deposit,
            expires_at,
            voucher_key,
            reference,
        )
    }

    /// Redeems a cumulative session voucher; pays the delta to the payee.
    pub fn mpp_claim(
        env: Env,
        session_id: u64,
        cumulative: i128,
        signature: BytesN<64>,
    ) -> Result<i128, Error> {
        storage::bump_instance(&env);
        sessions::claim(&env, session_id, cumulative, signature)
    }

    /// Closes a session and releases the unused deposit.
    pub fn mpp_close_session(env: Env, caller: Address, session_id: u64) -> Result<i128, Error> {
        storage::bump_instance(&env);
        sessions::close(&env, caller, session_id)
    }

    // =====================================================================
    // Recovery (guardian signatures, verified inline)
    // =====================================================================

    pub fn initiate_recovery(
        env: Env,
        request: RecoveryRequest,
        signatures: Vec<GuardianSig>,
    ) -> Result<PendingRecovery, Error> {
        storage::bump_instance(&env);
        recovery::initiate(&env, request, signatures)
    }

    /// Completes a recovery once its timelock has elapsed. Callable by anyone.
    pub fn finalize_recovery(env: Env) -> Result<(), Error> {
        storage::bump_instance(&env);
        recovery::finalize(&env)
    }

    // =====================================================================
    // Views
    // =====================================================================

    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    pub fn get_policy(env: Env) -> SignaturePolicy {
        storage::get_policy(&env)
    }

    pub fn get_approvers(env: Env) -> Vec<ApproverView> {
        let mut out = Vec::new(&env);
        for a in storage::all_approvers(&env).iter() {
            out.push_back(approvers::view(&env, &a));
        }
        out
    }

    pub fn list_agents(env: Env) -> Vec<Address> {
        storage::get_agents(&env)
    }

    pub fn get_agent(env: Env, agent: Address) -> Option<Delegation> {
        storage::get_delegation(&env, &agent)
    }

    /// Delegation plus live remaining limits.
    pub fn agent_report(env: Env, agent: Address) -> Option<AgentReport> {
        agents::report(&env, &agent)
    }

    /// Dry-runs a payment against every rule without changing state.
    pub fn can_pay(env: Env, agent: Address, request: PaymentRequest) -> PolicyDecision {
        payments::can_pay(&env, &agent, &request)
    }

    pub fn get_account_limit(env: Env, token: Address) -> Option<AssetLimit> {
        storage::get_account_limit(&env, &token)
    }

    pub fn get_account_usage(env: Env, token: Address) -> WindowUsage {
        storage::get_account_usage(&env, &token)
    }

    pub fn get_velocity(env: Env) -> Option<Velocity> {
        storage::get_velocity(&env)
    }

    pub fn get_velocity_usage(env: Env) -> WindowUsage {
        storage::get_velocity_usage(&env)
    }

    pub fn freeze_state(env: Env) -> Option<FreezeState> {
        storage::get_freeze(&env)
    }

    pub fn get_recovery(env: Env) -> Option<RecoveryView> {
        recovery::view(&env)
    }

    pub fn get_pending_recovery(env: Env) -> Option<PendingRecovery> {
        storage::get_pending_recovery(&env)
    }

    /// The digest guardians must sign to initiate `request` now.
    pub fn recovery_digest(env: Env, request: RecoveryRequest) -> BytesN<32> {
        recovery::digest(&env, &request)
    }

    /// The digest a session voucher key signs for `cumulative`.
    pub fn voucher_digest(env: Env, session_id: u64, cumulative: i128) -> BytesN<32> {
        sessions::voucher_digest(&env, session_id, cumulative)
    }

    pub fn get_receipt(env: Env, id: u64) -> Option<Receipt> {
        storage::get_receipt(&env, id)
    }

    pub fn receipt_count(env: Env) -> u64 {
        storage::receipt_count(&env)
    }

    pub fn get_session(env: Env, id: u64) -> Option<Session> {
        storage::get_session(&env, id)
    }
}

#[contractimpl]
impl CustomAccountInterface for GryptAccount {
    type Signature = GryptAuth;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: GryptAuth,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        storage::bump_instance(&env);
        match signature {
            GryptAuth::Approvers(sigs) => {
                account::check_approvers(&env, &signature_payload, sigs, &auth_contexts)
            }
            GryptAuth::Agent(meta) => account::check_agent(&env, meta, &auth_contexts),
        }
    }
}
