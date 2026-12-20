//! MPP session mode.

extern crate std;

use ed25519_dalek::{Signer as _, SigningKey};
use soroban_sdk::{testutils::Address as _, Address, BytesN, String};

use super::helpers::*;
use crate::{Error, SessionStatus, KIND_MPP_SESSION};

struct Ctx {
    s: Setup,
    agent: Address,
    payee: Address,
    key: SigningKey,
    id: u64,
}

fn open(deposit: i128) -> Ctx {
    let s = setup();
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let payee = Address::generate(&s.env);
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&payee]));
    let key = SigningKey::from_bytes(&[55u8; 32]);
    let session = s.client().mpp_open_session(
        &agent,
        &s.token,
        &payee,
        &deposit,
        &(1_800_000_000 + 3600),
        &BytesN::from_array(&s.env, &key.verifying_key().to_bytes()),
        &BytesN::from_array(&s.env, &[1u8; 32]),
    );
    Ctx {
        id: session.id,
        s,
        agent,
        payee,
        key,
    }
}

impl Ctx {
    fn voucher(&self, cumulative: i128) -> BytesN<64> {
        let digest = self.s.client().voucher_digest(&self.id, &cumulative);
        BytesN::from_array(&self.s.env, &self.key.sign(&digest.to_array()).to_bytes())
    }
}

#[test]
fn session_open_claim_close() {
    let c = open(100);
    // the deposit is reserved against the agent's daily budget up front
    let rep = c.s.client().agent_report(&c.agent).unwrap();
    assert_eq!(rep.allowances.get(0).unwrap().spent_today, 100);

    assert_eq!(c.s.client().mpp_claim(&c.id, &30, &c.voucher(30)), 30);
    assert_eq!(c.s.client().mpp_claim(&c.id, &45, &c.voucher(45)), 15);
    assert_eq!(c.s.balance(&c.payee), 45);
    let r = c.s.client().get_receipt(&2).unwrap();
    assert_eq!(r.kind, KIND_MPP_SESSION);
    assert_eq!(r.session_id, c.id);
    assert_eq!(r.amount, 15);

    // close releases the 55 unused back to the agent's allowance
    assert_eq!(c.s.client().mpp_close_session(&c.payee, &c.id), 55);
    let rep = c.s.client().agent_report(&c.agent).unwrap();
    assert_eq!(rep.allowances.get(0).unwrap().spent_today, 45);
    assert_eq!(
        c.s.client().get_session(&c.id).unwrap().status,
        SessionStatus::Closed
    );
    assert_eq!(
        c.s.client().try_mpp_claim(&c.id, &60, &c.voucher(60)),
        Err(Ok(Error::SessionClosed))
    );
}

#[test]
fn voucher_rules() {
    let c = open(100);
    assert_eq!(
        c.s.client().try_mpp_claim(&c.id, &101, &c.voucher(101)),
        Err(Ok(Error::VoucherExceedsDeposit))
    );
    c.s.client().mpp_claim(&c.id, &50, &c.voucher(50));
    assert_eq!(
        c.s.client().try_mpp_claim(&c.id, &50, &c.voucher(50)),
        Err(Ok(Error::VoucherNotIncreasing))
    );
    // a voucher signed for 60 cannot be redeemed as 90
    assert!(c
        .s
        .client()
        .try_mpp_claim(&c.id, &90, &c.voucher(60))
        .is_err());
    advance(&c.s.env, 3601);
    assert_eq!(
        c.s.client().try_mpp_claim(&c.id, &60, &c.voucher(60)),
        Err(Ok(Error::SessionExpired))
    );
    // after expiry anyone may close
    let anyone = Address::generate(&c.s.env);
    assert_eq!(c.s.client().mpp_close_session(&anyone, &c.id), 50);
}

#[test]
fn session_deposit_is_bound_by_policy() {
    let s = setup();
    s.env.mock_all_auths();
    let agent = Address::generate(&s.env);
    let payee = Address::generate(&s.env);
    let stranger = Address::generate(&s.env);
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&payee]));
    let key = BytesN::from_array(&s.env, &[9u8; 32]);
    let exp = 1_800_000_000 + 100;
    // over per-tx cap
    assert_eq!(
        s.client().try_mpp_open_session(
            &agent,
            &s.token,
            &payee,
            &101,
            &exp,
            &key,
            &zero32(&s.env)
        ),
        Err(Ok(Error::AgentPerTxLimitExceeded))
    );
    // payee not whitelisted
    assert_eq!(
        s.client().try_mpp_open_session(
            &agent,
            &s.token,
            &stranger,
            &10,
            &exp,
            &key,
            &zero32(&s.env)
        ),
        Err(Ok(Error::RecipientNotAllowed))
    );
    // only parties may close before expiry
    let sess =
        s.client()
            .mpp_open_session(&agent, &s.token, &payee, &10, &exp, &key, &zero32(&s.env));
    assert_eq!(
        s.client().try_mpp_close_session(&stranger, &sess.id),
        Err(Ok(Error::NotSessionParty))
    );
}

#[test]
fn freeze_blocks_session_claims() {
    let c = open(100);
    c.s.client().freeze(&String::from_str(&c.s.env, "stop"));
    assert_eq!(
        c.s.client().try_mpp_claim(&c.id, &10, &c.voucher(10)),
        Err(Ok(Error::Frozen))
    );
}
