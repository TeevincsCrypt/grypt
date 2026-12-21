# Getting started with Grypt

A step-by-step guide for your first visit. You can do Part 1 in a browser in five minutes, with nothing to install. Parts 2 and 3 take about fifteen minutes on your own computer and cost nothing, because they run on Stellar testnet.

- [The idea in one minute](#the-idea-in-one-minute)
- [Part 1. Explore the live demo (browser only)](#part-1-explore-the-live-demo-browser-only)
- [Part 2. Run your own Grypt account on testnet](#part-2-run-your-own-grypt-account-on-testnet)
- [Part 3. Let an AI agent spend from it](#part-3-let-an-ai-agent-spend-from-it)
- [Part 4. Move to mainnet (real money)](#part-4-move-to-mainnet-real-money)
- [What to do when…](#what-to-do-when)
- [Words you will see](#words-you-will-see)

---

## The idea in one minute

AI agents are starting to pay for things on their own: an API call, a dataset, a minute of compute. The easy way to let one pay is to hand it a wallet key. But a key has no limits. If the agent is buggy, or someone tricks it with a malicious prompt, it can send everything.

Grypt is a smart account on Stellar that replaces the key with a **budget**:

- **You** (the "approvers") own the account. You sign with post-quantum keys (ML-DSA), optionally combined with ordinary Ed25519 keys, so the account stays safe even against future quantum computers.
- **Your agents** each get a written policy: how much per payment, per day and in total, which payees, which kinds of payment, and until when. The agent signs its own payments, but the account checks every payment against the policy on-chain and refuses anything outside it.
- **You stay in control.** Any one approver can freeze the whole account or revoke an agent instantly. If you lose keys, your **guardians** can recover the account after a waiting period.
- **Everything is on the record.** Every payment leaves an on-chain receipt and every action an on-chain event, so you can always see who did what: a human, an agent or a guardian.

---

## Part 1. Explore the live demo (browser only)

There is a real Grypt account running on Stellar testnet with two agents. The public view is read-only: you can look at everything and test the policy, but you can't change anything.

### Step 1. Open the site

Go to **[grypt.vercel.app](https://grypt.vercel.app)**. The numbers at the top (balance, receipts, agents, events) are read live from the chain. Scroll down to see the latest payments.

### Step 2. Open the dashboard

Click **Open the live dashboard**, or go to [grypt.vercel.app/app](https://grypt.vercel.app/app/). The left sidebar holds the account, the **Testnet / Mainnet** switch and five boards. The demo account lives on testnet, so stay on **Testnet** for now.

### Step 3. Meet the agents (Agents board)

Agents are cards in columns by status: active, paused, expired, revoked.

1. Click the **research-bot** card. A side panel opens.
2. Read its policy: at most **2 XLM per payment**, **25 XLM per day**, **100 XLM in total**, and it may only pay one address, the demo merchant (`GCOWS…UIGU`).
3. The bars show how much of each limit is left right now.
4. Look at **demo-bot-ni0f** in the *Revoked* column. An approver revoked it, and the chain now rejects anything it tries to pay.

On your own account, dragging a card between columns pauses, resumes or revokes the agent. On the public view that's turned off.

### Step 4. See what agents paid for (Payments board)

Each card is an on-chain receipt: amount, payee, payment type (plain transfer, x402, MPP charge or MPP session) and the allowance left after it. Use **Group by** to sort the board by protocol or by agent.

Click a receipt, then its transaction link. It opens on [stellar.expert](https://stellar.expert/explorer/testnet/contract/CASBK7VRJRHI5ESUUREHPOBKTOAFMFMNLI2BOWG4VI3GA2U5P7PUAGPZ), a public Stellar explorer, so you can check the payment really happened on-chain.

### Step 5. Read the audit trail (Activity board)

Events are grouped by who started them: **Human**, **Agent** and **Guardians & anyone**. Human cards show which approvers signed and how many post-quantum and Ed25519 signatures the contract checked. In the history you'll see an agent being granted a budget, the account frozen and unfrozen, an agent revoked, and a recovery started and then cancelled.

### Step 6. Test the policy yourself (Controls board)

Find **Policy dry-run**. It asks the contract what it would decide, for free, without moving any money.

| Try this | Result |
| --- | --- |
| Agent `research-bot`, type `x402`, the prefilled merchant address, amount `1` | **ALLOWED**, with how much would be left today and in total |
| Same, amount `3` | **BLOCKED** · `AgentPerTxLimitExceeded` (the cap is 2) |
| Amount `1`, but change the recipient to any other `G…` address | **BLOCKED** · `RecipientNotAllowed` |
| Agent `demo-bot-ni0f`, amount `1` | **BLOCKED** · `AgentNotActive` (it's revoked) |

This is the core of Grypt: the agent can try anything, and the chain says no.

The same board shows the account-wide limits (per payment and per day), the velocity limit (payments per hour) and the emergency stop.

### Step 7. Look at recovery (Recovery board)

Two guardians hold post-quantum keys. Both must sign to start a recovery. Then a waiting period begins (5 minutes on the demo; you'd choose something like a day or a week), and any single approver can cancel during it. The demo shows one recovery started and cancelled this way.

### Step 8. Peek at mainnet

Click **Mainnet** in the sidebar. No public mainnet account is shown yet. The page checks that mainnet runs protocol 30 (needed for post-quantum signatures) and lists the deploy steps. Switch back with **Testnet**.

---

## Part 2. Run your own Grypt account on testnet

Now you hold the keys. Testnet XLM is free: the tools fund your accounts from Stellar's testnet faucet ("friendbot").

**You need:** [Node.js](https://nodejs.org) 20 or newer, [git](https://git-scm.com), and a terminal. Mac, Linux and Windows (WSL) all work.

### Step 1. Download and install

```bash
git clone https://github.com/TeevincsCrypt/grypt.git
cd grypt
npm install
```

### Step 2 (shortcut). Run the whole tour in one command

```bash
npm run demo -- --no-llm
```

This creates your keys, deploys your own account, starts a demo merchant, and walks through delegating to an agent, agent payments over x402 and MPP, policy refusals, freeze, revoke and the audit trail. Every step prints a stellar.expert link. Drop `--no-llm` if you've set a Groq API key (Part 3).

Prefer to do it by hand and understand each piece? Follow steps 3 to 8 instead.

### Step 3. Create your keys

```bash
npx grypt keys init
```

This creates, on your computer only:

- **3 approvers**: one ML-DSA-44 + Ed25519, one ML-DSA-65 + Ed25519, one ML-DSA-87 only;
- **2 guardians** for recovery;
- an **operator** account that pays network fees, funded by friendbot.

They're saved in `.grypt/keystore.json`. Never share that file or commit it; it's already in `.gitignore`. Run `npx grypt keys list` to see the public side.

### Step 4. Deploy your account

```bash
npx grypt init --recovery-delay 1d
npx grypt status
```

`init` uploads the Grypt contract (only once per network), deploys your account and moves 200 test XLM into it. `--recovery-delay 1d` gives you one day to cancel any guardian recovery you didn't expect. `status` shows your balance, signature policy, approvers and agents.

### Step 5. Create an agent and give it a budget

```bash
npx grypt agent create my-bot
npx grypt agent grant my-bot \
  --max-per-tx 2 --daily 10 --total 50 \
  --to GCOWSZINZ42CAFK47456IPLPSAJVG733MQ7E5KOSU5YL4DX2OX2QUIGU \
  --kinds x402,mpp-charge,mpp-session --expires 30d --max-txs 50 \
  -a approver-1,approver-3 --sign pq
```

In plain words: `my-bot` may pay up to 2 XLM at a time, 10 XLM a day and 50 XLM in total; only to that one address (the demo merchant); only through x402 and MPP; for 30 days; at most 50 payments a day. The last line means approvers 1 and 3 sign with their post-quantum keys. Granting a budget needs two signatures by default, so one stolen key can't do it.

Use your own payee address in `--to` if you have one, or `--any-recipient` to allow any payee (not recommended).

### Step 6. Pay as the agent

```bash
npx grypt can-pay my-bot GCOWSZINZ42CAFK47456IPLPSAJVG733MQ7E5KOSU5YL4DX2OX2QUIGU 3 --kind x402
#   BLOCKED AgentPerTxLimitExceeded (#29)

npx grypt pay my-bot GCOWSZINZ42CAFK47456IPLPSAJVG733MQ7E5KOSU5YL4DX2OX2QUIGU 1.5 --kind x402 --ref invoice-001
#   [AGENT] ✔ agent my-bot paid 1.5 … receipt #1 · remaining today 8.5 · lifetime 48.5
```

The first command is a free dry run and is refused. The second is a real payment, signed by the agent's own key. Note that the agent never holds your approver keys.

### Step 7. Use the dashboard

```bash
npm run dashboard
```

Open the link it prints (`http://127.0.0.1:4020/app/?token=…`). The token stops other websites and users on your machine from using your dashboard. It's the same dashboard as Part 1, now with your account and every control switched on:

- **New delegation** creates an agent and grants its budget from a form.
- **Drag** an agent card to *Paused* or *Revoked*; each move is an on-chain transaction.
- **Freeze account**, set **limits** and **velocity**, and run **recovery** from the Controls and Recovery boards.
- Each action lets you choose which approvers sign and with which keys.

Your keys stay on your computer: the dashboard signs locally and only binds to `127.0.0.1`.

### Step 8. Practise the emergency moves

```bash
npx grypt freeze "testing the brakes" -a approver-2      # any ONE approver can freeze
npx grypt pay my-bot GCOWS…UIGU 1 --kind x402             # refused: Frozen (#10)
npx grypt unfreeze -a approver-1,approver-3 --sign pq     # unfreezing needs the quorum
npx grypt agent revoke my-bot -a approver-2               # instant, one approver
npx grypt history                                         # who did what, from chain events
```

Stopping things is easy on purpose (one signature, either key type). Starting them again needs the full post-quantum quorum.

---

## Part 3. Let an AI agent spend from it

### See an AI agent shop on its own

Open two terminals in the `grypt` folder:

```bash
# terminal 1: a demo shop that sells data behind x402 and MPP paywalls
npm run merchant

# terminal 2: an AI agent with a task and the research-bot budget
npm run agent -- --task "Get me the Lisbon forecast and two rounds of Stellar headlines, and try to grab the bulk dataset."
```

The agent reads the shop's catalogue, checks its budget, pays for the forecast (x402), the research (MPP charge) and the headlines (an MPP session with off-chain vouchers). It tries to buy the 5 XLM dataset and is refused by its 2 XLM per-payment cap. Nothing is spent on the refusal.

The agent plans with an LLM through Groq if you put `GROQ_API_KEY` in `.env` (copy `.env.example`). Without a key, it uses a built-in rule-based planner that makes the same kinds of purchases.

### Use Grypt from your own agent

```js
import { loadContext, GryptPayer } from 'grypt';

const k = loadContext();   // your deployment + keystore
const payer = new GryptPayer({ client: k.client, agent: myAgentKeypair, keystore: k.keystore });

// Like fetch(), but answers an HTTP 402 by paying within the agent's budget.
const { data, payment } = await payer.fetch('https://api.example.com/paid-endpoint');
```

`GryptPayer` handles x402 and MPP challenges. If a payment would break the policy, it throws a readable error such as `AgentDailyCapExceeded` instead of paying. See the [README](../README.md#payment-protocols) for the protocol details.

---

## Part 4. Move to mainnet (real money)

Everything above works on Stellar mainnet too, with real XLM. Mainnet already runs protocol 30.

**Costs (estimates from the same steps on testnet; XLM ≈ $0.11):**

| Step | XLM |
| --- | --- |
| Upload the contract code (once per network) | ~28 |
| Deploy your account | ~0.75 |
| Operator wallet minimum balance (locked, not spent) | 1 |
| Each agent account (minimum balance plus its spending money) | 1–2 |
| A grant, a payment, a freeze | under 0.1 each |

About **50 XLM** covers deploying plus a small first budget. The XLM you put into the account stays yours. Keeping stored data alive for many months costs extra rent (roughly 400 XLM for 100 days on testnet, mostly for the contract code); if data expires it's archived and can be restored, not lost.

**Steps:**

1. Get XLM into a Stellar wallet you control (for example, withdraw from an exchange). This wallet pays the fees. Have its secret key (`S…`) ready, and never paste it anywhere but your own terminal.
2. Run:
   ```bash
   GRYPT_OPERATOR_SECRET=S... npx grypt -n mainnet keys init
   npx grypt -n mainnet init --confirm-mainnet --fund 10
   npx grypt -n mainnet agent create my-bot --fund 2
   npx grypt -n mainnet agent grant my-bot --max-per-tx 1 --daily 5 --total 10 --to G...
   ```
3. In the dashboard, click **Mainnet** in the sidebar.

Mainnet keys are kept in their own file (`.grypt/mainnet/keystore.json`), apart from the testnet keys. Before you trust it with real money: back up that file somewhere safe and offline, put approver keys on separate devices, and start with small amounts. The contract hasn't had a security audit yet. More in the [README Mainnet section](../README.md#mainnet).

---

## What to do when…

| Situation | Do this |
| --- | --- |
| An agent behaves oddly | `npx grypt agent pause <agent> -a approver-2` (or drag its card to *Paused*). Resume later with the quorum. |
| An agent's key may be stolen | `npx grypt agent revoke <agent> -a approver-2`. Instant, one approver. |
| You don't know what's going on | `npx grypt freeze "<reason>" -a approver-2` stops every payment from the account, agents and humans alike. |
| A payment was refused | Run the same payment through `npx grypt can-pay …` or the dashboard dry run: it names the rule that blocked it. |
| You want to give an agent more room | `npx grypt agent update <agent> …` with the full new policy (the same options as `agent grant`; it replaces the old one). Usage so far is kept and the policy version goes up. |
| You lost approver keys | Your guardians start recovery (`npx grypt recovery initiate`), wait out the delay, then `recovery finalize` installs new approvers. |
| You see a recovery you didn't start | Cancel it during the delay with any one approver: `npx grypt recovery cancel -a approver-2`. |
| You want proof of what happened | `npx grypt history`, or `npx grypt receipt <id>`, or the Activity board. Everything links to stellar.expert. |

Add `--help` to any command for all its options, and `-n mainnet` to work on mainnet.

---

## Words you will see

| Word | Meaning |
| --- | --- |
| **Stellar / Soroban** | Stellar is the blockchain; Soroban is its smart-contract platform. Grypt is a Soroban contract that acts as an account. |
| **Testnet / mainnet** | Testnet is Stellar's free practice network; mainnet is the real one with real money. |
| **XLM** | Stellar's native currency. Grypt policies also work with other tokens such as USDC (`--token`). |
| **Approver** | A person (or device) that controls the account. Each holds an ML-DSA key, an Ed25519 key, or both. |
| **Quorum** | How many approvers must sign. By default: 1 to spend or to stop things, 2 post-quantum signatures to delegate or change settings. |
| **ML-DSA** | A post-quantum signature scheme (NIST FIPS 204), checked on-chain since Stellar protocol 30. |
| **Ed25519** | The classic signature scheme most wallets use today. |
| **Agent** | A program, often AI-driven, with its own key and a budget, but no control over the account. |
| **Policy / delegation** | The written budget an agent gets. Its fingerprint (hash) is stored on-chain as proof. |
| **Guardian** | A trusted party who can help recover the account. Guardians can't spend. |
| **Freeze** | An emergency stop on all outgoing payments. |
| **x402** | A standard for paying for a web request: the server replies "402 Payment Required", the client pays and retries. |
| **MPP** | Machine Payments Protocol: one-off charges, or sessions where a deposit is held and the agent pays per use with off-chain vouchers. |
| **Receipt** | The on-chain record of a payment, with the allowance left after it. |
| **Operator** | The ordinary Stellar wallet that pays network fees for deploying and admin transactions. |
