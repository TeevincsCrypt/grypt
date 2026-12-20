//! Post-quantum guardian recovery.

extern crate std;

use soroban_sdk::{testutils::Address as _, vec, Address, IntoVal, String, Vec};

use super::helpers::*;
use crate::{
    AgentStatus, Error, GuardianSig, MlDsaLevel, PaymentRequest, RecoveryRequest, SigMode,
    SignaturePolicy, KIND_TRANSFER,
};

fn new_owner(s: &Setup) -> (Signer, RecoveryRequest) {
    let fresh = Signer::new(9, Some(MlDsaLevel::MlDsa65), true);
    let req = RecoveryRequest {
        approvers: vec![&s.env, fresh.input(&s.env, 1)],
        policy: SignaturePolicy {
            admin_mode: SigMode::Hybrid,
            admin_threshold: 1,
            delegate_threshold: 1,
            spend_mode: SigMode::PqOnly,
            spend_threshold: 1,
        },
        revoke_agents: true,
    };
    (fresh, req)
}

fn sigs(s: &Setup, req: &RecoveryRequest, which: &[u32]) -> Vec<GuardianSig> {
    let digest = s.client().recovery_digest(req);
    let mut v = Vec::new(&s.env);
    for &g in which {
        v.push_back(GuardianSig {
            guardian: g,
            signature: guardian_sign(&s.env, &s.guardians[g as usize], &digest),
        });
    }
    v
}

#[test]
fn full_recovery_flow() {
    let s = setup();
    // an agent exists and the account is frozen (lost / compromised keys)
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let to = Address::generate(&s.env);
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&to]));
    s.client().freeze(&String::from_str(&s.env, "lost keys"));
    s.env.set_auths(&[]);

    let (fresh, req) = new_owner(&s);
    let p = s.client().initiate_recovery(&req, &sigs(&s, &req, &[0, 1]));
    assert_eq!(p.executable_at, 1_800_000_000 + 3600);

    // timelock
    assert_eq!(
        s.client().try_finalize_recovery(),
        Err(Ok(Error::RecoveryTimelockActive))
    );
    advance(&s.env, 3600);
    s.client().finalize_recovery();

    // old approvers gone, new one installed, agents revoked, freeze lifted
    let approvers = s.client().get_approvers();
    assert_eq!(approvers.len(), 1);
    assert_eq!(approvers.get(0).unwrap().pq_level, 65);
    assert_eq!(
        s.client().get_agent(&agent).unwrap().status,
        AgentStatus::Revoked
    );
    assert!(s.client().freeze_state().is_none());
    assert_eq!(s.client().get_recovery().unwrap().nonce, 1);

    // the new owner controls the account with a hybrid signature
    let new_id = approvers.get(0).unwrap().id;
    let new_signer = Signer {
        id: new_id,
        pq: fresh.pq,
        ed: fresh.ed,
    };
    let agent2 = Address::generate(&s.env);
    let pol = basic_policy(&s.env, &s.token, &[&to]);
    s.approve(
        "grant_agent",
        vec![&s.env, agent2.into_val(&s.env), pol.into_val(&s.env)],
        &[&new_signer],
        true,
        true,
    );
    s.client().grant_agent(&agent2, &pol);

    // old approvers can no longer act
    s.approve(
        "freeze",
        vec![&s.env, String::from_str(&s.env, "x").into_val(&s.env)],
        &[s.s(0)],
        true,
        false,
    );
    assert!(s
        .client()
        .try_freeze(&String::from_str(&s.env, "x"))
        .is_err());

    s.env.mock_all_auths();
    let r = PaymentRequest {
        token: s.token.clone(),
        to,
        amount: 1,
        kind: KIND_TRANSFER,
        reference: zero32(&s.env),
    };
    assert_eq!(
        s.client().try_pay(&agent, &r),
        Err(Ok(Error::AgentNotActive))
    );
    assert!(s.client().try_pay(&agent2, &r).is_ok());
}

#[test]
fn recovery_needs_guardian_threshold() {
    let s = setup();
    let (_, req) = new_owner(&s);
    assert_eq!(
        s.client()
            .try_initiate_recovery(&req, &sigs(&s, &req, &[0])),
        Err(Ok(Error::InsufficientGuardianSignatures))
    );
    // the same guardian twice does not count twice
    assert_eq!(
        s.client()
            .try_initiate_recovery(&req, &sigs(&s, &req, &[1, 1])),
        Err(Ok(Error::InsufficientGuardianSignatures))
    );
}

#[test]
fn approver_cancels_recovery_and_signatures_cannot_be_replayed() {
    let s = setup();
    let (_, req) = new_owner(&s);
    let guardian_sigs = sigs(&s, &req, &[0, 1]);
    s.client().initiate_recovery(&req, &guardian_sigs);
    assert_eq!(
        s.client().try_initiate_recovery(&req, &guardian_sigs),
        Err(Ok(Error::RecoveryPending))
    );

    // any single approver cancels (real ML-DSA signature)
    s.approve("cancel_recovery", Vec::new(&s.env), &[s.s(1)], true, false);
    s.client().cancel_recovery();
    assert!(s.client().get_pending_recovery().is_none());

    // nonce moved on: the old guardian signatures are now invalid
    assert!(s
        .client()
        .try_initiate_recovery(&req, &guardian_sigs)
        .is_err());
    advance(&s.env, 7200);
    assert_eq!(
        s.client().try_finalize_recovery(),
        Err(Ok(Error::NoRecoveryPending))
    );
}

#[test]
fn recovery_request_must_be_a_valid_configuration() {
    let s = setup();
    let (_, mut req) = new_owner(&s);
    req.policy.admin_threshold = 5;
    assert_eq!(
        s.client()
            .try_initiate_recovery(&req, &sigs(&s, &req, &[0, 1])),
        Err(Ok(Error::InvalidPolicy))
    );
}
