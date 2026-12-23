# Update thread: "Grypt now runs in your browser"

Four posts, one image each (3200×1800, 16:9). `source.html` renders them with Playwright; `shots/` holds the real dashboard crops they use.

| Post | Image |
| --- | --- |
| 1 (main) | `1-main.png` |
| 2/ | `2-how-it-pays.png` |
| 3/ | `3-refused.png` |
| 4/ | `4-keys.png` |

## 1 (main)

```
Grypt now runs entirely in your browser.

No terminal. No install. No code.

1. Create a post-quantum smart account in ~20 seconds
2. Give an AI agent a budget
3. Watch it pay for an API on its own, inside your limits

Try it on testnet 👇
grypt.vercel.app
```

## 2/

```
What happens when you click "Buy a forecast":

· your agent signs with its own key, never yours
· your Grypt account checks the policy on-chain
· the shop gets paid over x402 and an on-chain receipt is written

Real transaction, Stellar testnet, ~5 seconds.
```

## 3/

```
Now try the 5 XLM dataset with a 1 XLM cap.

Your account refuses it and names the rule that blocked it. Nothing is spent.

That's the point: an agent can't spend outside the budget you signed, even if it's buggy or prompt-injected.
```

## 4/

```
Your keys are made on your device and encrypted with your password. The server never sees them.

Approvers sign with ML-DSA (post-quantum, Protocol 30) + Ed25519.

Open source, built for #StellarHacks Full Orbit:
github.com/TeevincsCrypt/grypt
```
