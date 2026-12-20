//! Contract error codes.
//!
//! Every policy decision that blocks an action maps to a distinct, stable code
//! so that clients (the CLI, the example agent, x402/MPP facilitators) can
//! explain *why* an action was refused without parsing diagnostic logs.

use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    // ---- approvals / signatures -------------------------------------------
    /// The provided approvals do not meet the threshold required by the
    /// operation class (or the required signature mode).
    InsufficientApprovals = 1,
    /// A signature references an approver id that does not exist.
    UnknownApprover = 2,
    /// Approver ids in a signature set must be strictly increasing.
    DuplicateApprover = 3,
    /// A key has the wrong length for its declared scheme, or a signature was
    /// supplied for a key the approver does not have.
    InvalidKey = 4,
    /// A signature has the wrong length for its scheme.
    InvalidSignatureLength = 5,
    /// The signature policy (modes / thresholds) is invalid or cannot be met
    /// by the configured approvers.
    InvalidPolicy = 6,
    /// The same key is already registered to another approver.
    DuplicateKey = 7,
    /// The approver does not exist.
    ApproverNotFound = 8,

    // ---- account state -----------------------------------------------------
    /// The account is frozen: no value can leave it.
    Frozen = 10,
    /// The account is not frozen.
    NotFrozen = 11,

    // ---- delegation --------------------------------------------------------
    AgentNotFound = 20,
    AgentAlreadyExists = 21,
    AgentNotActive = 22,
    AgentExpired = 23,
    AgentNotYetValid = 24,
    PaymentTypeNotAllowed = 25,
    RecipientNotAllowed = 26,
    AssetNotAllowed = 27,
    InvalidAmount = 28,
    AgentPerTxLimitExceeded = 29,
    AgentDailyCapExceeded = 30,
    AgentTotalCapExceeded = 31,
    AgentTxCountExceeded = 32,
    InvalidAgentPolicy = 33,
    /// The payment kind is not a single known kind, or is not valid for the
    /// entry point used.
    InvalidKind = 34,

    // ---- account-level limits ----------------------------------------------
    AccountPerTxLimitExceeded = 40,
    AccountWindowLimitExceeded = 41,
    AccountVelocityExceeded = 42,
    InvalidLimit = 43,

    // ---- __check_auth ------------------------------------------------------
    /// An authorization context is not something this signer class may
    /// authorize (e.g. an agent trying to authorize a non-transfer call).
    UnsupportedContext = 50,
    /// Agent authorization requires exactly one CAP-71 delegated signer.
    InvalidDelegates = 51,

    // ---- recovery ----------------------------------------------------------
    RecoveryNotConfigured = 60,
    RecoveryPending = 61,
    NoRecoveryPending = 62,
    RecoveryTimelockActive = 63,
    InsufficientGuardianSignatures = 64,
    InvalidRecoveryConfig = 65,

    // ---- MPP sessions ------------------------------------------------------
    SessionNotFound = 70,
    SessionClosed = 71,
    SessionExpired = 72,
    VoucherExceedsDeposit = 73,
    VoucherNotIncreasing = 74,
    NotSessionParty = 75,
    InvalidSession = 76,
}
