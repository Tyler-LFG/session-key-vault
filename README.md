# Session-key vault

**English** | [简体中文](README.zh-CN.md)

Sign once with your wallet, then make small payments without being asked again. A temporary key in the browser
does the paying, and a contract makes sure it can't do much else.

This is a complete, working example: the contract, a server that indexes the chain and pays the gas, and a web app
that sells three short articles for $0.05 each.

![An orange punch card with one of five holes punched, next to an open article](docs/card.png)

> [!WARNING]
> This code hasn't been audited and isn't deployed anywhere. Don't put real money in it.

## Run it

You need [Foundry](https://getfoundry.sh) and [pnpm](https://pnpm.io/installation). pnpm downloads the right Node.js
version for this project by itself, and the database is built in.

```bash
git clone https://github.com/Tyler-LFG/session-key-vault.git
```
```bash
cd session-key-vault && pnpm install
```
```bash
pnpm dev
```

Then open http://localhost:3000 and choose **Use the demo wallet**. It has test money and nothing to install.

Things to try:

1. Add $1.00, sign a card, and open an article. The wallet asks you three times to set up, and not at all to pay.
2. Right after paying, press **Replace the last blocks**. The payment leaves the ledger and the punch comes off the
   card. A few seconds later both are back, in a different block, and you were charged once.
3. Cancel the card, then withdraw. Both go straight from your wallet to the contract, not through the server.

## How a payment works

```mermaid
sequenceDiagram
  participant B as Browser (session key)
  participant S as Server
  participant V as Vault contract
  Note over B: The wallet signs a grant, once. Free, off-chain.
  B->>S: Order an article
  S-->>B: Order id, price, reading token
  B->>S: Payment signed by the session key
  S->>V: spend(...), and the server pays the gas
  V-->>S: Spent event
  S-->>B: The article, after enough confirmations
```

The grant says who the key may pay, how much at a time, how much in total and until when. The contract checks all of
it on every payment. If someone steals the key, the most they can do is send the rest of the limit to the shop you
already chose.

## What was hard

**Charging once.** Requests get retried, transactions get lost, and anyone who sees a signed payment can submit it
first. The contract records each order as paid, so doing any of this twice is harmless. The server never trusts its
own transaction either: an order is paid when a `Spent` event with the right buyer, seller, amount and order id is on
the chain, whoever sent it.

**Blocks that get replaced.** The server stores no balances. It stores entries that belong to a block, and a balance is
their sum. When a block turns out to be gone, deleting it deletes its entries, and every balance is right again.
There is no undo code to get wrong.

**Crashing halfway.** The relayer saves a signed transaction before sending it. After a crash it sends the same one
again instead of making another. If a transaction can never be mined, the payment does get a new one, and the contract
still charges the order once.

**Getting stuck.** Transactions are mined in order, so one that pays too little for gas holds up every payment after
it. The relayer replaces it with one that pays more. The old one can still be mined first, so the server keeps track of
both. With several accounts paying for gas, a stuck transaction only holds up its own account.

[DESIGN.md](DESIGN.md) has the rest: what each part guarantees, what happens when things go wrong, and what was left
out.

## Tests

| | What they check | Run |
|---|---|---|
| Contract | Unit and fuzz tests, plus four invariants over random sequences of calls | `pnpm test:contracts` |
| Server | Replaced blocks, crashes, stuck transactions, several gas accounts, double payments and front-running, against a real local chain | `pnpm test:server` |
| Browser | Pay, cancel, withdraw, and replace blocks in the middle | `pnpm test:e2e` |

The browser tests need a browser. Either run `pnpm --filter @vault/web exec playwright install chromium` first, or use
the Chrome you have with `PW_CHANNEL=chrome pnpm test:e2e`.

The server tests use the built-in database. Set `TEST_DATABASE_URL` to run them on your own PostgreSQL. Each test
creates its own schema there and leaves it behind.

## Where things are

| | |
|---|---|
| [`contracts/`](contracts) | `SessionVault.sol`, its tests, and the TypeScript types generated from it |
| [`server/`](server) | Indexer, relayer and API. TypeScript, Fastify, PostgreSQL |
| [`web/`](web) | The shop. Next.js, React, wagmi, viem |
| [`scripts/dev.ts`](scripts/dev.ts) | Starts a local chain, deploys, and runs the rest |

If a port is taken, choose another: `WEB_PORT=3100 API_PORT=4100 RPC_PORT=8600 pnpm dev`.

The keys in this repository are the public test keys that every local chain uses. Never send real money to them.

## License

[MIT](LICENSE)
