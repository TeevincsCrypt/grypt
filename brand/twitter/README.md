# Grypt on X / Twitter

| File | Size | Use |
| --- | --- | --- |
| `pfp.png` | 400×400 | Profile picture (white G on brand blue; safe inside the circle crop) |
| `pfp-white.png` | 400×400 | Alternative: blue G on white |
| `header.png` | 1500×500 | Profile header. Text sits right of the profile-picture overlap |
| `launch-banner.png` | 1600×900 | Image for the first tweet |
| `source.html` | | Source for all four; render with Playwright to regenerate |

Logo files: `brand/logo.svg` (blue `#2354CB`), `brand/logo-white.svg`, `brand/logo-black.svg`.

## Name and handle

- Name: **Grypt**
- Website: `grypt.vercel.app`

## Bio (136 / 160)

> Quantum-resistant smart accounts on Stellar. Give AI agents a budget, not your keys: spend caps, x402 & MPP payments, freeze and revoke.

## First tweet (with `launch-banner.png`), 278 / 280

```
Meet Grypt.

AI agents need to pay for things. They shouldn't hold your keys.

Grypt is a quantum-resistant smart account on Stellar. You approve with ML-DSA + Ed25519. Agents spend within hard on-chain limits. Freeze or revoke them anytime.

Live now 👇
grypt.vercel.app
```

## Optional thread (replies to the first tweet)

2/
```
How it works:

1. Deploy your account. Approvers sign with post-quantum ML-DSA keys (Protocol 30), hybrid with Ed25519.
2. Delegate an agent a budget: per-payment cap, daily limit, payee allowlist, expiry.
3. The agent pays on its own. The contract enforces every rule.
```
Attach `docs/dashboard.png` or a short screen recording of the dashboard.

3/
```
Agents pay the way the web is starting to:

· plain XLM/token transfers
· x402 for pay-per-request APIs
· MPP charges and metered sessions

Every payment is an on-chain receipt you can audit in the dashboard.
```

4/
```
If something looks wrong, one approver can freeze the whole account or revoke a single agent instantly.

Lost a key? Guardians run a time-locked, post-quantum recovery.
```

5/
```
Open source, built for #StellarHacks Full Orbit.

Dashboard: grypt.vercel.app
Code: github.com/TeevincsCrypt/grypt

Testnet today, mainnet-ready.
```

Pin the first tweet after posting.
