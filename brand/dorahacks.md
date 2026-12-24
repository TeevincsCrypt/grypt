# Grypt: quantum-resistant smart accounts that give AI agents a budget, not your keys.

**Live app:** [grypt.vercel.app](https://grypt.vercel.app) (free on Stellar testnet, nothing to install) · **Code:** [github.com/TeevincsCrypt/grypt](https://github.com/TeevincsCrypt/grypt) · **Guide:** [grypt.vercel.app/guide](https://grypt.vercel.app/guide/)

## The problem

AI agents are starting to pay for things on their own: an API call, a dataset, a minute of compute. Today the easy way to let them is to hand over a wallet key. A key has no limits, so one bug or one prompt injection can drain everything. Meanwhile, the signatures that protect those wallets (Ed25519, ECDSA) are the kind a future quantum computer is expected to break.

## What Grypt does

Grypt is a Soroban smart account (a custom account contract) that replaces the key with a **policy**.

- **Humans approve with post-quantum signatures.** Approvers sign with **ML-DSA** (FIPS 204), verified on-chain through the new **Protocol 30 host functions (CAP-87)**, optionally hybrid with Ed25519. Admin actions, delegation and recovery need a PQ quorum.
- **Agents get a budget, not your keys.** Each agent gets its own key and a signed policy: max per payment, daily cap, total cap, payments per day, allowed recipients, allowed payment types, expiry. `__check_auth` enforces it on every payment, and anything outside it is refused **before funds move**.
- **Agents pay the way the web is starting to.** Plain transfers, **x402** (exact scheme, settled through CAP-71 delegated auth) and **MPP** charges and sessions with vouchers.
- **Every payment leaves an on-chain receipt** (agent, amount, payee, protocol, remaining allowance), plus an event for every action, so the full audit trail is rebuilt from chain data alone.
- **Stopping is easy, resuming is hard.** One approver can freeze the account, pause or revoke an agent, or cancel a recovery instantly. Unfreezing needs the PQ quorum.
- **Recovery without seed phrases.** ML-DSA guardians can rotate the approvers after a timelock that any approver can cancel.

## Try it in 2 minutes (no terminal, no code)

1. Open [grypt.vercel.app](https://grypt.vercel.app) → **Create your account**. Choose a password. Your ML-DSA and Ed25519 keys are created and encrypted in your browser (PBKDF2 600k → AES-256-GCM) and never leave it; testnet XLM is free.
2. **Delegate to an agent**: e.g. 1 XLM per payment, 5 per day, only to the Grypt test shop, for 7 days.
3. Open the agent → **Try a payment** → **Buy a forecast (0.25 XLM)**. The agent pays over x402 with its own key; your account checks the policy on-chain. It's paid in about 5 seconds.
4. Try the **5 XLM dataset**: refused with `AgentPerTxLimitExceeded`, nothing spent.
5. Open the receipt on the **Payments** board → **View transaction** to see it on Stellar Expert. Then try **Emergency freeze**.

Prefer to look first? **Explore the live demo** shows a pre-built account with real history.

## Proof on testnet

- Demo account contract: [`CASBK7VR…P7PUAGPZ`](https://stellar.expert/explorer/testnet/contract/CASBK7VRJRHI5ESUUREHPOBKTOAFMFMNLI2BOWG4VI3GA2U5P7PUAGPZ)
- Payment recorded in the demo video, showing the agent's `__check_auth`, Grypt's `payment` receipt event and the 0.25 XLM transfer: [`640953bf…`](https://stellar.expert/explorer/testnet/tx/640953bf779dad638f6800d5c660bdf4d7a7d17a12967c3ec9b67cd0c186c82b)
- Grant with 2 ML-DSA signatures: [`a9843d11…`](https://stellar.expert/explorer/testnet/tx/a9843d113800c3dcc666c36092f13895d479b03c68a6c2d6a34cf0d8bca66969)
- x402 payment: [`4e133f53…`](https://stellar.expert/explorer/testnet/tx/4e133f53971ed055bdb8039c8e8b9b041d168c2b4cf29914b0e4861f1fd5490d) · MPP charge: [`ce17373e…`](https://stellar.expert/explorer/testnet/tx/ce17373eb08c9d5d1bdacd616bdc45877cfdece6a30fd0368f18433efbfded44) · MPP session voucher redeemed: [`5f6ec7a8…`](https://stellar.expert/explorer/testnet/tx/5f6ec7a8293f704b2492da3b68a744f6ba8fddb70e7aaacc3d2bb9e85ae21f5b)
- Freeze with one Ed25519 signature: [`dbbd7a2e…`](https://stellar.expert/explorer/testnet/tx/dbbd7a2e7548bc1933797282dc31cd6543395f5cd8074abe1afab49e62163b60) · Unfreeze with the PQ quorum: [`06f1b638…`](https://stellar.expert/explorer/testnet/tx/06f1b638bc6252df3a0c7dd559e13ee3d167df0a38d7f0013a2b852c3086b48e)
- Guardian recovery initiated with 2 ML-DSA signatures: [`d554d755…`](https://stellar.expert/explorer/testnet/tx/d554d75541ef2f293cf6794e8ed8b3fe480ccc149cddbab937ce00e8bf14d349)

The README lists every step with its transaction.

## How it works

`__check_auth` sorts each authorization into an operation class (admin, delegate, spend, freeze, recovery) and checks it:

- **Human path:** each approver signs the 32-byte Soroban auth payload with ML-DSA (verified via the CAP-87 host functions, with a domain-separated context) and/or Ed25519, and the weights must meet the policy for that class.
- **Agent path (CAP-71):** the agent is a delegated signer, so `__check_auth` calls `delegate_auth(agent)` and then applies the agent's policy (caps, rolling window, recipient allowlist, payment type, expiry) and the account-wide limits, writes the receipt and emits the event.

Verifying ML-DSA-44 + ML-DSA-87 in one `__check_auth` costs about **5.9M CPU instructions**, a few percent of the per-transaction budget. The optimized WASM is 65 KB.

## Tech stack

- **Contract:** Rust, soroban-sdk 30.1, 11 modules, **51 tests**, all with real ML-DSA and Ed25519 keys and signed auth entries, plus a JS↔host interop test.
- **SDK and CLI:** JavaScript, @stellar/stellar-sdk 17.5, @noble/post-quantum (ML-DSA-44/65/87), x402 and MPP clients and servers, 13 tests.
- **Web app:** browser build of the SDK (esbuild), encrypted in-browser vault, Kanban dashboard, Freighter for mainnet; Vercel functions for the RPC relay, friendbot and the x402 test shop.
- **Example agent and merchant** in Node, which pay and settle over x402 and MPP.

## Hackathon notes

- Built for **Stellar Hacks: Full Orbit**; deployed and demoed on **Stellar testnet**. Mainnet is supported in the app through Freighter (Protocol 30 is live there).
- Open source, Apache-2.0.
- Demo keys: for easy judging, one browser or keystore holds every approver key. The contract verifies each approver independently, so approvers can sign on separate devices or HSMs with no contract change.
- Next: passkey (WebAuthn) approvers alongside ML-DSA, sub-delegation from agent to sub-agent, an indexer for long-term history, and an audit before mainnet use.
