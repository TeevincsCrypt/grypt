//! Agent pull payments via CAP-71 delegated auth: the shape of an x402 /
//! MPP-charge settlement, where a facilitator submits `token.transfer(from =
//! grypt, …)` carrying an auth entry the agent signed.

extern crate std;

use soroban_sdk::{
    testutils::Address as _,
    token::TokenClient,
    xdr::{
        InvokeContractArgs, ScAddress, ScSymbol, ScVal, SorobanAddressCredentials,
        SorobanAddressCredentialsWithDelegates, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials,
        SorobanDelegateSignature, VecM,
    },
    Address, BytesN, Env, IntoVal, TryFromVal, Val,
};

use super::helpers::*;
use super::MockAgentAccount;
use crate::{AgentAuthMeta, GryptAuth, KIND_TRANSFER, KIND_X402};

/// Installs an auth entry where `account` authorizes
/// `token.transfer(account, to, amount)` with `delegate` as CAP-71 signer.
fn delegated_transfer_auth(
    env: &Env,
    account: &Address,
    token: &Address,
    to: &Address,
    amount: i128,
    delegate: &Address,
    kind: u32,
) {
    let meta = GryptAuth::Agent(AgentAuthMeta {
        kind,
        reference: BytesN::from_array(env, &[0x42; 32]),
    });
    let sig: Val = meta.into_val(env);
    let args: std::vec::Vec<ScVal> = std::vec![
        ScVal::try_from_val(env, &IntoVal::<Env, Val>::into_val(account, env)).unwrap(),
        ScVal::try_from_val(env, &IntoVal::<Env, Val>::into_val(to, env)).unwrap(),
        ScVal::try_from_val(env, &IntoVal::<Env, Val>::into_val(&amount, env)).unwrap(),
    ];
    env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: SorobanAddressCredentials {
                    address: ScAddress::try_from(account.clone()).unwrap(),
                    nonce: 77 + amount as i64,
                    signature_expiration_ledger: env.ledger().sequence() + 100,
                    signature: ScVal::try_from_val(env, &sig).unwrap(),
                },
                delegates: std::vec![SorobanDelegateSignature {
                    address: ScAddress::try_from(delegate.clone()).unwrap(),
                    signature: ScVal::Void,
                    nested_delegates: VecM::default(),
                }]
                .try_into()
                .unwrap(),
            },
        ),
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: ScAddress::try_from(token.clone()).unwrap(),
                function_name: ScSymbol("transfer".try_into().unwrap()),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        },
    }]);
}

fn granted() -> (Setup, Address, Address) {
    let s = setup();
    let agent = s.env.register(MockAgentAccount, ());
    let merchant = Address::generate(&s.env);
    s.env.mock_all_auths();
    s.client()
        .grant_agent(&agent, &basic_policy(&s.env, &s.token, &[&merchant]));
    (s, agent, merchant)
}

#[test]
fn x402_pull_payment_settles_under_policy() {
    let (s, agent, merchant) = granted();
    delegated_transfer_auth(
        &s.env, &s.account, &s.token, &merchant, 75, &agent, KIND_X402,
    );
    TokenClient::new(&s.env, &s.token).transfer(&s.account, &merchant, &75);

    assert_eq!(s.balance(&merchant), 75);
    let r = s.client().get_receipt(&1).unwrap();
    assert_eq!(r.agent, Some(agent.clone()));
    assert_eq!(r.kind, KIND_X402);
    assert_eq!(r.reference, BytesN::from_array(&s.env, &[0x42; 32]));
    let rep = s.client().agent_report(&agent).unwrap();
    assert_eq!(rep.allowances.get(0).unwrap().spent_today, 75);
}

#[test]
fn pull_payment_over_limit_is_refused() {
    let (s, agent, merchant) = granted();
    delegated_transfer_auth(
        &s.env, &s.account, &s.token, &merchant, 150, &agent, KIND_X402,
    );
    assert!(TokenClient::new(&s.env, &s.token)
        .try_transfer(&s.account, &merchant, &150)
        .is_err());
    assert_eq!(s.balance(&merchant), 0);
}

#[test]
fn pull_payment_to_unlisted_recipient_is_refused() {
    let (s, agent, _) = granted();
    let thief = Address::generate(&s.env);
    delegated_transfer_auth(&s.env, &s.account, &s.token, &thief, 10, &agent, KIND_X402);
    assert!(TokenClient::new(&s.env, &s.token)
        .try_transfer(&s.account, &thief, &10)
        .is_err());
}

#[test]
fn unregistered_delegate_is_refused() {
    let (s, _, merchant) = granted();
    let stranger = s.env.register(MockAgentAccount, ());
    delegated_transfer_auth(
        &s.env, &s.account, &s.token, &merchant, 10, &stranger, KIND_X402,
    );
    assert!(TokenClient::new(&s.env, &s.token)
        .try_transfer(&s.account, &merchant, &10)
        .is_err());
}

#[test]
fn pull_payments_require_pull_kind() {
    // KIND_TRANSFER is a push kind; pull auth must declare x402 / MPP charge
    let (s, agent, merchant) = granted();
    delegated_transfer_auth(
        &s.env,
        &s.account,
        &s.token,
        &merchant,
        10,
        &agent,
        KIND_TRANSFER,
    );
    assert!(TokenClient::new(&s.env, &s.token)
        .try_transfer(&s.account, &merchant, &10)
        .is_err());
}

#[test]
fn revoked_agent_cannot_pull() {
    let (s, agent, merchant) = granted();
    s.client().revoke_agent(&agent);
    delegated_transfer_auth(
        &s.env, &s.account, &s.token, &merchant, 10, &agent, KIND_X402,
    );
    assert!(TokenClient::new(&s.env, &s.token)
        .try_transfer(&s.account, &merchant, &10)
        .is_err());
}
