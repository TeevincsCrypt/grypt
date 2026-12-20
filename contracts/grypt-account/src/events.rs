//! Events: the complete, chain-reconstructible audit trail.
//!
//! Every state change emits exactly one event. Human approvals emit
//! `human_authorized` (from `__check_auth`) in the same transaction as the
//! operation they authorized; agent actions carry the agent address as a
//! topic. Indexers can therefore label every action as human- or
//! agent-initiated and replay full history from `getEvents` alone.

use soroban_sdk::{contractevent, Address, BytesN, String, Symbol, Vec};

use crate::types::{
    AgentPolicy, AgentStatus, AssetLimit, Receipt, Session, SigMode, SignaturePolicy, Velocity,
};

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountInitialized {
    pub approvers: u32,
    pub policy: SignaturePolicy,
    pub recovery_enabled: bool,
}

/// Emitted by `__check_auth` whenever human approvals authorize something.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HumanAuthorized {
    /// `safe`, `delegate`, `admin`, `spend` or `spend_escalated`.
    #[topic]
    pub class: Symbol,
    pub approvers: Vec<u32>,
    pub weight: u32,
    pub mode: SigMode,
    pub pq_verified: u32,
    pub ed25519_verified: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverAdded {
    #[topic]
    pub id: u32,
    pub label: String,
    pub weight: u32,
    pub has_pq: bool,
    pub has_ed25519: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverRemoved {
    #[topic]
    pub id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    pub policy: SignaturePolicy,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountLimitSet {
    #[topic]
    pub token: Address,
    pub limit: Option<AssetLimit>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VelocitySet {
    pub velocity: Option<Velocity>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Frozen {
    pub reason: String,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unfrozen {
    pub frozen_since: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentGranted {
    #[topic]
    pub agent: Address,
    pub version: u32,
    pub policy_hash: BytesN<32>,
    pub policy: AgentPolicy,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentUpdated {
    #[topic]
    pub agent: Address,
    pub version: u32,
    pub policy_hash: BytesN<32>,
    pub policy: AgentPolicy,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentStatusChanged {
    #[topic]
    pub agent: Address,
    pub status: AgentStatus,
}

/// A payment left the account. `initiator` is `agent` or `human`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    #[topic]
    pub initiator: Symbol,
    #[topic]
    pub kind: u32,
    pub receipt: Receipt,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionOpened {
    #[topic]
    pub agent: Address,
    pub session: Session,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionClosed {
    #[topic]
    pub session_id: u64,
    pub claimed: i128,
    pub released: i128,
    pub closed_by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryConfigured {
    pub guardians: u32,
    pub threshold: u32,
    pub delay_secs: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryInitiated {
    #[topic]
    pub nonce: u64,
    pub digest: BytesN<32>,
    pub executable_at: u64,
    pub guardians: Vec<u32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryCancelled {
    #[topic]
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryFinalized {
    #[topic]
    pub nonce: u64,
    pub approvers: u32,
    pub agents_revoked: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
}
