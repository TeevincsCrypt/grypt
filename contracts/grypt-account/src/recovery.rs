//! Post-quantum account recovery.
//!
//! Guardians hold ML-DSA keys only. A threshold of guardians signs a
//! `RecoveryRequest` (new approvers + policy) under a dedicated ML-DSA context.
//! Initiation starts a timelock during which any single approver can cancel.
//! After the delay anyone may finalize, which atomically replaces the approver
//! set and policy, optionally revokes every agent, and lifts any freeze.

use soroban_sdk::{xdr::ToXdr, Bytes, BytesN, Env, Vec};

use crate::agents;
use crate::approvers;
use crate::crypto::{self, key_id, RECOVERY_CONTEXT};
use crate::errors::Error;
use crate::events;
use crate::storage;
use crate::types::{GuardianSig, PendingRecovery, RecoveryConfig, RecoveryRequest, RecoveryView};

const RECOVERY_DOMAIN: &[u8] = b"grypt:recovery-request:v1";
const MAX_GUARDIANS: u32 = 10;

pub fn validate_config(c: &RecoveryConfig) -> Result<(), Error> {
    if c.guardians.is_empty() || c.guardians.len() > MAX_GUARDIANS {
        return Err(Error::InvalidRecoveryConfig);
    }
    if c.threshold == 0 || c.threshold > c.guardians.len() {
        return Err(Error::InvalidRecoveryConfig);
    }
    for g in c.guardians.iter() {
        crypto::validate_pq_key(&g.pq).map_err(|_| Error::InvalidRecoveryConfig)?;
    }
    Ok(())
}

pub fn set_config(env: &Env, c: RecoveryConfig) -> Result<(), Error> {
    validate_config(&c)?;
    storage::set_recovery(env, &c);
    events::RecoveryConfigured {
        guardians: c.guardians.len(),
        threshold: c.threshold,
        delay_secs: c.delay_secs,
    }
    .publish(env);
    Ok(())
}

/// The digest guardians sign:
/// H(domain ‖ account address ‖ recovery nonce ‖ request).
/// Binding the account and a nonce makes signatures single-use per account.
pub fn digest(env: &Env, request: &RecoveryRequest) -> BytesN<32> {
    let mut b = Bytes::from_slice(env, RECOVERY_DOMAIN);
    b.append(&env.current_contract_address().to_xdr(env));
    b.append(&Bytes::from_array(
        env,
        &storage::recovery_nonce(env).to_be_bytes(),
    ));
    b.append(&request.clone().to_xdr(env));
    env.crypto().sha256(&b).to_bytes()
}

pub fn initiate(
    env: &Env,
    request: RecoveryRequest,
    sigs: Vec<GuardianSig>,
) -> Result<PendingRecovery, Error> {
    let config = storage::get_recovery(env).ok_or(Error::RecoveryNotConfigured)?;
    if storage::get_pending_recovery(env).is_some() {
        return Err(Error::RecoveryPending);
    }
    if request.approvers.is_empty() {
        return Err(Error::InvalidPolicy);
    }
    approvers::validate_policy_for(&request.policy, &request.approvers)?;

    let digest = digest(env, &request);
    let msg: Bytes = digest.clone().into();
    let mut used: Vec<u32> = Vec::new(env);
    for s in sigs.iter() {
        if used.contains(s.guardian) {
            return Err(Error::InsufficientGuardianSignatures);
        }
        let g = config
            .guardians
            .get(s.guardian)
            .ok_or(Error::InsufficientGuardianSignatures)?;
        crypto::verify_ml_dsa(env, &g.pq, &msg, &s.signature, RECOVERY_CONTEXT)?;
        used.push_back(s.guardian);
    }
    if used.len() < config.threshold {
        return Err(Error::InsufficientGuardianSignatures);
    }

    let now = env.ledger().timestamp();
    let pending = PendingRecovery {
        request,
        nonce: storage::recovery_nonce(env),
        digest: digest.clone(),
        initiated_at: now,
        executable_at: now + config.delay_secs,
        guardians: used.clone(),
    };
    storage::set_pending_recovery(env, &pending);
    events::RecoveryInitiated {
        nonce: pending.nonce,
        digest,
        executable_at: pending.executable_at,
        guardians: used,
    }
    .publish(env);
    Ok(pending)
}

pub fn cancel(env: &Env) -> Result<(), Error> {
    let p = storage::get_pending_recovery(env).ok_or(Error::NoRecoveryPending)?;
    storage::del_pending_recovery(env);
    storage::bump_recovery_nonce(env);
    events::RecoveryCancelled { nonce: p.nonce }.publish(env);
    Ok(())
}

pub fn finalize(env: &Env) -> Result<(), Error> {
    let p = storage::get_pending_recovery(env).ok_or(Error::NoRecoveryPending)?;
    if env.ledger().timestamp() < p.executable_at {
        return Err(Error::RecoveryTimelockActive);
    }
    approvers::remove_all(env);
    for input in p.request.approvers.iter() {
        approvers::add(env, input)?;
    }
    approvers::validate_policy(env, &p.request.policy)?;
    storage::set_policy(env, &p.request.policy);
    events::PolicyUpdated {
        policy: p.request.policy,
    }
    .publish(env);

    let revoked = if p.request.revoke_agents {
        agents::revoke_all(env)
    } else {
        0
    };
    if let Some(f) = storage::get_freeze(env) {
        storage::clear_freeze(env);
        events::Unfrozen {
            frozen_since: f.since,
        }
        .publish(env);
    }
    storage::del_pending_recovery(env);
    storage::bump_recovery_nonce(env);
    events::RecoveryFinalized {
        nonce: p.nonce,
        approvers: p.request.approvers.len(),
        agents_revoked: revoked,
    }
    .publish(env);
    Ok(())
}

pub fn view(env: &Env) -> Option<RecoveryView> {
    let c = storage::get_recovery(env)?;
    let mut labels = Vec::new(env);
    let mut ids = Vec::new(env);
    for g in c.guardians.iter() {
        labels.push_back(g.label.clone());
        ids.push_back(key_id(env, &g.pq.public_key));
    }
    Some(RecoveryView {
        guardian_labels: labels,
        guardian_key_ids: ids,
        threshold: c.threshold,
        delay_secs: c.delay_secs,
        nonce: storage::recovery_nonce(env),
    })
}
