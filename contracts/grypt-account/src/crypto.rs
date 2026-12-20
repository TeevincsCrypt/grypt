//! Signature verification: ML-DSA (Protocol 30 / CAP-87 host functions) and
//! Ed25519, plus the approval tally used by `__check_auth`.

use soroban_sdk::{Bytes, BytesN, Env, Vec};

use crate::errors::Error;
use crate::storage;
use crate::types::{ApproverSig, MlDsaLevel, PqKey, SigMode};

/// ML-DSA context string for account authorization signatures.
pub const AUTH_CONTEXT: &[u8] = b"grypt:auth:v1";
/// ML-DSA context string for recovery guardian signatures. A distinct
/// context guarantees an approval signature can never be replayed as a
/// recovery signature and vice versa.
pub const RECOVERY_CONTEXT: &[u8] = b"grypt:recovery:v1";

pub const fn pk_len(level: MlDsaLevel) -> u32 {
    match level {
        MlDsaLevel::MlDsa44 => 1312,
        MlDsaLevel::MlDsa65 => 1952,
        MlDsaLevel::MlDsa87 => 2592,
    }
}

pub const fn sig_len(level: MlDsaLevel) -> u32 {
    match level {
        MlDsaLevel::MlDsa44 => 2420,
        MlDsaLevel::MlDsa65 => 3309,
        MlDsaLevel::MlDsa87 => 4627,
    }
}

/// Checks that an ML-DSA key has the encoded length its level requires.
pub fn validate_pq_key(key: &PqKey) -> Result<(), Error> {
    if key.public_key.len() != pk_len(key.level) {
        return Err(Error::InvalidKey);
    }
    Ok(())
}

/// SHA-256 fingerprint of a public key.
pub fn key_id(env: &Env, public_key: &Bytes) -> BytesN<32> {
    env.crypto().sha256(public_key).to_bytes()
}

/// Verifies an ML-DSA signature with the native host function for the key's
/// parameter set. Traps (failing the transaction) if the signature is
/// invalid; returns an error for malformed lengths.
pub fn verify_ml_dsa(
    env: &Env,
    key: &PqKey,
    msg: &Bytes,
    sig: &Bytes,
    context: &[u8],
) -> Result<(), Error> {
    validate_pq_key(key)?;
    if sig.len() != sig_len(key.level) {
        return Err(Error::InvalidSignatureLength);
    }
    let ctx = Bytes::from_slice(env, context);
    let pk = key.public_key.clone();
    let sig = sig.clone();
    match key.level {
        MlDsaLevel::MlDsa44 => {
            let pk: BytesN<1312> = pk.try_into().map_err(|_| Error::InvalidKey)?;
            let s: BytesN<2420> = sig.try_into().map_err(|_| Error::InvalidSignatureLength)?;
            env.crypto().ml_dsa_44_verify(&pk, msg, &s, &ctx);
        }
        MlDsaLevel::MlDsa65 => {
            let pk: BytesN<1952> = pk.try_into().map_err(|_| Error::InvalidKey)?;
            let s: BytesN<3309> = sig.try_into().map_err(|_| Error::InvalidSignatureLength)?;
            env.crypto().ml_dsa_65_verify(&pk, msg, &s, &ctx);
        }
        MlDsaLevel::MlDsa87 => {
            let pk: BytesN<2592> = pk.try_into().map_err(|_| Error::InvalidKey)?;
            let s: BytesN<4627> = sig.try_into().map_err(|_| Error::InvalidSignatureLength)?;
            env.crypto().ml_dsa_87_verify(&pk, msg, &s, &ctx);
        }
    }
    Ok(())
}

/// Weighted result of verifying a set of approver signatures.
pub struct Tally {
    /// Weight of approvers with a valid ML-DSA signature.
    pub pq: u32,
    /// Weight of approvers with valid ML-DSA *and* Ed25519 signatures.
    pub hybrid: u32,
    /// Weight of approvers with at least one valid signature.
    pub either: u32,
    pub pq_count: u32,
    pub ed_count: u32,
    pub ids: Vec<u32>,
}

impl Tally {
    pub fn weight(&self, mode: SigMode) -> u32 {
        match mode {
            SigMode::PqOnly => self.pq,
            SigMode::Hybrid => self.hybrid,
            SigMode::Either => self.either,
        }
    }
}

/// Verifies every approver signature over `payload`.
///
/// Approver ids must be strictly increasing, so no approver can be counted
/// twice. A signature for a key the approver does not hold is an error, and
/// any cryptographically invalid signature aborts the whole authorization.
pub fn tally_approvals(
    env: &Env,
    payload: &Bytes,
    sigs: &Vec<ApproverSig>,
) -> Result<Tally, Error> {
    let mut t = Tally {
        pq: 0,
        hybrid: 0,
        either: 0,
        pq_count: 0,
        ed_count: 0,
        ids: Vec::new(env),
    };
    let mut last: Option<u32> = None;
    for s in sigs.iter() {
        if let Some(prev) = last {
            if s.id <= prev {
                return Err(Error::DuplicateApprover);
            }
        }
        last = Some(s.id);
        let approver = storage::get_approver(env, s.id).ok_or(Error::UnknownApprover)?;

        let mut pq_ok = false;
        let mut ed_ok = false;
        if let Some(sig) = &s.pq {
            let key = approver.keys.pq().ok_or(Error::InvalidKey)?;
            verify_ml_dsa(env, key, payload, sig, AUTH_CONTEXT)?;
            pq_ok = true;
            t.pq_count += 1;
        }
        if let Some(sig) = &s.ed25519 {
            let pk = approver.keys.ed25519().ok_or(Error::InvalidKey)?;
            env.crypto().ed25519_verify(pk, payload, sig);
            ed_ok = true;
            t.ed_count += 1;
        }
        if !pq_ok && !ed_ok {
            continue;
        }
        let w = approver.weight;
        t.either += w;
        if pq_ok {
            t.pq += w;
        }
        if pq_ok && ed_ok {
            t.hybrid += w;
        }
        t.ids.push_back(s.id);
    }
    Ok(t)
}
