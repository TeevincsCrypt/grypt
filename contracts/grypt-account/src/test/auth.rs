//! Signature verification and operation-class tests using real ML-DSA
//! signatures and real auth entries (no mocking).

extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::Address as _,
    vec, Address, Bytes, BytesN, IntoVal, String, Symbol, Val, Vec,
};

use super::helpers::*;
use crate::{
    ApproverSig, Error, GryptAuth, PaymentRequest, SigMode, SignaturePolicy, KIND_TRANSFER,
};

fn args(s: &Setup, v: &[Val]) -> Vec<Val> {
    let mut out = Vec::new(&s.env);
    for x in v {
        out.push_back(*x);
    }
    out
}

#[test]
fn admin_op_with_pq_quorum_succeeds() {
    let s = setup();
    let agent = Address::generate(&s.env);
    let merchant = Address::generate(&s.env);
    let policy = basic_policy(&s.env, &s.token, &[&merchant]);

    s.approve(
        "grant_agent",
        args(&s, &[agent.into_val(&s.env), policy.into_val(&s.env)]),
        &[s.s(0), s.s(2)], // ML-DSA-44 + ML-DSA-87
        true,
        false,
    );
    let d = s.client().grant_agent(&agent, &policy);
    assert_eq!(d.version, 1);
    assert_eq!(s.client().get_agent(&agent).unwrap().policy, policy);
}

#[test]
fn admin_op_below_threshold_fails() {
    let s = setup();
    let agent = Address::generate(&s.env);
    let policy = basic_policy(&s.env, &s.token, &[&agent]);
    s.approve(
        "grant_agent",
        args(&s, &[agent.into_val(&s.env), policy.into_val(&s.env)]),
        &[s.s(1)],
        true,
        false,
    );
    assert!(s.client().try_grant_agent(&agent, &policy).is_err());
}

#[test]
fn admin_op_rejects_classical_only_signatures() {
    // Two valid Ed25519 approvals do NOT satisfy a PQ-only admin policy: a
    // quantum adversary who forged Ed25519 could not grant authority.
    let s = setup();
    let agent = Address::generate(&s.env);
    let policy = basic_policy(&s.env, &s.token, &[&agent]);
    s.approve(
        "grant_agent",
        args(&s, &[agent.into_val(&s.env), policy.into_val(&s.env)]),
        &[s.s(0), s.s(1)],
        false,
        true,
    );
    assert!(s.client().try_grant_agent(&agent, &policy).is_err());
}

#[test]
fn tampered_ml_dsa_signature_is_rejected() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[7u8; 32]);
    let good = s.s(0).sign(&s.env, &payload.to_array(), true, false);
    let mut raw = good.pq.clone().unwrap();
    raw.set(10, raw.get(10).unwrap() ^ 0xff);
    let bad = GryptAuth::Approvers(vec![
        &s.env,
        ApproverSig {
            id: 1,
            pq: Some(raw),
            ed25519: None,
        },
    ]);

    let ctx = self_ctx(&s, "freeze");
    // the valid signature passes the (single approver) freeze class…
    let ok = GryptAuth::Approvers(vec![&s.env, good]);
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(&s.account, &payload, ok.into_val(&s.env), &ctx)
        .is_ok());
    // …the tampered one aborts verification.
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(&s.account, &payload, bad.into_val(&s.env), &ctx)
        .is_err());
}

#[test]
fn wrong_length_signature_is_rejected_with_code() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[1u8; 32]);
    let short = GryptAuth::Approvers(vec![
        &s.env,
        ApproverSig {
            id: 1,
            pq: Some(Bytes::from_slice(&s.env, &[0u8; 100])),
            ed25519: None,
        },
    ]);
    let r = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        short.into_val(&s.env),
        &self_ctx(&s, "freeze"),
    );
    assert_eq!(r, Err(Ok(Error::InvalidSignatureLength)));
}

#[test]
fn duplicate_approver_cannot_count_twice() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[3u8; 32]);
    let a = s.s(0).sign(&s.env, &payload.to_array(), true, false);
    let dup = GryptAuth::Approvers(vec![&s.env, a.clone(), a]);
    let r = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        dup.into_val(&s.env),
        &self_ctx(&s, "set_policy"),
    );
    assert_eq!(r, Err(Ok(Error::DuplicateApprover)));
}

#[test]
fn unknown_approver_rejected() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[3u8; 32]);
    let mut sig = s.s(0).sign(&s.env, &payload.to_array(), true, false);
    sig.id = 99;
    let r = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        GryptAuth::Approvers(vec![&s.env, sig]).into_val(&s.env),
        &self_ctx(&s, "freeze"),
    );
    assert_eq!(r, Err(Ok(Error::UnknownApprover)));
}

#[test]
fn op_classes_have_distinct_requirements() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[9u8; 32]);
    let one = sign_all(&s.env, &[s.s(0)], &payload.to_array(), true, false);
    let check = |f: &str, auth: &GryptAuth| {
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            auth.into_val(&s.env),
            &self_ctx(&s, f),
        )
    };
    // safe class: one approver
    for f in ["freeze", "revoke_agent", "pause_agent", "cancel_recovery"] {
        assert!(check(f, &one).is_ok(), "{f}");
    }
    // delegate + admin: quorum of 2
    for f in [
        "grant_agent",
        "update_agent",
        "resume_agent",
        "set_policy",
        "unfreeze",
        "upgrade",
        "add_approver",
    ] {
        assert_eq!(check(f, &one), Err(Ok(Error::InsufficientApprovals)), "{f}");
    }
    let two = sign_all(&s.env, &[s.s(0), s.s(1)], &payload.to_array(), true, false);
    for f in ["grant_agent", "set_policy", "unfreeze"] {
        assert!(check(f, &two).is_ok(), "{f}");
    }
}

#[test]
fn hybrid_mode_requires_both_schemes() {
    let s = setup_with(SignaturePolicy {
        admin_mode: SigMode::Hybrid,
        admin_threshold: 2,
        delegate_threshold: 2,
        spend_mode: SigMode::PqOnly,
        spend_threshold: 1,
    });
    let payload = BytesN::from_array(&s.env, &[5u8; 32]);
    let p = payload.to_array();
    let ctx = self_ctx(&s, "set_policy");
    let run = |a: GryptAuth| {
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            a.into_val(&s.env),
            &ctx,
        )
    };

    // PQ only from both approvers -> not enough in hybrid mode
    assert_eq!(
        run(sign_all(&s.env, &[s.s(0), s.s(1)], &p, true, false)),
        Err(Ok(Error::InsufficientApprovals))
    );
    // Ed25519 only -> not enough
    assert_eq!(
        run(sign_all(&s.env, &[s.s(0), s.s(1)], &p, false, true)),
        Err(Ok(Error::InsufficientApprovals))
    );
    // both schemes from both approvers -> ok
    assert!(run(sign_all(&s.env, &[s.s(0), s.s(1)], &p, true, true)).is_ok());
}

#[test]
fn policy_validation() {
    let s = setup();
    let either_admin = SignaturePolicy {
        admin_mode: SigMode::Either,
        admin_threshold: 1,
        delegate_threshold: 1,
        spend_mode: SigMode::Either,
        spend_threshold: 1,
    };
    let too_high = SignaturePolicy {
        admin_threshold: 4,
        ..default_policy()
    };
    // hybrid capacity is only 2 (approver #3 has no Ed25519)
    let hybrid3 = SignaturePolicy {
        admin_mode: SigMode::Hybrid,
        admin_threshold: 3,
        ..default_policy()
    };
    for p in [either_admin, too_high, hybrid3] {
        s.approve(
            "set_policy",
            vec![&s.env, p.into_val(&s.env)],
            &[s.s(0), s.s(1)],
            true,
            false,
        );
        assert_eq!(s.client().try_set_policy(&p), Err(Ok(Error::InvalidPolicy)));
    }
    let good = SignaturePolicy {
        admin_threshold: 3,
        ..default_policy()
    };
    s.approve(
        "set_policy",
        vec![&s.env, good.into_val(&s.env)],
        &[s.s(0), s.s(1)],
        true,
        false,
    );
    s.client().set_policy(&good);
    assert_eq!(s.client().get_policy(), good);
}

#[test]
fn approver_management() {
    let s = setup();
    let newcomer = Signer::new(4, Some(crate::MlDsaLevel::MlDsa44), false);
    let input = newcomer.input(&s.env, 2);
    s.approve(
        "add_approver",
        vec![&s.env, input.into_val(&s.env)],
        &[s.s(0), s.s(1)],
        true,
        false,
    );
    assert_eq!(s.client().add_approver(&input), 4);
    assert_eq!(s.client().get_approvers().len(), 4);

    // duplicate key rejected
    s.approve(
        "add_approver",
        vec![&s.env, input.into_val(&s.env)],
        &[s.s(0), s.s(1)],
        true,
        false,
    );
    assert_eq!(
        s.client().try_add_approver(&input),
        Err(Ok(Error::DuplicateKey))
    );

    // removal that would break the policy is refused
    let p = SignaturePolicy {
        admin_threshold: 5,
        ..default_policy()
    };
    s.approve(
        "set_policy",
        vec![&s.env, p.into_val(&s.env)],
        &[s.s(0), s.s(1), s.s(2)],
        true,
        false,
    );
    // threshold 5 needs weight 1+1+1+2 = 5 -> ok now
    s.client().set_policy(&p);
    s.approve(
        "remove_approver",
        vec![&s.env, 4u32.into_val(&s.env)],
        &[s.s(0), s.s(1), s.s(2), &newcomer],
        true,
        false,
    );
    assert_eq!(
        s.client().try_remove_approver(&4),
        Err(Ok(Error::InvalidPolicy))
    );
}

#[test]
fn freeze_blocks_all_outflows_until_quorum_unfreezes() {
    let s = setup();
    s.env.mock_all_auths_allowing_non_root_auth();
    let agent = Address::generate(&s.env);
    let merchant = Address::generate(&s.env);
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&merchant]));
    s.env.set_auths(&[]);

    // a single approver freezes, with a real ML-DSA-87 signature
    let reason = String::from_str(&s.env, "agent key suspected compromised");
    s.approve(
        "freeze",
        vec![&s.env, reason.into_val(&s.env)],
        &[s.s(2)],
        true,
        false,
    );
    s.client().freeze(&reason);
    assert!(s.client().freeze_state().is_some());

    s.env.mock_all_auths();
    let req = PaymentRequest {
        token: s.token.clone(),
        to: merchant.clone(),
        amount: 10,
        kind: KIND_TRANSFER,
        reference: zero32(&s.env),
    };
    assert_eq!(s.client().try_pay(&agent, &req), Err(Ok(Error::Frozen)));
    assert_eq!(s.client().can_pay(&agent, &req).code, Error::Frozen as u32);

    // human spends are blocked too
    let payload = BytesN::from_array(&s.env, &[1u8; 32]);
    let auth = sign_all(&s.env, &[s.s(0), s.s(1)], &payload.to_array(), true, false);
    let r = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        auth.into_val(&s.env),
        &transfer_ctx(&s, &merchant, 5),
    );
    assert_eq!(r, Err(Ok(Error::Frozen)));

    // one approver cannot unfreeze
    s.env.set_auths(&[]);
    s.approve("unfreeze", Vec::new(&s.env), &[s.s(0)], true, false);
    assert!(s.client().try_unfreeze().is_err());
    s.approve("unfreeze", Vec::new(&s.env), &[s.s(0), s.s(1)], true, false);
    s.client().unfreeze();
    assert!(s.client().freeze_state().is_none());
}

// ---------------------------------------------------------------------------

pub fn self_ctx(s: &Setup, f: &str) -> Vec<Context> {
    vec![
        &s.env,
        Context::Contract(ContractContext {
            contract: s.account.clone(),
            fn_name: Symbol::new(&s.env, f),
            args: Vec::new(&s.env),
        }),
    ]
}

pub fn transfer_ctx(s: &Setup, to: &Address, amount: i128) -> Vec<Context> {
    vec![
        &s.env,
        Context::Contract(ContractContext {
            contract: s.token.clone(),
            fn_name: Symbol::new(&s.env, "transfer"),
            args: (s.account.clone(), to.clone(), amount).into_val(&s.env),
        }),
    ]
}

#[test]
fn ml_dsa_verification_fits_transaction_budget() {
    // Measures the real metered cost of approving an admin op with two
    // ML-DSA approvers (44 + 87) and checks it stays well under the 100M
    // instruction transaction limit.
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[8u8; 32]);
    let auth = sign_all(&s.env, &[s.s(0), s.s(2)], &payload.to_array(), true, false);
    s.env.cost_estimate().budget().reset_default();
    s.env
        .try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            auth.into_val(&s.env),
            &self_ctx(&s, "set_policy"),
        )
        .unwrap();
    let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("check_auth with ML-DSA-44 + ML-DSA-87: {cpu} cpu instructions");
    assert!(cpu < 50_000_000);
}
