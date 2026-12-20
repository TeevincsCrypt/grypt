//! Account-level limits, velocity and admin escalation for human spends.

extern crate std;

use soroban_sdk::{testutils::Address as _, token::TokenClient, vec, Address, BytesN, IntoVal};

use super::auth::transfer_ctx;
use super::helpers::*;
use crate::{AssetLimit, Error, PaymentRequest, Velocity, KIND_TRANSFER};

fn with_limit(s: &Setup) {
    let l = Some(AssetLimit {
        per_tx: 500,
        per_window: 800,
        window_secs: 86_400,
    });
    s.approve(
        "set_account_limit",
        vec![&s.env, s.token.into_val(&s.env), l.into_val(&s.env)],
        &[s.s(0), s.s(1)],
        true,
        false,
    );
    s.client().set_account_limit(&s.token, &l);
}

#[test]
fn human_spend_with_single_approver_respects_account_limits() {
    let s = setup();
    with_limit(&s);
    let to = Address::generate(&s.env);
    let token = TokenClient::new(&s.env, &s.token);

    // one Ed25519 approval (spend_mode = Either, threshold 1) moves 400
    authorize(
        &s.env,
        &s.account,
        &s.token,
        "transfer",
        vec![
            &s.env,
            s.account.into_val(&s.env),
            to.into_val(&s.env),
            400i128.into_val(&s.env),
        ],
        |p| sign_all(&s.env, &[s.s(0)], p, false, true),
    );
    token.transfer(&s.account, &to, &400);
    assert_eq!(s.balance(&to), 400);
    let r = s.client().get_receipt(&1).unwrap();
    assert_eq!(r.agent, None); // human-initiated

    // per-tx limit
    let payload = BytesN::from_array(&s.env, &[2u8; 32]);
    let one = sign_all(&s.env, &[s.s(0)], &payload.to_array(), true, false);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            one.clone().into_val(&s.env),
            &transfer_ctx(&s, &to, 501)
        ),
        Err(Ok(Error::AccountPerTxLimitExceeded))
    );
    // window limit: 400 already spent, 500 more would exceed 800
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            one.into_val(&s.env),
            &transfer_ctx(&s, &to, 500)
        ),
        Err(Ok(Error::AccountWindowLimitExceeded))
    );
}

#[test]
fn admin_quorum_escalates_past_limits() {
    let s = setup();
    with_limit(&s);
    let to = Address::generate(&s.env);
    authorize(
        &s.env,
        &s.account,
        &s.token,
        "transfer",
        vec![
            &s.env,
            s.account.into_val(&s.env),
            to.into_val(&s.env),
            5_000i128.into_val(&s.env),
        ],
        |p| sign_all(&s.env, &[s.s(0), s.s(2)], p, true, false),
    );
    TokenClient::new(&s.env, &s.token).transfer(&s.account, &to, &5_000);
    assert_eq!(s.balance(&to), 5_000);
}

#[test]
fn account_limits_bind_agents_too() {
    let s = setup();
    with_limit(&s);
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let to = Address::generate(&s.env);
    let mut p = basic_policy(&s.env, &s.token, &[&to]);
    let mut rule = p.assets.get(0).unwrap();
    rule.max_per_tx = 1000;
    rule.daily_cap = 5000;
    rule.total_cap = 10000;
    p.assets = vec![&s.env, rule];
    s.client().grant_agent(&agent, &p);

    let req = |amount| PaymentRequest {
        token: s.token.clone(),
        to: to.clone(),
        amount,
        kind: KIND_TRANSFER,
        reference: zero32(&s.env),
    };
    // agent policy allows 1000, account per-tx caps at 500
    assert_eq!(
        s.client().try_pay(&agent, &req(600)),
        Err(Ok(Error::AccountPerTxLimitExceeded))
    );
    s.client().pay(&agent, &req(500));
    s.client().pay(&agent, &req(300));
    assert_eq!(
        s.client().try_pay(&agent, &req(1)),
        Err(Ok(Error::AccountWindowLimitExceeded))
    );
    advance(&s.env, 86_400);
    s.client().pay(&agent, &req(1));
}

#[test]
fn velocity_control() {
    let s = setup();
    let v = Some(Velocity {
        max_txs: 3,
        window_secs: 3600,
    });
    s.approve(
        "set_velocity",
        vec![&s.env, v.into_val(&s.env)],
        &[s.s(0), s.s(1)],
        true,
        false,
    );
    s.client().set_velocity(&v);

    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let to = Address::generate(&s.env);
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&to]));
    let req = PaymentRequest {
        token: s.token.clone(),
        to: to.clone(),
        amount: 1,
        kind: KIND_TRANSFER,
        reference: zero32(&s.env),
    };
    for _ in 0..3 {
        s.client().pay(&agent, &req);
    }
    assert_eq!(
        s.client().try_pay(&agent, &req),
        Err(Ok(Error::AccountVelocityExceeded))
    );
    advance(&s.env, 3600);
    s.client().pay(&agent, &req);
}

#[test]
fn non_transfer_external_calls_need_admin_quorum() {
    let s = setup();
    let payload = BytesN::from_array(&s.env, &[4u8; 32]);
    let spender = Address::generate(&s.env);
    let ctx = vec![
        &s.env,
        soroban_sdk::auth::Context::Contract(soroban_sdk::auth::ContractContext {
            contract: s.token.clone(),
            fn_name: soroban_sdk::Symbol::new(&s.env, "approve"),
            args: (s.account.clone(), spender, 1_000_000i128, 99_999u32).into_val(&s.env),
        }),
    ];
    let one = sign_all(&s.env, &[s.s(0)], &payload.to_array(), true, true);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            one.into_val(&s.env),
            &ctx
        ),
        Err(Ok(Error::InsufficientApprovals))
    );
    let two = sign_all(&s.env, &[s.s(0), s.s(1)], &payload.to_array(), true, false);
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(&s.account, &payload, two.into_val(&s.env), &ctx)
        .is_ok());
}

#[test]
fn invalid_limits_rejected() {
    let s = setup();
    s.env.mock_all_auths();
    let bad = Some(AssetLimit {
        per_tx: 100,
        per_window: 50,
        window_secs: 10,
    });
    assert_eq!(
        s.client().try_set_account_limit(&s.token, &bad),
        Err(Ok(Error::InvalidLimit))
    );
    let bad = Some(Velocity {
        max_txs: 0,
        window_secs: 10,
    });
    assert_eq!(
        s.client().try_set_velocity(&bad),
        Err(Ok(Error::InvalidLimit))
    );
}
