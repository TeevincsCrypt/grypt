//! Delegation enforcement: every rule of an agent policy.

extern crate std;

use soroban_sdk::{testutils::Address as _, vec, Address, BytesN, String};

use super::helpers::*;
use crate::{
    AgentPolicy, AgentStatus, AssetRule, Error, PaymentRequest, KIND_MPP_CHARGE, KIND_MPP_SESSION,
    KIND_TRANSFER, KIND_X402,
};

struct Ctx {
    s: Setup,
    agent: Address,
    merchant: Address,
}

fn ctx_with(f: impl FnOnce(&mut AgentPolicy)) -> Ctx {
    let s = setup();
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let merchant = Address::generate(&s.env);
    let mut p = basic_policy(&s.env, &s.token, &[&merchant]);
    f(&mut p);
    s.client().grant_agent(&agent, &p);
    Ctx { s, agent, merchant }
}

fn ctx() -> Ctx {
    ctx_with(|_| {})
}

impl Ctx {
    fn req(&self, amount: i128, kind: u32) -> PaymentRequest {
        PaymentRequest {
            token: self.s.token.clone(),
            to: self.merchant.clone(),
            amount,
            kind,
            reference: BytesN::from_array(&self.s.env, &[0xab; 32]),
        }
    }
    fn pay(&self, amount: i128, kind: u32) -> Result<crate::Receipt, Error> {
        match self
            .s
            .client()
            .try_pay(&self.agent, &self.req(amount, kind))
        {
            Ok(Ok(r)) => Ok(r),
            Err(Ok(e)) => Err(e),
            other => panic!("unexpected {:?}", other),
        }
    }
}

#[test]
fn agent_pays_within_policy_and_gets_receipt() {
    let c = ctx();
    let r = c.pay(60, KIND_X402).unwrap();
    // the agent (and only the agent) authorized this call
    let auths = c.s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, c.agent);
    assert_eq!(r.id, 1);
    assert_eq!(r.agent, Some(c.agent.clone()));
    assert_eq!(r.kind, KIND_X402);
    assert_eq!(r.amount, 60);
    assert_eq!(r.remaining_daily, 190);
    assert_eq!(r.remaining_total, 940);
    assert_eq!(c.s.balance(&c.merchant), 60);
    // receipt is stored on chain
    assert_eq!(c.s.client().get_receipt(&1), Some(r));
    assert_eq!(c.s.client().receipt_count(), 1);
}

#[test]
fn per_tx_limit() {
    let c = ctx();
    assert_eq!(
        c.pay(101, KIND_TRANSFER),
        Err(Error::AgentPerTxLimitExceeded)
    );
    assert!(c.pay(100, KIND_TRANSFER).is_ok());
}

#[test]
fn daily_cap_resets_after_window() {
    let c = ctx();
    c.pay(100, KIND_TRANSFER).unwrap();
    c.pay(100, KIND_TRANSFER).unwrap();
    assert_eq!(c.pay(51, KIND_TRANSFER), Err(Error::AgentDailyCapExceeded));
    c.pay(50, KIND_TRANSFER).unwrap();
    advance(&c.s.env, 86_400);
    c.pay(100, KIND_TRANSFER).unwrap();
}

#[test]
fn total_cap() {
    let c = ctx();
    for _ in 0..4 {
        c.pay(100, KIND_TRANSFER).unwrap();
        c.pay(100, KIND_TRANSFER).unwrap();
        advance(&c.s.env, 86_400);
    }
    c.pay(100, KIND_TRANSFER).unwrap();
    c.pay(100, KIND_TRANSFER).unwrap(); // 1000 total
    advance(&c.s.env, 86_400);
    assert_eq!(c.pay(1, KIND_TRANSFER), Err(Error::AgentTotalCapExceeded));
}

#[test]
fn recipient_whitelist() {
    let c = ctx();
    let mut req = c.req(10, KIND_TRANSFER);
    req.to = Address::generate(&c.s.env);
    assert_eq!(
        c.s.client().try_pay(&c.agent, &req),
        Err(Ok(Error::RecipientNotAllowed))
    );
}

#[test]
fn any_recipient_flag() {
    let c = ctx_with(|p| p.any_recipient = true);
    let mut req = c.req(10, KIND_TRANSFER);
    req.to = Address::generate(&c.s.env);
    assert!(c.s.client().try_pay(&c.agent, &req).is_ok());
}

#[test]
fn asset_allow_list() {
    let c = ctx();
    let other =
        c.s.env
            .register_stellar_asset_contract_v2(Address::generate(&c.s.env))
            .address();
    let mut req = c.req(10, KIND_TRANSFER);
    req.token = other;
    assert_eq!(
        c.s.client().try_pay(&c.agent, &req),
        Err(Ok(Error::AssetNotAllowed))
    );
}

#[test]
fn payment_type_allow_list() {
    let c = ctx_with(|p| p.payment_types = KIND_TRANSFER);
    assert_eq!(c.pay(10, KIND_X402), Err(Error::PaymentTypeNotAllowed));
    assert_eq!(
        c.pay(10, KIND_MPP_CHARGE),
        Err(Error::PaymentTypeNotAllowed)
    );
    assert!(c.pay(10, KIND_TRANSFER).is_ok());
    // composite or unknown kinds are rejected outright
    assert_eq!(
        c.pay(10, KIND_TRANSFER | KIND_X402),
        Err(Error::InvalidKind)
    );
    assert_eq!(c.pay(10, 64), Err(Error::InvalidKind));
    // sessions must go through mpp_open_session
    assert_eq!(c.pay(10, KIND_MPP_SESSION), Err(Error::InvalidKind));
}

#[test]
fn validity_window() {
    let now = 1_800_000_000u64;
    let c = ctx_with(|p| {
        p.valid_from = now + 100;
        p.valid_until = now + 1000;
    });
    assert_eq!(c.pay(10, KIND_TRANSFER), Err(Error::AgentNotYetValid));
    advance(&c.s.env, 200);
    assert!(c.pay(10, KIND_TRANSFER).is_ok());
    advance(&c.s.env, 1000);
    assert_eq!(c.pay(10, KIND_TRANSFER), Err(Error::AgentExpired));
}

#[test]
fn tx_count_limit() {
    let c = ctx_with(|p| p.max_txs_per_day = 2);
    c.pay(1, KIND_TRANSFER).unwrap();
    c.pay(1, KIND_TRANSFER).unwrap();
    assert_eq!(c.pay(1, KIND_TRANSFER), Err(Error::AgentTxCountExceeded));
}

#[test]
fn invalid_amounts() {
    let c = ctx();
    assert_eq!(c.pay(0, KIND_TRANSFER), Err(Error::InvalidAmount));
    assert_eq!(c.pay(-5, KIND_TRANSFER), Err(Error::InvalidAmount));
}

#[test]
fn revoke_pause_resume() {
    let c = ctx();
    c.s.client().pause_agent(&c.agent);
    assert_eq!(c.pay(1, KIND_TRANSFER), Err(Error::AgentNotActive));
    c.s.client().resume_agent(&c.agent);
    assert!(c.pay(1, KIND_TRANSFER).is_ok());
    c.s.client().revoke_agent(&c.agent);
    assert_eq!(c.pay(1, KIND_TRANSFER), Err(Error::AgentNotActive));
    // revoked is terminal for this delegation version
    assert_eq!(
        c.s.client().try_resume_agent(&c.agent),
        Err(Ok(Error::AgentNotActive))
    );
    assert_eq!(
        c.s.client().get_agent(&c.agent).unwrap().status,
        AgentStatus::Revoked
    );
}

#[test]
fn update_keeps_usage_and_bumps_version() {
    let c = ctx();
    c.pay(100, KIND_TRANSFER).unwrap();
    let mut p = c.s.client().get_agent(&c.agent).unwrap().policy;
    p.daily_cap_set(&c.s.env, 150);
    let d = c.s.client().update_agent(&c.agent, &p);
    assert_eq!(d.version, 2);
    assert_eq!(
        d.policy_hash,
        c.s.env
            .crypto()
            .sha256(&soroban_sdk::xdr::ToXdr::to_xdr(p.clone(), &c.s.env))
            .to_bytes()
    );
    // 100 already spent today; new daily cap 150
    assert_eq!(c.pay(51, KIND_TRANSFER), Err(Error::AgentDailyCapExceeded));
    assert!(c.pay(50, KIND_TRANSFER).is_ok());
}

#[test]
fn regrant_after_revoke_starts_fresh_budget() {
    let c = ctx();
    c.pay(100, KIND_TRANSFER).unwrap();
    c.pay(100, KIND_TRANSFER).unwrap();
    c.s.client().revoke_agent(&c.agent);
    let p = basic_policy(&c.s.env, &c.s.token, &[&c.merchant]);
    // cannot grant twice while active
    let other = Address::generate(&c.s.env);
    c.s.client().grant_agent(&other, &p);
    assert_eq!(
        c.s.client().try_grant_agent(&other, &p),
        Err(Ok(Error::AgentAlreadyExists))
    );

    let d = c.s.client().grant_agent(&c.agent, &p);
    assert_eq!(d.version, 2);
    assert!(c.pay(100, KIND_TRANSFER).is_ok());
    assert!(c.pay(100, KIND_TRANSFER).is_ok());
    assert_eq!(c.s.client().list_agents().len(), 2);
}

#[test]
fn can_pay_is_a_pure_dry_run() {
    let c = ctx();
    let d = c.s.client().can_pay(&c.agent, &c.req(80, KIND_TRANSFER));
    assert!(d.allowed);
    assert_eq!(d.remaining_daily, 170);
    let d = c.s.client().can_pay(&c.agent, &c.req(500, KIND_TRANSFER));
    assert!(!d.allowed);
    assert_eq!(d.code, Error::AgentPerTxLimitExceeded as u32);
    // nothing was spent
    assert_eq!(
        c.s.client()
            .agent_report(&c.agent)
            .unwrap()
            .allowances
            .get(0)
            .unwrap()
            .spent_today,
        0
    );
    assert_eq!(c.s.balance(&c.merchant), 0);
}

#[test]
fn agent_report_shows_remaining_limits() {
    let c = ctx();
    c.pay(70, KIND_TRANSFER).unwrap();
    let r = c.s.client().agent_report(&c.agent).unwrap();
    let a = r.allowances.get(0).unwrap();
    assert_eq!(a.spent_today, 70);
    assert_eq!(a.remaining_today, 180);
    assert_eq!(a.remaining_total, 930);
    assert_eq!(r.txs_today, 1);
    assert!(r.usable_now);
}

#[test]
fn invalid_policies_rejected() {
    let s = setup();
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let base = basic_policy(&s.env, &s.token, &[&agent]);
    let mut bad = std::vec::Vec::new();
    let mut p = base.clone();
    p.assets = vec![&s.env];
    bad.push(p);
    let mut p = base.clone();
    p.assets = vec![
        &s.env,
        AssetRule {
            token: s.token.clone(),
            max_per_tx: 100,
            daily_cap: 50,
            total_cap: 1000,
        },
    ];
    bad.push(p);
    let mut p = base.clone();
    p.recipients = vec![&s.env];
    bad.push(p);
    let mut p = base.clone();
    p.payment_types = 0;
    bad.push(p);
    let mut p = base.clone();
    p.valid_until = 1; // in the past
    bad.push(p);
    let mut p = base.clone();
    p.label = String::from_str(&s.env, "x".repeat(65).as_str());
    bad.push(p);
    for p in bad {
        assert_eq!(
            s.client().try_grant_agent(&agent, &p),
            Err(Ok(Error::InvalidAgentPolicy))
        );
    }
}

trait PolicyExt {
    fn daily_cap_set(&mut self, env: &soroban_sdk::Env, cap: i128);
}
impl PolicyExt for AgentPolicy {
    fn daily_cap_set(&mut self, env: &soroban_sdk::Env, cap: i128) {
        let mut r = self.assets.get(0).unwrap();
        r.daily_cap = cap;
        self.assets = vec![env, r];
    }
}
