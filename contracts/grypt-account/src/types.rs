//! Public data types of the Grypt account.
//!
//! All types here are `#[contracttype]`s: they appear in the contract spec, in
//! storage, in events and in function signatures, so clients can decode them
//! directly from chain data.

use soroban_sdk::{contracttype, Address, Bytes, BytesN, String, Vec};

// ---------------------------------------------------------------------------
// Payment kinds (bit flags so an agent policy can allow any combination)
// ---------------------------------------------------------------------------

/// A standard Stellar asset transfer pushed by the agent through `pay`.
pub const KIND_TRANSFER: u32 = 1;
/// An x402 ("HTTP 402 Payment Required") payment. Settled either through
/// `pay` (push) or through a signed Soroban auth entry submitted by an x402
/// facilitator (pull, via CAP-71 delegated auth in `__check_auth`).
pub const KIND_X402: u32 = 2;
/// An MPP (Machine Payments Protocol) one-shot *charge*.
pub const KIND_MPP_CHARGE: u32 = 4;
/// An MPP *session*: a pre-authorised budget that a payee draws down with
/// cumulative vouchers signed by an agent session key.
pub const KIND_MPP_SESSION: u32 = 8;
/// Every known kind.
pub const KIND_ALL: u32 = KIND_TRANSFER | KIND_X402 | KIND_MPP_CHARGE | KIND_MPP_SESSION;

/// Length of a day in seconds; agent daily caps use a 24h window.
pub const DAY_SECS: u64 = 86_400;

// ---------------------------------------------------------------------------
// Keys, approvers and signature policy
// ---------------------------------------------------------------------------

/// ML-DSA (FIPS 204) parameter set. The discriminant is the NIST level name.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MlDsaLevel {
    /// Security category 2: 1312-byte key, 2420-byte signature.
    MlDsa44 = 44,
    /// Security category 3: 1952-byte key, 3309-byte signature.
    MlDsa65 = 65,
    /// Security category 5: 2592-byte key, 4627-byte signature.
    MlDsa87 = 87,
}

/// A post-quantum public key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqKey {
    pub level: MlDsaLevel,
    /// FIPS 204 encoded verifying key.
    pub public_key: Bytes,
}

/// Which signatures make an approver's approval count.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum SigMode {
    /// A valid ML-DSA signature is required.
    PqOnly = 0,
    /// Both a valid ML-DSA *and* a valid Ed25519 signature are required. The
    /// approval stays secure as long as either scheme is unbroken.
    Hybrid = 1,
    /// Either scheme suffices. Only allowed for spends, never for operations
    /// that grant or change authority.
    Either = 2,
}

/// The key material of an approver.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ApproverKeys {
    /// Post-quantum only.
    Pq(PqKey),
    /// Classical only: counts for `Either`-mode spends and safe operations,
    /// never for authority-granting operations.
    Ed25519(BytesN<32>),
    /// Both keys: required for `Hybrid` mode.
    Hybrid(PqKey, BytesN<32>),
}

impl ApproverKeys {
    pub fn pq(&self) -> Option<&PqKey> {
        match self {
            ApproverKeys::Pq(k) | ApproverKeys::Hybrid(k, _) => Some(k),
            ApproverKeys::Ed25519(_) => None,
        }
    }
    pub fn ed25519(&self) -> Option<&BytesN<32>> {
        match self {
            ApproverKeys::Ed25519(k) | ApproverKeys::Hybrid(_, k) => Some(k),
            ApproverKeys::Pq(_) => None,
        }
    }
}

/// Input used to register an approver.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverInput {
    pub label: String,
    pub weight: u32,
    pub keys: ApproverKeys,
}

/// A registered approver (a human key holder).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Approver {
    pub id: u32,
    pub label: String,
    pub weight: u32,
    pub keys: ApproverKeys,
    pub added_at: u64,
}

/// Compact public view of an approver (the large ML-DSA key replaced by its
/// SHA-256 fingerprint).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverView {
    pub id: u32,
    pub label: String,
    pub weight: u32,
    /// 44 / 65 / 87, or 0 when the approver has no ML-DSA key.
    pub pq_level: u32,
    pub pq_key_id: Option<BytesN<32>>,
    pub ed25519: Option<BytesN<32>>,
    pub added_at: u64,
}

/// The account's configurable signature policy.
///
/// Operations are grouped into classes, each with its own requirement:
///
/// | class    | examples                                      | requirement                         |
/// |----------|-----------------------------------------------|-------------------------------------|
/// | Safe     | freeze, revoke/pause agent, cancel recovery   | any single valid approver           |
/// | Delegate | grant/update/resume agent                     | `delegate_threshold` @ `admin_mode` |
/// | Admin    | approvers, policy, limits, unfreeze, upgrade  | `admin_threshold` @ `admin_mode`    |
/// | Spend    | `token.transfer` from the account             | `spend_threshold` @ `spend_mode`    |
///
/// Spends that reach `admin_threshold` @ `admin_mode` bypass the account-level
/// limits ("large transfer" escalation). `admin_mode` may never be `Either`,
/// so authority can only be granted with post-quantum signatures.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SignaturePolicy {
    pub admin_mode: SigMode,
    pub admin_threshold: u32,
    pub delegate_threshold: u32,
    pub spend_mode: SigMode,
    pub spend_threshold: u32,
}

/// One approver's signatures over an authorization payload.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverSig {
    pub id: u32,
    /// ML-DSA signature (context `grypt:auth:v1`).
    pub pq: Option<Bytes>,
    /// Ed25519 signature.
    pub ed25519: Option<BytesN<64>>,
}

/// Metadata an agent attaches when authorizing a pull payment (x402 / MPP
/// charge) through CAP-71 delegated auth.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentAuthMeta {
    /// `KIND_X402` or `KIND_MPP_CHARGE`.
    pub kind: u32,
    /// Payment reference (e.g. hash of the x402 payment requirements or the
    /// MPP challenge id).
    pub reference: BytesN<32>,
}

/// The `signature` value placed in a Soroban auth entry for this account.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum GryptAuth {
    /// Human approvers sign the payload directly.
    Approvers(Vec<ApproverSig>),
    /// A registered agent is attached as the (single) CAP-71 delegated signer.
    Agent(AgentAuthMeta),
}

// ---------------------------------------------------------------------------
// Account-level limits
// ---------------------------------------------------------------------------

/// Account-wide cap for one asset, applied to every spend (human or agent)
/// unless a spend is escalated to admin quorum.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AssetLimit {
    pub per_tx: i128,
    pub per_window: i128,
    pub window_secs: u64,
}

/// Account-wide velocity control: max outgoing payments per window.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Velocity {
    pub max_txs: u32,
    pub window_secs: u64,
}

/// Rolling usage counter for a fixed window.
#[contracttype]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct WindowUsage {
    pub window_start: u64,
    pub amount: i128,
    pub count: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FreezeState {
    pub reason: String,
    pub since: u64,
}

// ---------------------------------------------------------------------------
// Agent delegation
// ---------------------------------------------------------------------------

/// Per-asset spending rule inside an agent policy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetRule {
    /// Token (SAC or SEP-41) contract address.
    pub token: Address,
    pub max_per_tx: i128,
    /// Cap per rolling 24h window.
    pub daily_cap: i128,
    /// Lifetime cap for this delegation.
    pub total_cap: i128,
}

/// The exact rules an agent is bound by.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub label: String,
    pub assets: Vec<AssetRule>,
    /// Allowed recipients (ignored when `any_recipient` is true).
    pub recipients: Vec<Address>,
    pub any_recipient: bool,
    /// Bit set of `KIND_*` values.
    pub payment_types: u32,
    /// Unix seconds; 0 = immediately.
    pub valid_from: u64,
    /// Unix seconds; 0 = no expiry.
    pub valid_until: u64,
    /// Max payments per 24h window; 0 = unlimited.
    pub max_txs_per_day: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AgentStatus {
    Active = 0,
    Paused = 1,
    Revoked = 2,
}

/// On-chain record (and proof) of a delegation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Delegation {
    pub agent: Address,
    pub policy: AgentPolicy,
    pub status: AgentStatus,
    /// Incremented on every grant/update.
    pub version: u32,
    /// SHA-256 of the XDR-encoded policy: a compact, verifiable commitment.
    pub policy_hash: BytesN<32>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Remaining allowance of an agent for one asset.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetAllowance {
    pub token: Address,
    pub max_per_tx: i128,
    pub spent_today: i128,
    pub remaining_today: i128,
    pub spent_total: i128,
    pub remaining_total: i128,
    pub window_resets_at: u64,
}

/// Snapshot of an agent's delegation and live remaining limits.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentReport {
    pub delegation: Delegation,
    pub allowances: Vec<AssetAllowance>,
    pub txs_today: u32,
    pub txs_total: u32,
    pub usable_now: bool,
}

// ---------------------------------------------------------------------------
// Payments & receipts
// ---------------------------------------------------------------------------

/// A payment an agent asks the account to make.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentRequest {
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    /// Exactly one of `KIND_TRANSFER`, `KIND_X402`, `KIND_MPP_CHARGE`.
    pub kind: u32,
    /// Free 32-byte reference: x402 requirements hash, MPP challenge id,
    /// invoice hash… All-zero when unused.
    pub reference: BytesN<32>,
}

/// Verifiable receipt for every payment that left the account. Stored on
/// chain (`get_receipt`) and emitted in the `payment` event.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub id: u64,
    /// `Some(agent)` for agent-initiated payments, `None` for human ones.
    pub agent: Option<Address>,
    pub kind: u32,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub reference: BytesN<32>,
    /// MPP session id, 0 when not a session payment.
    pub session_id: u64,
    pub ledger: u32,
    pub timestamp: u64,
    /// Agent's remaining daily allowance for `token` after this payment
    /// (-1 for human payments).
    pub remaining_daily: i128,
    /// Agent's remaining lifetime allowance for `token` (-1 for human).
    pub remaining_total: i128,
}

/// Dry-run verdict returned by `can_pay`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyDecision {
    pub allowed: bool,
    /// `Error` code when refused, 0 when allowed.
    pub code: u32,
    pub remaining_daily: i128,
    pub remaining_total: i128,
}

// ---------------------------------------------------------------------------
// MPP sessions
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum SessionStatus {
    Open = 0,
    Closed = 1,
}

/// An MPP session: a budget reserved for one payee, drawn down with
/// cumulative vouchers signed by the agent's session key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Session {
    pub id: u64,
    pub agent: Address,
    pub token: Address,
    pub payee: Address,
    pub deposit: i128,
    pub claimed: i128,
    /// Ed25519 key that signs vouchers for this session.
    pub voucher_key: BytesN<32>,
    pub reference: BytesN<32>,
    pub opened_at: u64,
    pub expires_at: u64,
    pub status: SessionStatus,
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

/// A recovery guardian: holds only an ML-DSA key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Guardian {
    pub label: String,
    pub pq: PqKey,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryConfig {
    pub guardians: Vec<Guardian>,
    pub threshold: u32,
    /// Timelock between initiation and finalization, during which any
    /// approver can cancel.
    pub delay_secs: u64,
}

/// The new configuration a recovery installs.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryRequest {
    pub approvers: Vec<ApproverInput>,
    pub policy: SignaturePolicy,
    /// Revoke every agent when recovery completes.
    pub revoke_agents: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianSig {
    /// Index of the guardian in `RecoveryConfig::guardians`.
    pub guardian: u32,
    /// ML-DSA signature over `recovery_digest` (context `grypt:recovery:v1`).
    pub signature: Bytes,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRecovery {
    pub request: RecoveryRequest,
    pub nonce: u64,
    pub digest: BytesN<32>,
    pub initiated_at: u64,
    pub executable_at: u64,
    pub guardians: Vec<u32>,
}

/// Compact view of the recovery configuration.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryView {
    pub guardian_labels: Vec<String>,
    pub guardian_key_ids: Vec<BytesN<32>>,
    pub threshold: u32,
    pub delay_secs: u64,
    pub nonce: u64,
}
