//! Test fixtures: real ML-DSA / Ed25519 key material, account setup, and a
//! helper that builds *real* signed Soroban auth entries (no auth mocking) so
//! `__check_auth` is exercised exactly as on-chain.

extern crate std;

use ed25519_dalek::{Signer as _, SigningKey as EdSigningKey};
use ml_dsa::{Keypair as _, MlDsa44, MlDsa65, MlDsa87, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        self, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits,
        ScAddress, ScSymbol, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec,
};

use crate::{
    crypto::{AUTH_CONTEXT, RECOVERY_CONTEXT},
    AgentPolicy, ApproverInput, ApproverKeys, ApproverSig, AssetRule, GryptAccount,
    GryptAccountClient, GryptAuth, Guardian, MlDsaLevel, PqKey, RecoveryConfig, SigMode,
    SignaturePolicy, KIND_ALL,
};

// ---------------------------------------------------------------------------
// keys
// ---------------------------------------------------------------------------

/// An ML-DSA key pair at any level.
pub enum PqSecret {
    L44(SigningKey<MlDsa44>),
    L65(SigningKey<MlDsa65>),
    L87(SigningKey<MlDsa87>),
}

pub struct PqKeyPair {
    pub level: MlDsaLevel,
    pub public: std::vec::Vec<u8>,
    secret: PqSecret,
}

impl PqKeyPair {
    pub fn new(level: MlDsaLevel, seed: u8) -> Self {
        let s: ml_dsa::B32 = [seed; 32].into();
        match level {
            MlDsaLevel::MlDsa44 => {
                let sk = SigningKey::<MlDsa44>::from_seed(&s);
                Self {
                    level,
                    public: sk.verifying_key().encode().to_vec(),
                    secret: PqSecret::L44(sk),
                }
            }
            MlDsaLevel::MlDsa65 => {
                let sk = SigningKey::<MlDsa65>::from_seed(&s);
                Self {
                    level,
                    public: sk.verifying_key().encode().to_vec(),
                    secret: PqSecret::L65(sk),
                }
            }
            MlDsaLevel::MlDsa87 => {
                let sk = SigningKey::<MlDsa87>::from_seed(&s);
                Self {
                    level,
                    public: sk.verifying_key().encode().to_vec(),
                    secret: PqSecret::L87(sk),
                }
            }
        }
    }

    pub fn sign(&self, msg: &[u8], ctx: &[u8]) -> std::vec::Vec<u8> {
        match &self.secret {
            PqSecret::L44(sk) => sk
                .expanded_key()
                .sign_deterministic(msg, ctx)
                .unwrap()
                .encode()
                .to_vec(),
            PqSecret::L65(sk) => sk
                .expanded_key()
                .sign_deterministic(msg, ctx)
                .unwrap()
                .encode()
                .to_vec(),
            PqSecret::L87(sk) => sk
                .expanded_key()
                .sign_deterministic(msg, ctx)
                .unwrap()
                .encode()
                .to_vec(),
        }
    }

    pub fn pq_key(&self, env: &Env) -> PqKey {
        PqKey {
            level: self.level,
            public_key: Bytes::from_slice(env, &self.public),
        }
    }
}

/// A human approver's key material.
pub struct Signer {
    pub id: u32,
    pub pq: Option<PqKeyPair>,
    pub ed: Option<EdSigningKey>,
}

impl Signer {
    pub fn new(id: u32, pq: Option<MlDsaLevel>, ed: bool) -> Self {
        let seed = id as u8 * 7 + 1;
        Self {
            id,
            pq: pq.map(|l| PqKeyPair::new(l, seed)),
            ed: if ed {
                Some(EdSigningKey::from_bytes(&[seed + 100; 32]))
            } else {
                None
            },
        }
    }

    pub fn input(&self, env: &Env, weight: u32) -> ApproverInput {
        let pq = self.pq.as_ref().map(|k| k.pq_key(env));
        let ed = self
            .ed
            .as_ref()
            .map(|k| BytesN::from_array(env, &k.verifying_key().to_bytes()));
        let keys = match (pq, ed) {
            (Some(p), Some(e)) => ApproverKeys::Hybrid(p, e),
            (Some(p), None) => ApproverKeys::Pq(p),
            (None, Some(e)) => ApproverKeys::Ed25519(e),
            (None, None) => panic!("approver without keys"),
        };
        ApproverInput {
            label: String::from_str(env, "approver"),
            weight,
            keys,
        }
    }

    /// Signs with the requested schemes.
    pub fn sign(&self, env: &Env, payload: &[u8; 32], use_pq: bool, use_ed: bool) -> ApproverSig {
        ApproverSig {
            id: self.id,
            pq: if use_pq {
                self.pq
                    .as_ref()
                    .map(|k| Bytes::from_slice(env, &k.sign(payload, AUTH_CONTEXT)))
            } else {
                None
            },
            ed25519: if use_ed {
                self.ed
                    .as_ref()
                    .map(|k| BytesN::from_array(env, &k.sign(payload).to_bytes()))
            } else {
                None
            },
        }
    }
}

pub fn sign_all(
    env: &Env,
    signers: &[&Signer],
    payload: &[u8; 32],
    pq: bool,
    ed: bool,
) -> GryptAuth {
    let mut v = Vec::new(env);
    for s in signers {
        v.push_back(s.sign(env, payload, pq, ed));
    }
    GryptAuth::Approvers(v)
}

pub fn guardian_sign(env: &Env, g: &PqKeyPair, digest: &BytesN<32>) -> Bytes {
    Bytes::from_slice(env, &g.sign(&digest.to_array(), RECOVERY_CONTEXT))
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

pub struct Setup {
    pub env: Env,
    pub account: Address,
    pub token: Address,
    pub signers: std::vec::Vec<Signer>,
    pub guardians: std::vec::Vec<PqKeyPair>,
}

impl Setup {
    pub fn client(&self) -> GryptAccountClient<'_> {
        GryptAccountClient::new(&self.env, &self.account)
    }
    pub fn token_client(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token)
    }
    pub fn balance(&self, who: &Address) -> i128 {
        self.token_client().balance(who)
    }
    /// Authorizes one self-call with real signatures from `signers`.
    pub fn approve(&self, fn_name: &str, args: Vec<Val>, signers: &[&Signer], pq: bool, ed: bool) {
        authorize(
            &self.env,
            &self.account,
            &self.account,
            fn_name,
            args,
            |p| sign_all(&self.env, signers, p, pq, ed),
        );
    }
    pub fn s(&self, i: usize) -> &Signer {
        &self.signers[i]
    }
}

/// Default policy: 2-of-3 PQ admin, 2 for delegation, 1 for spends.
pub fn default_policy() -> SignaturePolicy {
    SignaturePolicy {
        admin_mode: SigMode::PqOnly,
        admin_threshold: 2,
        delegate_threshold: 2,
        spend_mode: SigMode::Either,
        spend_threshold: 1,
    }
}

/// Three approvers: #1 ML-DSA-44 + Ed25519, #2 ML-DSA-65 + Ed25519,
/// #3 ML-DSA-87 only. Two ML-DSA-44 guardians (threshold 2, 1h delay).
pub fn setup_with(policy: SignaturePolicy) -> Setup {
    let env = Env::default();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_800_000_000;
        l.sequence_number = 1000;
    });
    env.cost_estimate().budget().reset_unlimited();

    let signers = std::vec![
        Signer::new(1, Some(MlDsaLevel::MlDsa44), true),
        Signer::new(2, Some(MlDsaLevel::MlDsa65), true),
        Signer::new(3, Some(MlDsaLevel::MlDsa87), false),
    ];
    let guardians = std::vec![
        PqKeyPair::new(MlDsaLevel::MlDsa44, 201),
        PqKeyPair::new(MlDsaLevel::MlDsa44, 202)
    ];

    let mut inputs = Vec::new(&env);
    for s in &signers {
        inputs.push_back(s.input(&env, 1));
    }
    let mut gs = Vec::new(&env);
    for g in &guardians {
        gs.push_back(Guardian {
            label: String::from_str(&env, "guardian"),
            pq: g.pq_key(&env),
        });
    }
    let recovery = RecoveryConfig {
        guardians: gs,
        threshold: 2,
        delay_secs: 3600,
    };

    let account = env.register(GryptAccount, (inputs, policy, Some(recovery)));

    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token = sac.address();
    StellarAssetClient::new(&env, &token)
        .mock_all_auths()
        .mint(&account, &1_000_000_000);
    Setup {
        env,
        account,
        token,
        signers,
        guardians,
    }
}

pub fn setup() -> Setup {
    setup_with(default_policy())
}

pub fn basic_policy(env: &Env, token: &Address, recipients: &[&Address]) -> AgentPolicy {
    let mut r = Vec::new(env);
    for a in recipients {
        r.push_back((*a).clone());
    }
    AgentPolicy {
        label: String::from_str(env, "research-agent"),
        assets: vec![
            env,
            AssetRule {
                token: token.clone(),
                max_per_tx: 100,
                daily_cap: 250,
                total_cap: 1000,
            },
        ],
        recipients: r,
        any_recipient: false,
        payment_types: KIND_ALL,
        valid_from: 0,
        valid_until: 0,
        max_txs_per_day: 0,
    }
}

// ---------------------------------------------------------------------------
// real auth entries
// ---------------------------------------------------------------------------

use core::sync::atomic::{AtomicI64, Ordering};
static NONCE: AtomicI64 = AtomicI64::new(1);

/// Builds a signed auth entry for `account` authorizing
/// `contract.fn_name(args)` and installs it with `set_auths`. `sign` receives
/// the exact 32-byte payload the host will pass to `__check_auth`.
pub fn authorize<F: FnOnce(&[u8; 32]) -> GryptAuth>(
    env: &Env,
    account: &Address,
    contract: &Address,
    fn_name: &str,
    args: Vec<Val>,
    sign: F,
) {
    let nonce = NONCE.fetch_add(1, Ordering::Relaxed);
    let mut sc_args = std::vec::Vec::new();
    for a in args.iter() {
        sc_args.push(ScVal::try_from_val(env, &a).unwrap());
    }
    let invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: ScAddress::try_from(contract.clone()).unwrap(),
            function_name: ScSymbol(fn_name.try_into().unwrap()),
            args: sc_args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    };
    let expiration = env.ledger().sequence() + 100;
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: xdr::Hash(env.ledger().network_id().to_array()),
        nonce,
        signature_expiration_ledger: expiration,
        invocation: invocation.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    let payload: [u8; 32] = env
        .crypto()
        .sha256(&Bytes::from_slice(env, &bytes))
        .to_array();
    let auth = sign(&payload);
    let sig_val: Val = auth.into_val(env);
    let entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: ScAddress::try_from(account.clone()).unwrap(),
            nonce,
            signature_expiration_ledger: expiration,
            signature: ScVal::try_from_val(env, &sig_val).unwrap(),
        }),
        root_invocation: invocation,
    };
    env.set_auths(&[entry]);
}

pub fn zero32(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0u8; 32])
}

pub fn advance(env: &Env, secs: u64) {
    env.ledger().with_mut(|l| {
        l.timestamp += secs;
        l.sequence_number += (secs / 5) as u32 + 1;
    });
}
