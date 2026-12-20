//! Test suite.
//!
//! * `auth`     – ML-DSA / Ed25519 / hybrid verification, thresholds, op
//!                classes, freeze; driven by real signed auth entries.
//! * `agents`   – delegation enforcement for every policy rule.
//! * `cap71`    – agent pull payments through CAP-71 delegated auth.
//! * `limits`   – account-level limits, velocity and escalation.
//! * `recovery` – guardian recovery with timelock and cancellation.
//! * `sessions` – MPP session lifecycle.
//! * `js_interop` – signatures from the JS SDK verify on the Soroban host.

mod helpers;
mod js_fixture;

mod agents;
mod auth;
mod cap71;
mod js_interop;
mod limits;
mod recovery;
mod sessions;

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Env, Vec,
};

/// A stand-in agent *account contract* used as a CAP-71 delegated signer. It
/// approves whatever it is asked to (the real agent would check its own key).
#[contract]
pub struct MockAgentAccount;

#[contractimpl]
impl CustomAccountInterface for MockAgentAccount {
    type Signature = ();
    type Error = crate::Error;
    fn __check_auth(
        _env: Env,
        _payload: Hash<32>,
        _sig: (),
        _ctx: Vec<Context>,
    ) -> Result<(), crate::Error> {
        Ok(())
    }
}
