//! Cross-implementation check: ML-DSA-44/65/87 + Ed25519 signatures produced
//! by the Grypt JS SDK (`@noble/post-quantum`) are accepted by the contract
//! running on the real Soroban host functions.

extern crate std;

use soroban_sdk::{
    testutils::Address as _, Address, Bytes, BytesN, Env, IntoVal, String, Vec,
};

use super::auth::self_ctx;
use super::helpers::Setup;
use super::js_fixture::*;
use crate::{
    ApproverInput, ApproverKeys, ApproverSig, Error, GryptAccount, GryptAuth, MlDsaLevel, PqKey,
    SigMode, SignaturePolicy,
};

fn unhex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

const LEVELS: [(MlDsaLevel, &str, &str, &str, &str); 3] = [
    (MlDsaLevel::MlDsa44, PK_44, SIG_44, ED_PK_44, ED_SIG_44),
    (MlDsaLevel::MlDsa65, PK_65, SIG_65, ED_PK_65, ED_SIG_65),
    (MlDsaLevel::MlDsa87, PK_87, SIG_87, ED_PK_87, ED_SIG_87),
];

#[test]
fn js_sdk_signatures_verify_on_soroban_host() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let mut approvers = Vec::new(&env);
    for (level, pk, _, ed, _) in LEVELS {
        approvers.push_back(ApproverInput {
            label: String::from_str(&env, "js"),
            weight: 1,
            keys: ApproverKeys::Hybrid(
                PqKey { level, public_key: Bytes::from_slice(&env, &unhex(pk)) },
                BytesN::from_array(&env, &unhex(ed).try_into().unwrap()),
            ),
        });
    }
    let policy = SignaturePolicy {
        admin_mode: SigMode::Hybrid,
        admin_threshold: 3,
        delegate_threshold: 3,
        spend_mode: SigMode::PqOnly,
        spend_threshold: 1,
    };
    let account = env.register(GryptAccount, (approvers, policy, Option::<crate::RecoveryConfig>::None));
    let s = Setup { env: env.clone(), account: account.clone(), token: Address::generate(&env), signers: std::vec![], guardians: std::vec![] };

    let mut sigs = Vec::new(&env);
    for (i, (_, _, sig, _, ed_sig)) in LEVELS.iter().enumerate() {
        sigs.push_back(ApproverSig {
            id: i as u32 + 1,
            pq: Some(Bytes::from_slice(&env, &unhex(sig))),
            ed25519: Some(BytesN::from_array(&env, &unhex(ed_sig).try_into().unwrap())),
        });
    }
    let payload = BytesN::from_array(&env, &unhex(PAYLOAD).try_into().unwrap());
    // 3-of-3 hybrid admin approval made entirely of JS-produced signatures
    let r = env.try_invoke_contract_check_auth::<Error>(
        &account,
        &payload,
        GryptAuth::Approvers(sigs).into_val(&env),
        &self_ctx(&s, "set_policy"),
    );
    assert!(r.is_ok(), "{r:?}");
}
