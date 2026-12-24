# Submission announcement (long post)

Attach `brand/video/grypt-demo.mp4` (or the YouTube link) to the post.

```
Problem:

AI agents are starting to pay for things on their own. An API call, a dataset, a minute of compute.

The easy way to let them is to hand over a wallet key.

But a key has no limits. One bug, one malicious prompt, one leaked .env file, and the agent can send everything. There is no "only 5 XLM a day" on a private key.

And the signatures protecting those wallets today (Ed25519, ECDSA) are exactly the kind a future quantum computer is expected to break.

So we built Grypt, and today we submitted it to #StellarHacks Full Orbit.

Grypt is a quantum-resistant smart account on @StellarOrg that gives AI agents a budget, not your keys.

How it works:

→ You approve with post-quantum signatures. Your approvers sign with ML-DSA (FIPS 204), verified on-chain through Stellar's new Protocol 30 host functions, alongside Ed25519.

→ Each agent gets its own key and a written policy: max per payment, daily cap, total cap, allowed payees, allowed payment types, expiry. Your approvers sign it once.

→ The contract checks every payment on-chain. Anything outside the policy is refused before a single stroop moves. A buggy or prompt-injected agent simply can't get past it.

→ Agents pay the way the web is starting to: x402 and MPP, with an on-chain receipt for every payment.

→ Stopping is easy, resuming is hard. One approver can freeze the account or revoke an agent instantly. Unfreezing needs the post-quantum quorum.

→ Lost keys? Guardians can recover the account after a time lock any approver can cancel. No seed phrases.

And you don't need a terminal to use it.

Open grypt.vercel.app and in about 2 minutes you can:

1. Create your account in the browser. Your keys are generated and encrypted on your device and never leave it.
2. Give an agent a budget: 1 XLM per payment, 5 a day, only to one shop.
3. Click "Buy a forecast" and watch the agent pay 0.25 XLM over x402 on its own.
4. Try a 5 XLM purchase and watch your account refuse it, name the rule, and spend nothing.
5. Open the transaction on Stellar Expert and see the proof: the agent's authorization, Grypt's receipt event, and the transfer.
6. Hit Emergency freeze.

Everything in the demo is a real transaction on Stellar testnet.

Under the hood:
• Soroban contract in Rust, 51 tests with real ML-DSA keys
• ML-DSA-44 + ML-DSA-87 verified in one __check_auth for ~5.9M CPU instructions, a few percent of the budget
• x402 settled through CAP-71 delegated auth
• JS SDK, CLI, example agent, and a no-code web app
• Open source, Apache-2.0

AI agents are going to hold money. They shouldn't hold your keys.

Try it free: grypt.vercel.app
Code: github.com/TeevincsCrypt/grypt
Demo video below 👇

#Stellar #Soroban #AIagents #PostQuantum #x402
```
