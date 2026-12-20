//! Account-level spending limits and velocity controls.
//!
//! These apply to *every* outgoing payment, whoever initiates it, on top of
//! any per-agent policy. Evaluation is split from commit so `can_pay` can
//! dry-run the exact same logic without writing state.

use soroban_sdk::{Address, Env};

use crate::errors::Error;
use crate::storage;
use crate::types::{AssetLimit, Velocity, WindowUsage};

/// The state changes a spend would make to account-level counters.
pub struct AccountPlan {
    token: Address,
    asset_usage: Option<WindowUsage>,
    velocity_usage: Option<WindowUsage>,
}

fn rolled(usage: WindowUsage, now: u64, window: u64) -> WindowUsage {
    if usage.window_start == 0 || now >= usage.window_start.saturating_add(window) {
        WindowUsage {
            window_start: now,
            amount: 0,
            count: 0,
        }
    } else {
        usage
    }
}

/// Evaluates a spend of `amount` of `token`. With `enforce = false` the
/// counters are still updated (so escalated spends are accounted for) but no
/// limit can block the spend.
pub fn evaluate(
    env: &Env,
    token: &Address,
    amount: i128,
    enforce: bool,
) -> Result<AccountPlan, Error> {
    let now = env.ledger().timestamp();

    let asset_usage = match storage::get_account_limit(env, token) {
        Some(limit) => {
            let mut u = rolled(
                storage::get_account_usage(env, token),
                now,
                limit.window_secs,
            );
            if enforce {
                if amount > limit.per_tx {
                    return Err(Error::AccountPerTxLimitExceeded);
                }
                if u.amount + amount > limit.per_window {
                    return Err(Error::AccountWindowLimitExceeded);
                }
            }
            u.amount += amount;
            u.count += 1;
            Some(u)
        }
        None => None,
    };

    let velocity_usage = match storage::get_velocity(env) {
        Some(v) => {
            let mut u = rolled(storage::get_velocity_usage(env), now, v.window_secs);
            if enforce && u.count + 1 > v.max_txs {
                return Err(Error::AccountVelocityExceeded);
            }
            u.count += 1;
            Some(u)
        }
        None => None,
    };

    Ok(AccountPlan {
        token: token.clone(),
        asset_usage,
        velocity_usage,
    })
}

pub fn commit(env: &Env, plan: &AccountPlan) {
    if let Some(u) = &plan.asset_usage {
        storage::set_account_usage(env, &plan.token, u);
    }
    if let Some(u) = &plan.velocity_usage {
        storage::set_velocity_usage(env, u);
    }
}

/// Returns `amount` to the current window of `token` (MPP session release).
pub fn release(env: &Env, token: &Address, amount: i128) {
    if let Some(limit) = storage::get_account_limit(env, token) {
        let now = env.ledger().timestamp();
        let mut u = storage::get_account_usage(env, token);
        if u.window_start != 0 && now < u.window_start.saturating_add(limit.window_secs) {
            u.amount = (u.amount - amount).max(0);
            storage::set_account_usage(env, token, &u);
        }
    }
}

pub fn validate_limit(l: &AssetLimit) -> Result<(), Error> {
    if l.per_tx <= 0 || l.per_window < l.per_tx || l.window_secs == 0 {
        return Err(Error::InvalidLimit);
    }
    Ok(())
}

pub fn validate_velocity(v: &Velocity) -> Result<(), Error> {
    if v.max_txs == 0 || v.window_secs == 0 {
        return Err(Error::InvalidLimit);
    }
    Ok(())
}
