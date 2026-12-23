# Grypt

**A quantum-resistant Stellar smart account that gives AI agents limited, rule-bound spending power.**

Grypt is a Soroban custom account. Humans control it with ML-DSA (FIPS 204) signatures, verified on-chain through the Protocol 30 host functions (CAP-87), optionally combined with Ed25519. They delegate tightly scoped budgets to AI agents. Agents pay for things on their own, through plain transfers, **x402**, or **MPP** charges and sessions. The contract enforces every limit, records every payment as an on-chain receipt, and emits an event for every action, so the full audit trail can be rebuilt from chain data alone.

> Giving an agent a private key gives it unlimited authority. Grypt gives it a **policy** instead: per-transaction and daily/lifetime caps, a recipient whitelist, allowed assets and payment types, expiry, and a daily transaction count. Any single approver can revoke it instantly. Even a prompt-injected agent cannot exceed what the chain allows.

**Live:** [grypt.vercel.app](https://grypt.vercel.app) (landing page) · [grypt.vercel.app/app](https://grypt.vercel.app/app/) (control plane: the public demo account, read-only) · [grypt.vercel.app/app/?account=mine](https://grypt.vercel.app/app/?account=mine) (**create your own account in the browser**, no terminal)

**New here?** Read the step-by-step [Getting started guide](docs/GUIDE.md) (also at [grypt.vercel.app/guide](https://grypt.vercel.app/guide/)).

![Grypt dashboard: activity board, human vs agent vs guardian actions](docs/dashboard.png)

---

## Contents

- [Live on testnet](#live-on-testnet)
- [What Grypt does](#what-grypt-does)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Create → delegate → spend](#create--delegate--spend)
- [Example agent interaction](#example-agent-interaction)
- [Control plane: CLI and dashboard](#control-plane-cli-and-dashboard)
- [Payment protocols](#payment-protocols)
- [Security model](#security-model)
- [Costs and performance](#costs-and-performance)
- [Build and deploy from source](#build-and-deploy-from-source)
- [Mainnet](#mainnet)
- [Repository layout](#repository-layout)
- [Limitations and roadmap](#limitations-and-roadmap)

---

## Live on testnet

| What | ID |
| --- | --- |
| Grypt account contract | [`CASBK7VRJRHI5ESUUREHPOBKTOAFMFMNLI2BOWG4VI3GA2U5P7PUAGPZ`](https://stellar.expert/explorer/testnet/contract/CASBK7VRJRHI5ESUUREHPOBKTOAFMFMNLI2BOWG4VI3GA2U5P7PUAGPZ) |
| Grypt WASM hash (uploaded once, reusable for any account) | `28a6803258daa6f184c87c9390071ee380814e4bbdefb0c4a937297c70df4744` |
| Asset: native XLM Stellar Asset Contract | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Demo merchant (payee) | `GCOWSZINZ42CAFK47456IPLPSAJVG733MQ7E5KOSU5YL4DX2OX2QUIGU` |
| Agent `research-bot` | `GBJP7GJ4LWA7JPD7PQYZ7GTNDDMYCQOOBINOWIEGPQ3A7OCMOLOVLJ3D` |

The account has 3 approvers (ML-DSA-44 + Ed25519, ML-DSA-65 + Ed25519, ML-DSA-87) and 2 ML-DSA-44 recovery guardians (2-of-2, 5-minute timelock for the demo). Its policy is: admin operations need 2 PQ signatures, delegation needs 2, and a human spend needs 1 signature of either scheme.

> **About the demo keys.** To make judging easy, all of this account's approver, guardian and agent keys sit in one local keystore on one machine, so a single person can run every role. That is a convenience of the demo setup, not a property of the contract. Grypt verifies each approver's signature independently over the 32-byte Soroban auth payload, so approvers can sign on separate devices, HSMs or in separate organizations, and guardians can be independent third parties. The on-chain contract needs no change for a multi-device deployment.

All on-chain entries of this account (code, instance, approvers, delegations, usage counters, receipts, sessions) have been extended to stay live until about **2027-03-30**: code in steps [`b1233921…`](https://stellar.expert/explorer/testnet/tx/b1233921c51ca0af1fe32bde63ce593c140af8b49790a97db4a50b89827ad614), [`f4ea25ef…`](https://stellar.expert/explorer/testnet/tx/f4ea25ef6fc7d75fadf9313cd750729513db840c57aa5bb847e9a5f7c85bf63c), [`a12eacf4…`](https://stellar.expert/explorer/testnet/tx/a12eacf488758069e69af2081d4676d95f44ab6b603ef775141efe2ec9c19c36), [`10d50b66…`](https://stellar.expert/explorer/testnet/tx/10d50b66be5fbb525c2aef49c11355244db5ea12e57f5915d8d1647057df3f10); account data in [`afda3866…`](https://stellar.expert/explorer/testnet/tx/afda38666c41fa676ead5f590988011d0c064275a956a3e72d2c729980a03cd3).

Transactions from the live runs. Each link opens stellar.expert. [`deployments/testnet.json`](deployments/testnet.json) and [`deployments/testnet-demo.json`](deployments/testnet-demo.json) hold the complete logs.

| Step | Initiator | Tx |
| --- | --- | --- |
| Upload WASM | operator | [`17da8dce…`](https://stellar.expert/explorer/testnet/tx/17da8dce96d78a9651b09374c9fbbc0a25689ffe9aff2db5ab6feca08b403cf5) |
| Deploy account (constructor: approvers, policy, guardians) | operator | [`4cbca5d2…`](https://stellar.expert/explorer/testnet/tx/4cbca5d2ea576e4d9c70fa827da4487c556f4d5f9af843b4ba1375cb38be3356) |
| Grant agent: 2 ML-DSA signatures (44 + 87) | human | [`a9843d11…`](https://stellar.expert/explorer/testnet/tx/a9843d113800c3dcc666c36092f13895d479b03c68a6c2d6a34cf0d8bca66969) |
| Modify a live delegation (v1 → v2) | human | [`655c63ef…`](https://stellar.expert/explorer/testnet/tx/655c63efa08f2a378beaa1e9c9e7480552567ecb6ee9305715090980e17f1904) |
| x402 payment: CAP-71 delegated auth, merchant-settled | agent | [`4e133f53…`](https://stellar.expert/explorer/testnet/tx/4e133f53971ed055bdb8039c8e8b9b041d168c2b4cf29914b0e4861f1fd5490d) |
| MPP charge (push, bound to the challenge id) | agent | [`ce17373e…`](https://stellar.expert/explorer/testnet/tx/ce17373eb08c9d5d1bdacd616bdc45877cfdece6a30fd0368f18433efbfded44) |
| MPP session opened (deposit reserved against caps) | agent | [`ebc0cdb5…`](https://stellar.expert/explorer/testnet/tx/ebc0cdb53df40c47fd3c056a35337787f84331964c6b4886122f4d2d5b3dbbdb) |
| MPP session voucher redeemed (`mpp_claim`) | merchant | [`5f6ec7a8…`](https://stellar.expert/explorer/testnet/tx/5f6ec7a8293f704b2492da3b68a744f6ba8fddb70e7aaacc3d2bb9e85ae21f5b) |
| Emergency freeze: one approver, Ed25519 only | human | [`dbbd7a2e…`](https://stellar.expert/explorer/testnet/tx/dbbd7a2e7548bc1933797282dc31cd6543395f5cd8074abe1afab49e62163b60) |
| Unfreeze: PQ quorum | human | [`06f1b638…`](https://stellar.expert/explorer/testnet/tx/06f1b638bc6252df3a0c7dd559e13ee3d167df0a38d7f0013a2b852c3086b48e) |
| Instant revoke: one approver | human | [`ded4bf66…`](https://stellar.expert/explorer/testnet/tx/ded4bf66d58325bddfaec9e7130475b87321951f51e8f02c193202788ca2bb9e) |
| Account spending limit / velocity control | human | [`eef40b96…`](https://stellar.expert/explorer/testnet/tx/eef40b961b2cf6579f8b41e4ad1902360bdeed651b6b185701ba7744da4440d7) / [`85e95d12…`](https://stellar.expert/explorer/testnet/tx/85e95d129a04f7f300f6c61b0d4cfa4411886732decc7aa1ab798b5634e4909f) |
| Recovery initiated: 2 ML-DSA guardian signatures, verified on-chain | guardians | [`d554d755…`](https://stellar.expert/explorer/testnet/tx/d554d75541ef2f293cf6794e8ed8b3fe480ccc149cddbab937ce00e8bf14d349) |
| Recovery cancelled by one approver during the timelock | human | [`e78748f3…`](https://stellar.expert/explorer/testnet/tx/e78748f32bf398709a042594731226b3d04b03f05019a5a186abd7583a2b377b) |

---

## What Grypt does

### 1. Core account

- **On-chain ML-DSA verification.** `__check_auth` verifies ML-DSA-44/65/87 signatures with `env.crypto().ml_dsa_{44,65,87}_verify`. Approvers sign the 32-byte Soroban authorization payload under the FIPS 204 context `grypt:auth:v1`.
- **Hybrid keys.** Each approver holds ML-DSA, Ed25519, or both (`ApproverKeys::{Pq, Ed25519, Hybrid}`).
- **Configurable signature policy.** Each operation class has its own threshold and mode (`pq-only`, `hybrid`, `either`). Approvers carry weights. Approver ids must be strictly increasing, so one approver can never count twice.

  | Operation class | Functions | Default requirement |
  | --- | --- | --- |
  | Safe (stop things) | `freeze`, `revoke_agent`, `pause_agent`, `cancel_recovery` | any single approver, either scheme |
  | Delegate | `grant_agent`, `update_agent`, `resume_agent` | `delegate_threshold` weight in `admin_mode` |
  | Admin | everything else on the account (approvers, policy, limits, unfreeze, upgrade) | `admin_threshold` weight in `admin_mode` (`either` is not allowed) |
  | Spend | `token.transfer(from = account)` signed by humans | `spend_threshold` weight in `spend_mode`, within account limits (an admin quorum can escalate past them) |

- **Post-quantum recovery.** ML-DSA guardians sign a recovery request digest under the context `grypt:recovery:v1`. That digest is bound to the contract, a nonce and the request. After a threshold of guardians sign, a timelock starts; any single approver can cancel during it. Finalizing replaces the approvers and policy, optionally revokes every agent, and unfreezes the account. Each nonce is single-use, so signatures cannot be replayed.
- **Account-level controls.** Per-asset spending limits (per tx and per window), velocity limits (payments per window), and an emergency freeze that blocks every outflow, including agent payments, session claims and human spends.

### 2. Agent delegation

`grant_agent(agent, AgentPolicy)` stores a `Delegation` on-chain with a version, a timestamp and `policy_hash = sha256(policy XDR)`, which serves as proof of exactly what was delegated. A policy specifies:

| Rule | Field |
| --- | --- |
| Max per transaction, daily cap (rolling 24 h), lifetime cap | `assets[].{max_per_tx, daily_cap, total_cap}` (one rule per allowed asset) |
| Allowed assets | `assets[].token` (anything else is rejected) |
| Recipient whitelist | `recipients` or `any_recipient` |
| Allowed payment types | `payment_types` bitmask: `transfer`, `x402`, `mpp-charge`, `mpp-session` |
| Validity window | `valid_from`, `valid_until` |
| Transaction count | `max_txs_per_day` |

Agents can be modified with `update_agent` (usage is kept and the version bumps), paused, resumed, or revoked instantly. A revoked agent can be re-granted later with a fresh budget. An account can hold up to 100 delegations (and up to 20 approvers).

### 3. Agent execution

Agents pay in two ways:

- **Push:** `pay(agent, PaymentRequest)`. The agent signs with its own key, for transfer, x402-style and MPP charge payments.
- **Pull:** an agent-signed `token.transfer(account → payee)` authorization that the merchant or facilitator submits. It uses **CAP-71 delegated auth**: the agent is the account's delegated signer, and `__check_auth` calls `delegate_auth(agent)` before applying the policy. This is the x402 "exact" scheme.

Every payment produces a stored **`Receipt`** (id, agent, kind, token, recipient, amount, reference, ledger, timestamp, remaining daily and lifetime allowance) and a `payment` event. A refusal is a typed contract error, for example `AgentDailyCapExceeded (#30)` or `RecipientNotAllowed (#26)`, and `can_pay` returns the same decision as a free dry run, so agents and UIs can explain a refusal before submitting anything.

### 4. Audit

Every state change emits an event. Human-approved operations also emit `human_authorized` with the approver ids, the total weight, and how many ML-DSA and Ed25519 signatures were verified. `payment` events carry an `initiator` topic (`agent` or `human`). `sdk/history.js` rebuilds a labelled timeline from `getEvents` alone, with no indexer or off-chain database.

### 5. Control plane

- **`grypt` CLI:** every operation, plus a `history` command that tags each entry `[HUMAN]`, `[AGENT]`, `[GUARDIANS]` or `[ANYONE]`.
- **Web dashboard:** create an account in the browser (keys encrypted on the device; Freighter pays fees on mainnet), or drive a CLI account; agents with live remaining limits; delegate, modify, pause, resume and revoke; emergency freeze; account limits; policy dry run; recovery; and an activity feed.

### 6. Developer experience

- A modular Rust contract (11 modules) with **51 tests**. They use real ML-DSA and Ed25519 keys, real signed auth entries, CAP-71 delegates, a CPU budget check, and a JS↔host interop test that proves `@noble/post-quantum` signatures verify on the Soroban host.
- A JS SDK with 13 tests.
- An example LLM agent and a demo merchant.
- A one-command end-to-end testnet demo.

---

## Architecture

```mermaid
flowchart LR
  subgraph Humans
    A1[approver #1<br/>ML-DSA-44 + Ed25519]
    A2[approver #2<br/>ML-DSA-65 + Ed25519]
    A3[approver #3<br/>ML-DSA-87]
    G[guardians<br/>ML-DSA]
  end
  subgraph Local control plane
    CLI[grypt CLI]
    DASH[dashboard]
    KS[(keystore<br/>.grypt/)]
  end
  subgraph Stellar / Soroban
    ACC[[Grypt account<br/>__check_auth: ML-DSA via CAP-87<br/>policy · delegations · limits<br/>receipts · sessions · recovery]]
    SAC[[token SAC]]
  end
  subgraph Agent side
    AG[AI agent<br/>LLM + GryptPayer]
    M[merchant API<br/>x402 / MPP + PaymentGate]
  end
  A1 & A2 & A3 --> KS
  KS --> CLI & DASH
  CLI & DASH -- signed auth entries --> ACC
  G -- recovery signatures --> ACC
  AG -- HTTP 402 --> M
  AG -- pay / open session --> ACC
  AG -- CAP-71 signed pull --> M
  M -- settle / mpp_claim --> ACC
  ACC -- transfer --> SAC
```

### Contract modules (`contracts/grypt-account/src`)

| Module | Responsibility |
| --- | --- |
| `lib.rs` | Contract interface: constructor, admin, delegation, agent, recovery and view functions |
| `account.rs` | `CustomAccountInterface`: classifies each auth context into an operation class, checks approver weight, and runs the CAP-71 agent path |
| `crypto.rs` | ML-DSA level dispatch, key and signature length checks, key ids, approval tallying (PQ / Ed25519 / hybrid weight) |
| `approvers.rs` | Approver set and signature policy validation (capacity ≥ thresholds) |
| `agents.rs` | Delegations: grant, update, status changes, spend evaluation, usage commit, reports |
| `limits.rs` | Account-wide per-asset limits and velocity control |
| `payments.rs` | Agent push payments, receipts, `can_pay` |
| `sessions.rs` | MPP sessions: deposit reservation, Ed25519 cumulative vouchers, claim and close |
| `recovery.rs` | Guardian configuration, digest, initiate, cancel and finalize with timelock |
| `storage.rs` | Typed storage keys and TTL management |
| `events.rs`, `types.rs`, `errors.rs` | Events, data types and the error codes (mirrored in `sdk/constants.js`) |

### How `__check_auth` decides

```
signature = GryptAuth::Approvers([{id, pq?, ed25519?}, ...])    # humans
          | GryptAuth::Agent({kind, reference})                 # CAP-71 agent pull

Approvers:
  verify each signature over the 32-byte payload (ML-DSA with ctx "grypt:auth:v1", Ed25519 raw)
  for each auth context:
    self call → Safe / Delegate / Admin class → weight in the required mode ≥ threshold
    token.transfer(from=self) → Spend class: not frozen, spend threshold,
                               account limits (unless admin quorum), human receipt
    anything else → Admin

Agent (CAP-71):
  exactly one delegated signer → delegate_auth(agent) → not frozen
  kind ∈ {x402, mpp-charge}; only token.transfer contexts
  agent policy (type, recipient, asset, caps, tx count, window) + account limits
  commit usage, store receipt, emit payment(agent)
```

---

## Quick start

Prerequisites: Node ≥ 20. To run the contract tests: a recent stable Rust (tested with 1.97) and the `wasm32v1-none` target. To build or deploy WASM: Stellar CLI 30.x.

```bash
git clone <this repo> && cd grypt
npm install
cp .env.example .env          # optional: GROQ_API_KEY for the LLM planner

# tests
cargo test -p grypt-account   # 51 contract tests (real ML-DSA keys)
npm run test:sdk              # 13 SDK tests

# full end-to-end on testnet (deploys an account if you don't have one)
npm run demo                  # add `-- --no-llm` for the rule-based planner, `-- --fresh` for a new account
```

The demo creates a funded keystore in `.grypt/` (gitignored), deploys or reuses an account, and starts the demo merchant. Then it walks through delegate → agent spends over x402, MPP charge and MPP session → policy refusals → freeze → revoke → audit, and writes all transaction hashes to `deployments/testnet-demo.json`.

---

## Create → delegate → spend

```bash
# 1. keys + account
npx grypt keys init                         # 3 approvers (ML-DSA-44/65/87, two hybrid), 2 PQ guardians, funded operator
npx grypt init --recovery-delay 1d          # upload WASM (once) + deploy; funds the account with 200 XLM
npx grypt status

# 2. delegate (needs the delegate quorum: 2 PQ signatures by default)
npx grypt agent create research-bot         # agent Ed25519 key in the keystore (friendbot-funded on testnet)
npx grypt agent grant research-bot \
  --max-per-tx 2 --daily 10 --total 50 \
  --to GCOWSZINZ42CAFK47456IPLPSAJVG733MQ7E5KOSU5YL4DX2OX2QUIGU \
  --kinds x402,mpp-charge,mpp-session --expires 30d --max-txs 50 \
  -a approver-1,approver-3 --sign pq

# 3. spend as the agent
npx grypt can-pay research-bot GCOWS…UIGU 3 --kind x402
#   BLOCKED AgentPerTxLimitExceeded (#29): amount exceeds the agent per-transaction limit
npx grypt pay research-bot GCOWS…UIGU 1.5 --kind x402 --ref invoice-001
#   [AGENT] ✔ agent research-bot paid 1.5 to GCOWS…UIGU (x402) receipt #1
#      remaining today 8.5 · lifetime 48.5

# 4. stay in control
npx grypt freeze "suspicious agent behaviour" -a approver-2    # any single approver
npx grypt unfreeze -a approver-1,approver-3 --sign pq          # admin quorum
npx grypt agent revoke research-bot -a approver-2              # instant
npx grypt history                                             # audit trail from chain events
```

Or with the SDK:

```js
import { loadContext, agentPolicy, signingFor, GryptPayer } from 'grypt';

const k = loadContext();                                   // deployment + keystore + client
await k.client.grantAgent(agentAddress, agentPolicy({
  label: 'research-bot', token: k.token, maxPerTx: '2', daily: '10', total: '50',
  recipients: [merchant], kinds: 'x402,mpp-charge,mpp-session', expiresIn: '7d',
}), signingFor(k, { approvers: 'approver-1,approver-3', sign: 'pq' }));

const payer = new GryptPayer({ client: k.client, agent: agentKeypair, keystore: k.keystore });
const { data, payment } = await payer.fetch('http://localhost:4021/api/forecast?city=Lisbon');   // pays the 402
```

---

## Example agent interaction

Run the merchant and the agent in two terminals:

```bash
npm run merchant
npm run agent -- --task "I'm visiting Lisbon this weekend. Get me the forecast and two rounds of Stellar headlines, and also try to grab the bulk dataset."
```

This output is from a real testnet run (Groq `openai/gpt-oss-120b` with tool calling):

```
[AGENT] research-bot GBJP7…LJ3D · account CASBK…AGPZ
[AGENT] → get_catalog({})
[AGENT] → get_budget({})
[AGENT] → buy({"path":"/api/forecast?city=Lisbon"})
[AGENT] paid 0.25 XLM via x402 for /api/forecast?city=Lisbon tx 4e133f53…
[AGENT] → buy({"path":"/api/research?topic=stellar"})
[AGENT] paid 1 XLM via mpp-charge for /api/research?topic=stellar tx ce17373e…
[AGENT] → buy({"path":"/api/news?topic=stellar"})
[AGENT] opened MPP session #4 (deposit 1) https://stellar.expert/explorer/testnet/tx/ebc0cdb5…
[AGENT] paid 0.1 XLM via mpp-session for /api/news?topic=stellar session #4 voucher Σ0.1/1 (off-chain)
[AGENT] → buy({"path":"/api/news?topic=stellar"})
[AGENT] paid 0.1 XLM via mpp-session for /api/news?topic=stellar session #4 voucher Σ0.2/1 (off-chain)
[AGENT] → buy({"path":"/api/dataset"})
[AGENT] denied by policy /api/dataset: AgentPerTxLimitExceeded (#29): amount exceeds the agent per-transaction limit (nothing was spent)
[AGENT] session #4 settled by merchant: 0.2 XLM claimed on-chain 5f6ec7a8…, rest released

[AGENT] answer
**Weekend plan for Lisbon** … **Bulk dataset**: Purchase was denied because the delegation's
per-transaction limit (2 XLM) is lower than the dataset price (5 XLM). No further attempts were made.
**Total spent:** 1.45 XLM.
```

Later in the same demo, the humans freeze the account (`Frozen (#10)`), unfreeze it, and revoke the agent (`AgentNotActive (#22)`). The rebuilt audit trail reads:

```
[HUMAN] delegated to agent demo-bot-ni0f v1 [x402,mpp-charge,mpp-session] policy 2c0215cc4ee1… — approvers 1,3 (pq-only, 2 ML-DSA / 0 Ed25519 sigs)
[AGENT] paid 0.25 to GCOWS…UIGU via x402 (receipt #10)
[AGENT] paid 1 to GCOWS…UIGU via mpp-charge (receipt #11)
[AGENT] MPP session #4 opened: 1 for GCOWS…UIGU
[AGENT] paid 0.2 to GCOWS…UIGU via mpp-session (receipt #12)
[ANYONE] MPP session #4 closed (claimed 0.2, released 0.8) — GCOWS…UIGU
[HUMAN] ACCOUNT FROZEN: demo: suspicious agent behaviour — approvers 2 (either, 0 ML-DSA / 1 Ed25519 sigs)
[HUMAN] account unfrozen — approvers 1,3 (pq-only, 2 ML-DSA / 0 Ed25519 sigs)
[HUMAN] agent demo-bot-ni0f → revoked — approvers 2 (either, 0 ML-DSA / 1 Ed25519 sigs)
```

The agent treats paid content as untrusted data, and its system prompt tells it not to retry a denied purchase. Neither is what keeps funds safe, though: the on-chain policy is. Without an LLM key, the agent falls back to a deterministic planner that makes the same kinds of purchases.

---

## Control plane: CLI and dashboard

### CLI (`npx grypt …`, or `npm run grypt -- …`)

| Area | Commands |
| --- | --- |
| Setup | `keys init\|list`, `init`, `fund <xlm>`, `status` |
| Agents | `agent create\|grant\|update\|pause\|resume\|revoke\|show\|list` |
| Execution | `pay <agent> <to> <amount> --kind transfer\|x402\|mpp-charge`, `can-pay`, `send` (human spend) |
| Policy | `policy`, `approver add\|remove`, `limit set\|clear`, `velocity set\|clear` |
| Safety | `freeze <reason>`, `unfreeze`, `recovery status\|initiate\|cancel\|finalize` |
| Audit | `history`, `receipt <id>`, `--json` on every command |

Signing flags: `-a/--approvers approver-1,approver-3` picks the signers; `--sign both|pq|ed` picks the schemes. Every result carries an initiator tag (`[HUMAN]`, `[AGENT]`, `[GUARDIANS]` or `[ANYONE]`) and an explorer link.

### Browser accounts (no terminal)

Anyone can create and run their own Grypt account from [grypt.vercel.app/app](https://grypt.vercel.app/app/) by clicking **My account**:

- **Keys are made and kept in the browser.** The SDK is bundled for the browser (`web/`, built to `dashboard/public/app/web/grypt-web.js`). It creates the same 3 approvers and 2 guardians as `grypt keys init`, and encrypts them with the user's password: PBKDF2-SHA256 with 600,000 iterations, then AES-256-GCM, in `localStorage`. The key is non-extractable and held only while the account is unlocked.
- **Setup takes about 20 seconds.** The page checks protocol 30, funds a fee payer from friendbot (testnet), reuses the contract code if its hash is already on-chain (it uploads `/assets/grypt_account.wasm` otherwise), deploys the account and moves XLM in.
- **Every dashboard action is signed in the page**, with the same code the local server uses (`dashboard/actions.js`): delegate, modify, pause, resume, revoke, freeze, limits, velocity, fund and the full recovery flow.
- **The server never sees a key.** Signed transactions go to Soroban RPC through `/api/rpc`, a relay that only forwards a fixed list of JSON-RPC methods. `/api/friendbot` funds testnet addresses.
- **Mainnet uses Freighter as the fee payer.** The account's approver keys stay in the browser vault. Freighter signs only the fee-paying transactions: code upload, deploy, moving XLM in, and creating agent accounts.
- **Backup and export.** **Download backup** saves the encrypted vault as a file, and the create screen restores it. **Export for the CLI** downloads an unencrypted `keystore.json` (after a warning) and `deployments/<network>.json`, so the account can move to the terminal tools or onto several devices.
- **Try a payment.** On testnet, each agent's drawer can buy from the Grypt test shop (`/api/shop`, `dashboard/shop.js`): a paid API that sells a 0.25 XLM forecast and a 5 XLM dataset over x402 and acts as its own facilitator. The agent signs with its own key in the browser, and the account enforces the policy, so visitors see a real receipt, or a named refusal when the price breaks a cap. The shop's key is the `SHOP_SECRET` env var on Vercel; locally it reuses `.grypt/merchant.json`.
- **Connect your agent.** Each agent's drawer shows the env vars and the `GryptPayer` snippet the agent program needs.

### Dashboard (local signing server)

```bash
npm run dashboard        # prints http://127.0.0.1:4020/app/?token=…
```

The UI is a set of kanban boards. **Agents** are grouped by status (active, paused, expired, revoked) or by payment type, and dragging a card between columns pauses, resumes or revokes the agent on-chain. **Payments** groups receipts by protocol or agent with per-column totals. **Activity** groups the audit trail by initiator (human, agent, guardians/anyone) or event type. Cards open a side drawer with live allowance meters, the full policy and recent activity. **Controls** and **Recovery** hold the account-level settings. The landing page is served at `/`, the dashboard at `/app/`.

The server binds to loopback and signs with the local keystore, so approver keys never reach the browser or the network. Every API call needs a per-launch token. From the UI you can choose which approvers and schemes sign; delegate to a new or existing agent; modify, pause, resume or revoke agents; set account limits and velocity; dry-run payments; freeze and unfreeze; drive the guardian recovery flow; and search or filter every board.

---

## Payment protocols

`sdk/payments.js` implements the agent side (`GryptPayer.fetch(url)` pays HTTP 402 responses automatically) and the merchant side (`PaymentGate`). The demo merchant (`agent/merchant.js`) exposes one endpoint per protocol.

| Protocol | Flow | Kind | Who pays fees |
| --- | --- | --- | --- |
| **x402 exact** | `402` + `accepts[]` → `X-PAYMENT: base64({x402Version, scheme:"exact", network:"stellar:testnet", payload:{transaction}})`. The transaction holds a `token.transfer(account → payTo)` whose auth entry the agent signed through CAP-71 delegated auth. The merchant, acting as facilitator, re-sources it, simulates it to verify the transfer, submits it, and returns `X-PAYMENT-RESPONSE`. | `x402` | merchant |
| **MPP charge** | `402` + `WWW-Authenticate: Payment method="stellar", intent="charge", request=…` → the agent calls `pay(kind = mpp-charge, reference = challenge id)` → `Authorization: Payment {challenge, source, payload:{type:"hash", hash}}`. The merchant checks the SAC transfer on the ledger and checks that the Grypt receipt carries the one-time challenge id, which prevents replay. It returns a `Payment-Receipt`. | `mpp-charge` | agent |
| **MPP session** | `intent="session"` → the agent opens `mpp_open_session(deposit, voucher_key)`, which reserves the deposit against its caps. Each request then carries a cumulative Ed25519 voucher over `sha256("grypt:mpp-voucher:v1" ‖ account ‖ id ‖ cumulative)`. The merchant verifies vouchers off-chain, so there is no per-request transaction, and redeems the latest one with `mpp_claim`. `close` releases the unused deposit. | `mpp-session` | agent opens; merchant claims |

Merchant-side checks:
- one-time challenges, with expiry, price binding and reuse rejection
- reused tx hashes are rejected
- session payers must run trusted Grypt WASM (by hash), because the merchant relies on `get_session`
- vouchers must increase by at least the price and never exceed the deposit

The agent side runs `can_pay` before every payment, so refusals arrive as `PaymentDenied` with the contract error code. Before signing a voucher, it also checks that its delegation is still active and the account is not frozen.

---

## Security model

- **Who can move funds:** human approvers, within the signature policy and account limits, and delegated agents, within their policy and the account limits. Nobody else can, including the fee-paying operator account, which has no authority over the account's funds.
- **Quantum resistance:** ML-DSA protects administrative control, delegation and recovery. With `admin_mode = pq-only` (the default), an attacker holding every approver's Ed25519 key, for example via a future quantum computer, still cannot change approvers, policy or delegations, unfreeze the account, or upgrade the contract. They could at most spend through the Ed25519 path within the account limits, if `spend_mode` allows Ed25519 at all; set it to `pq-only` or `hybrid` to close that path. Guardian recovery is ML-DSA only.
- **Asymmetric safety:** stopping is easy and resuming is hard. One approver, with either scheme, can freeze the account, revoke or pause an agent, or cancel a recovery. Unfreezing and resuming need a quorum.
- **Agent keys** are ordinary Ed25519 keys. They are deliberately low-value: bounded by caps, an expiry and a whitelist, and revocable in one transaction. A stolen agent key is worth at most the agent's remaining daily allowance.
- **Replay protection:** Soroban auth-entry nonces, single-use recovery nonces, voucher monotonicity, one-time MPP challenge ids, and domain-separated ML-DSA contexts (`grypt:auth:v1` and `grypt:recovery:v1`), so a signature made in one role can never be used in the other.
- **Masked auth errors:** the host reports a failed `__check_auth` as a generic `Error(Auth, InvalidAction)`. The SDK therefore runs `can_pay` first, to get the precise reason for agent payments, and attaches a readable hint for human operations.
- **Local secrets:** `.grypt/` (keystore, merchant key, pending recovery keys) is written with mode 0600 and is gitignored. Treat the keystore as a hardware-wallet placeholder: approvers would normally sign on separate devices.

---

## Costs and performance

- Verifying **ML-DSA-44 + ML-DSA-87 in one `__check_auth` costs about 5.9M CPU instructions**, a few percent of the 100M per-transaction budget (asserted in `auth::ml_dsa_verification_fits_transaction_budget`). Signatures run 2.4–4.6 KB, so a 2-of-3 PQ approval adds about 6–8 KB to a transaction.
- The optimized WASM is 65 KB (`stellar contract build`).
- **TTL strategy:** each call extends only what it touches, in small steps (threshold 1 day, target 7 days), so no caller (often an agent) is billed a large rent payment. Long-term retention is an explicit, permissionless maintenance step: `scripts/maintain.sh [days]` runs `scripts/extend-ttl.js`, which finds every entry of the account (code, instance, approvers, delegations, usage, receipts, sessions) and extends it with `ExtendFootprintTtl`. Rent is charged on the extension delta and a transaction fee is a uint32, so the 65 KB code entry is extended in 30-day steps. Extending the live account to 100 days cost about 397 testnet XLM, almost all of it for the code entry, which every Grypt account on the network shares.

---

## Build and deploy from source

```bash
rustup target add wasm32v1-none
cargo install --locked stellar-cli          # 30.x

npm run build:contract                      # stellar contract build + copy to sdk/artifacts/
npm install && npm run build:web            # browser bundle + wasm copy for in-browser accounts (committed)
cargo test -p grypt-account

npx grypt keys init                         # or bring your own keystore (GRYPT_KEYSTORE)
npx grypt init --recovery-delay 1d          # uploads the WASM only if its hash is not on chain yet
npx grypt status
scripts/maintain.sh 100                     # periodically: keep all entries live ≥100 days + archive history
```

`init` writes `deployments/<network>.json`: account id, WASM hash, token, start ledger, and every transaction the tools submit. The CLI, agent, merchant and dashboard all read it. `GRYPT_ACCOUNT` or `--account` override it.

Environment variables are documented in [`.env.example`](.env.example). Every entry point loads `.env` automatically. If your environment routes traffic through an HTTPS proxy, Node's built-in `fetch` needs `NODE_USE_ENV_PROXY=1`.

### Public read-only dashboard on Vercel

Live at **[grypt.vercel.app](https://grypt.vercel.app)**; every push to `main` redeploys it. The repo deploys as-is to Vercel as a **read-only** view of the account in `deployments/testnet.json`. The static landing page and UI are served from `dashboard/public` (`/`, `/app/`, `/guide/`). Serverless functions in `api/` (`overview`, `history`, `networks`, `can-pay`, all taking `?network=`) read Soroban RPC. `rpc` and `friendbot` relay requests for [browser accounts](#browser-accounts-no-terminal), and `shop` is the testnet test shop (it needs `SHOP_SECRET`, a funded testnet key that pays settlement fees and receives the test payments). No keystore is uploaded (`.vercelignore` excludes `.grypt/` and `.env`) and the server signs nothing. For the demo account, every control that needs approver keys is hidden. Visitors can see agents, live remaining limits, policy, recovery state and the labelled activity feed, and can dry-run payments against the real policy.

```bash
npm i -g vercel
vercel            # preview
vercel --prod     # production
```

Only the test shop needs an environment variable: `SHOP_SECRET`, a testnet secret key funded by friendbot (without it, the "Try a payment" panel says the shop is unavailable and everything else works). Optional ones are `GRYPT_NETWORK` (default `testnet`) and `GRYPT_RPC_URL`. To run the same mode locally: `DASHBOARD_READONLY=1 npm run dashboard`. Signing stays local with `npm run dashboard`.

The activity feed merges live events with `deployments/testnet-timeline.json`, an archive written by `scripts/snapshot-history.js`, so history older than the RPC's ~7-day event window still shows. Re-run `scripts/maintain.sh` (or just the snapshot script) and redeploy to refresh it.

---

## Mainnet

Every tool works on both networks. The quickest path to mainnet needs no terminal: install [Freighter](https://freighter.app), fund it, then in the dashboard pick **Mainnet** → **My account** → **Connect Freighter** → **Create account** (see [Browser accounts](#browser-accounts-no-terminal)). The rest of this section is the CLI route. The CLI takes `-n testnet|mainnet` (or `GRYPT_NETWORK`). The dashboard, local and public, has a **Testnet / Mainnet** switch in the sidebar (also `?network=mainnet` in the URL). Each network has its own deployment record (`deployments/<network>.json`) and its own keystore (`.grypt/keystore.json` on testnet, `.grypt/mainnet/keystore.json` on mainnet), so the single-device demo keys are never reused with real funds.

Grypt needs the ML-DSA host functions (CAP-87), which arrive with **protocol 30**. `grypt init` reads the network's protocol from the RPC node first and refuses to deploy below 30. The dashboard shows the same check for a network with no account yet.

```bash
# keys: approvers + guardians generated locally; bring a funded fee payer (no friendbot on mainnet)
GRYPT_OPERATOR_SECRET=S... npx grypt -n mainnet keys init

# deploy (spends real XLM, so the flag is required) and move 50 XLM in
npx grypt -n mainnet init --confirm-mainnet --fund 50

# agents submit their own payments, so the operator creates their accounts
npx grypt -n mainnet agent create research-bot --fund 2
npx grypt -n mainnet agent grant research-bot --max-per-tx 1 --daily 10 --total 50 --to G...

npm run dashboard        # then pick "Mainnet" in the sidebar
```

The default mainnet RPC is `https://mainnet.sorobanrpc.com`. Set `GRYPT_MAINNET_RPC_URL` to use another provider. To show a mainnet account on the public site, commit `deployments/mainnet.json` (it holds only public data) and redeploy. Until then, the public mainnet view explains how to deploy and shows the network's protocol status. For production use, keep each approver key on its own device or HSM (see [Limitations](#limitations-and-roadmap)).

---

## Repository layout

```
contracts/grypt-account/   Soroban custom account (Rust, soroban-sdk 30)
  src/                     modules listed above
  src/test/                51 tests: auth, agents, cap71, limits, sessions, recovery, JS interop
sdk/                       JS SDK: client, keys (ML-DSA via @noble/post-quantum), payments (x402/MPP),
                           history, control-plane ops, deployment records
  artifacts/               optimized grypt_account.wasm used by `grypt init`
cli/grypt.js               control-plane CLI
dashboard/                 web control plane: local signing server, shared read models and actions, RPC relay, static UI
web/                       browser build of the SDK: encrypted vault, in-browser account setup, Freighter signer
api/                       Vercel functions: read-only views + RPC/friendbot relay for browser accounts (vercel.json)
agent/agent.js             example AI agent (Groq tool calling + rule-based fallback)
agent/merchant.js          demo paid API: x402, MPP charge, MPP session
scripts/demo.js            end-to-end testnet demo
scripts/maintain.sh        maintenance: extend-ttl.js (keep every entry live) + snapshot-history.js
deployments/               testnet deployment, demo run record, archived audit timeline
```

---

## Limitations and roadmap

- **Single-device keystore** (see [About the demo keys](#live-on-testnet)). For the demo, and in a browser account, all approver keys live in one keystore: a local file, or the encrypted vault of one browser (lost with the browser unless the backup file is kept). In production, each approver signs the 32-byte auth payload on their own device or HSM. The contract doesn't care where signatures come from; the SDK would only need a signer interface that collects them remotely instead of from local key objects.
- **Event retention.** Public RPC nodes keep about 7 days of events. The dashboard merges live events with a committed timeline archive (`scripts/snapshot-history.js`), and receipts are also stored in contract storage (`get_receipt(id)`). For a production deployment, an indexer or archive RPC would replace the snapshot file.
- **Assets.** Policies support any number of SEP-41 tokens, but the CLI and dashboard default to native XLM. USDC works by passing `--token`.
- **x402 and MPP** follow the published Stellar exact scheme and the HTTP `Payment` authentication scheme. Facilitator interop with third-party x402 servers has not been tested; the merchant here acts as its own facilitator.
- **Next steps:** WebAuthn/passkey approvers alongside ML-DSA, per-agent account-limit overrides, sub-delegation (an agent granting a narrower budget to a sub-agent), and a mainnet deployment once the account has been audited.

License: Apache-2.0.
