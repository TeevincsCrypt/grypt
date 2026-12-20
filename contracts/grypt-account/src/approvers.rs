//! Approver set and signature-policy management.

use soroban_sdk::{Env, Vec};

use crate::crypto::{key_id, validate_pq_key};
use crate::errors::Error;
use crate::events;
use crate::storage;
use crate::types::{Approver, ApproverInput, ApproverView, SigMode, SignaturePolicy};

const MAX_APPROVERS: u32 = 20;
const MAX_LABEL: u32 = 64;

/// Total weight that could approve under each mode.
struct Capacity {
    pq: u32,
    hybrid: u32,
    either: u32,
}

impl Capacity {
    fn of(&self, mode: SigMode) -> u32 {
        match mode {
            SigMode::PqOnly => self.pq,
            SigMode::Hybrid => self.hybrid,
            SigMode::Either => self.either,
        }
    }
}

fn capacity<'a, I: Iterator<Item = (bool, bool, u32)>>(items: I) -> Capacity {
    let mut c = Capacity {
        pq: 0,
        hybrid: 0,
        either: 0,
    };
    for (has_pq, has_ed, w) in items {
        c.either += w;
        if has_pq {
            c.pq += w;
        }
        if has_pq && has_ed {
            c.hybrid += w;
        }
    }
    c
}

/// Validates a policy against approvers given as (has_pq, has_ed25519, weight).
fn check_policy<I: Iterator<Item = (bool, bool, u32)>>(
    policy: &SignaturePolicy,
    approvers: I,
) -> Result<(), Error> {
    // Authority must always be protected by post-quantum signatures.
    if policy.admin_mode == SigMode::Either {
        return Err(Error::InvalidPolicy);
    }
    if policy.admin_threshold == 0 || policy.delegate_threshold == 0 || policy.spend_threshold == 0
    {
        return Err(Error::InvalidPolicy);
    }
    let cap = capacity(approvers);
    let admin_cap = cap.of(policy.admin_mode);
    if admin_cap < policy.admin_threshold || admin_cap < policy.delegate_threshold {
        return Err(Error::InvalidPolicy);
    }
    if cap.of(policy.spend_mode) < policy.spend_threshold {
        return Err(Error::InvalidPolicy);
    }
    Ok(())
}

/// Validates a policy against the currently registered approvers.
pub fn validate_policy(env: &Env, policy: &SignaturePolicy) -> Result<(), Error> {
    let approvers = storage::all_approvers(env);
    check_policy(
        policy,
        approvers
            .iter()
            .map(|a| (a.keys.pq().is_some(), a.keys.ed25519().is_some(), a.weight)),
    )
}

/// Validates a policy against a prospective approver set (used by recovery).
pub fn validate_policy_for(
    policy: &SignaturePolicy,
    inputs: &Vec<ApproverInput>,
) -> Result<(), Error> {
    check_policy(
        policy,
        inputs
            .iter()
            .map(|a| (a.keys.pq().is_some(), a.keys.ed25519().is_some(), a.weight)),
    )
}

fn validate_input(env: &Env, input: &ApproverInput) -> Result<(), Error> {
    if input.weight == 0 || input.label.len() > MAX_LABEL {
        return Err(Error::InvalidKey);
    }
    if let Some(pq) = input.keys.pq() {
        validate_pq_key(pq)?;
    }
    // Reject keys already held by another approver: one key must never be
    // able to count twice towards a threshold.
    let new_pq_id = input.keys.pq().map(|k| key_id(env, &k.public_key));
    for a in storage::all_approvers(env).iter() {
        if let (Some(e1), Some(e2)) = (a.keys.ed25519(), input.keys.ed25519()) {
            if e1 == e2 {
                return Err(Error::DuplicateKey);
            }
        }
        if let (Some(k), Some(id)) = (a.keys.pq(), &new_pq_id) {
            if &key_id(env, &k.public_key) == id {
                return Err(Error::DuplicateKey);
            }
        }
    }
    Ok(())
}

/// Registers an approver without touching the policy. Returns its id.
pub fn add(env: &Env, input: ApproverInput) -> Result<u32, Error> {
    let mut ids = storage::get_approver_ids(env);
    if ids.len() >= MAX_APPROVERS {
        return Err(Error::InvalidPolicy);
    }
    validate_input(env, &input)?;
    let id = storage::next_approver_id(env);
    let approver = Approver {
        id,
        label: input.label.clone(),
        weight: input.weight,
        keys: input.keys.clone(),
        added_at: env.ledger().timestamp(),
    };
    storage::set_approver(env, &approver);
    ids.push_back(id);
    storage::set_approver_ids(env, &ids);
    events::ApproverAdded {
        id,
        label: input.label,
        weight: input.weight,
        has_pq: input.keys.pq().is_some(),
        has_ed25519: input.keys.ed25519().is_some(),
    }
    .publish(env);
    Ok(id)
}

/// Removes an approver. The caller must re-validate the policy afterwards.
pub fn remove(env: &Env, id: u32) -> Result<(), Error> {
    let ids = storage::get_approver_ids(env);
    let idx = ids.first_index_of(id).ok_or(Error::ApproverNotFound)?;
    let mut ids = ids;
    ids.remove(idx);
    storage::set_approver_ids(env, &ids);
    storage::del_approver(env, id);
    events::ApproverRemoved { id }.publish(env);
    Ok(())
}

/// Removes every approver (recovery).
pub fn remove_all(env: &Env) {
    for id in storage::get_approver_ids(env).iter() {
        storage::del_approver(env, id);
        events::ApproverRemoved { id }.publish(env);
    }
    storage::set_approver_ids(env, &Vec::new(env));
}

pub fn view(env: &Env, a: &Approver) -> ApproverView {
    ApproverView {
        id: a.id,
        label: a.label.clone(),
        weight: a.weight,
        pq_level: a.keys.pq().map(|k| k.level as u32).unwrap_or(0),
        pq_key_id: a.keys.pq().map(|k| key_id(env, &k.public_key)),
        ed25519: a.keys.ed25519().cloned(),
        added_at: a.added_at,
    }
}
