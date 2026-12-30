# Design

What each part guarantees, and what happens when something goes wrong. For an overview and how to run it, see the
[README](README.md).

## The contract

`SessionVault` holds balances in one ERC-20, fixed at deployment. It has no admin, no upgrade path and no pause, so
nobody can move or freeze someone else's money. The cost is that a bug can't be patched: the only fix is a new vault
that people move to themselves.

The owner's wallet signs a `Grant`:

| Field | Meaning |
|---|---|
| `owner`, `key` | Who gives permission, and to which session key |
| `payee` | The only account the key can pay |
| `maxPerSpend`, `maxTotal` | Limits per payment and overall |
| `expiresAt` | When it stops working |
| `epoch` | The owner's current epoch. Raising it cancels every earlier grant |

The session key signs a `Spend` for each payment: `grantId`, `orderId`, `amount`, `deadline`. Both use EIP-712, so a
signature only works on one chain and one vault.

| Function | Who calls it | Notes |
|---|---|---|
| `deposit`, `withdraw` | Anyone, for themselves | Withdrawing never depends on the server |
| `spend` | Anyone, on the owner's behalf | Moves money between two balances in the vault |
| `revoke` | The owner | Also works on a grant that has never been used |
| `revokeAll` | The owner | For when you no longer have a copy of the grant |

**An order is charged once.** Payments are recorded by owner, payee and order id. A retry, a duplicate, or a second
grant for the same order all fail with `OrderAlreadyPaid`.

**Smart-contract wallets** sign through ERC-1271. The owner's signature is only checked the first time a grant is used.
If the wallet changes hands later, its grants stay valid until `revokeAll`.

## The indexer

It handles one block at a time. Before adding a block it checks that the newest block it has is still on the chain and
is the new block's parent. If not, it removes its newest block and looks again.

- A block and everything in it are written in one database transaction, so a crash leaves nothing half done.
- Logs are requested by block hash. Requesting by number could return logs from a different block at the same height.
- Balances are never stored. They are the sum of `entries`, and entries are deleted with their block.
- A lock in the database means that two indexers can run by accident without counting anything twice.

**Catching up.** When it is more than 64 blocks behind the head, it asks for the logs of up to 1,000 blocks at once
(`LOG_RANGE`; some RPC providers allow fewer). The last 64 blocks are still read one at a time.

- Logs for a range can't be requested by hash. So it reads the last block of the range before and after the logs, and
  checks the hash of every block that has events. If anything changed in between, the range is thrown away.
- A range is one database transaction, like a block. Only blocks with events and the last block of the range get a row.
- If a reorg does reach a range, it removes rows until it finds a block that is still on the chain, and reads on from
  there.

Requests to index 10,003 blocks on a local chain, 20 of them with a deposit. All three produce the same ledger:

| | Requests |
|---|---|
| One block at a time | 30,010 |
| `LOG_RANGE=100` | 617 |
| `LOG_RANGE=1000` | 257, of which about 190 are for the last 64 blocks |

`GET /health` compares the sum of the ledger with the contract's own total at the same block, and returns 503 if they
differ.

## The relayer

It submits payments and pays the gas. Before accepting one it simulates the call, so a payment that the vault would
refuse costs nothing.

- The signed transaction is saved before it is sent. After a crash, the same transaction is sent again. If the
  network has become more expensive in the meantime, it is sent with a higher fee and the same nonce, see below.
- A transaction that a reorg removed is sent again. If its nonce can't be used any more, the payment is signed again as
  a new transaction. That is safe because the contract charges an order once.
- If a reorg also removed the deposit that a payment draws on, the payment waits for the deposit to come back, until its
  deadline.
- Success is decided by the `Spent` event, not by the relayer's own transaction, because someone else can submit the
  same payment first. Our own transaction is still sent in that case. It fails, but it uses up its nonce, and until
  then nothing after it could be mined.

**Transactions that get stuck.** Transactions are mined in nonce order, so one that offers too little holds up all the
later ones. If the first in line hasn't been mined after 5 blocks (`STUCK_AFTER`), it is replaced by one with the same
nonce that pays at least 12.5% more. Nodes refuse a replacement that raises the price by less than 10%.

- Only one transaction can use a nonce, so either the old or the new one is mined, never both.
- The old one can still win. Its hash is kept, so when it is mined the relayer knows it as its own.
- The fee only goes up if that can help: the transaction is waiting in the network, or the network now asks for more than
  it offers. If a node refused it for another reason, such as an empty account, the same one is sent again. Otherwise
  the fee would climb to the limit without anything having been sent.
- If the account can't pay for a higher fee, the server logs an error and leaves the transaction as it is.
- Only the first in line is replaced. The ones behind it may be fine and just waiting.
- It never offers more than 100 gwei (`MAX_FEE_GWEI`). While the network asks for more, new payments wait in the queue
  until their deadline, and a transaction that is already out stays as it is.

**Several accounts.** `RELAYER_PRIVATE_KEY` takes one key, or several separated by commas. Every account has its own
nonces, so a stuck transaction only holds up the payments behind it on the same account.

- A new payment goes to the account with the fewest transactions waiting, out of those that can pay for it. What an
  account can pay is its balance, minus the most that its waiting transactions could cost.
- If the node refuses what one account sends, the error is logged and the others carry on. Payments already signed by
  that account stay with it, and it gets no new ones until the problem is gone.
- If no account can pay for gas, payments wait in the queue until their deadline, and the server logs an error.
- When a key is removed, the transactions it signed are still sent. They can't be given a higher fee any more, so after
  `STUCK_AFTER` blocks another account takes over the payment. If both transactions are mined, the second one fails.
- All accounts are used by one process. Two servers with the same keys would still get in each other's way.

## The API

| Endpoint | What it does |
|---|---|
| `POST /orders` | Creates an order. Returns its id, price and a reading token |
| `POST /orders/:id/pay` | Submits a signed payment. Sending it again returns the same result |
| `GET /orders/:id` | Status. With the token, and once confirmed, also the article |
| `GET /accounts/:address` | Balance, and how much of it is confirmed |
| `GET /accounts/:address/history` | Entries, newest first, with a cursor |
| `GET /health` | Indexing progress, and whether the ledger matches the chain |

**Limits.** One visitor can send 30 orders and 30 payments a minute (`RATE_LIMIT`). After that the answer is 429, with
`Retry-After` saying how many seconds to wait. A refused request isn't counted against them.

- A visitor is an IPv4 address, or a /64 of IPv6 addresses.
- The counts are in memory. A restart forgets them, and a second server would count separately.
- This stops one visitor from filling the database or keeping the RPC busy. It doesn't stop an attack from many addresses.

**Behind a reverse proxy** every request seems to come from the proxy, so all visitors would share one limit. Set
`TRUST_PROXY` to the address of everything in between, the web app included, such as `TRUST_PROXY=127.0.0.1,10.0.0.0/8`.
The visitor is then the last address in `X-Forwarded-For` that isn't one of them. Addresses further left are ignored,
because the visitor can write anything there.

The web app passes `X-Forwarded-For` on as it received it. So the proxy in front of it has to add the visitor's
address, as nginx does with `$proxy_add_x_forwarded_for`. If visitors reach the web app directly, leave `TRUST_PROXY`
unset, or they can invent an address and avoid the limit.

Order ids are public once they are on the chain, so an id alone doesn't unlock anything. The server stores only a hash
of the token. Amounts are strings of whole token units.

## The web app

- The session key is in `sessionStorage`: it survives a reload and is gone when the tab closes. Any script that runs on
  the page could read it, which is why the limits are enforced by the contract and not by the page.
- An order is saved before it is paid. Trying again after an error pays the same order.
- The demo wallet asks for approval like a real one. It uses a public test key, so it only works on a local chain.

## When things go wrong

| What happens | Result |
|---|---|
| The session key is stolen | The thief can send what is left of the limit to the chosen payee, and nothing else. The owner can revoke it |
| The server is malicious | It can't forge a payment. It can delay one, which is why payments have a deadline |
| The server is down | Withdrawing and revoking still work, directly on the contract |
| The buyer withdraws before paying | The payment fails and the article stays closed |
| The buyer pays too little for an order, directly on the contract | The order can't be used, and the article stays closed |
| One relayer account runs out of money for gas | New payments go through the other accounts, if there are any |
| Gas gets more expensive after a payment was sent | It is sent again with a higher fee, up to a limit |
| A reorg goes deeper than the confirmations we wait for | The payment is sent again. If that fails, the shop has given away an article |
| A payment and a cancellation are sent at the same time | Whichever is mined first counts |

## Left out

- An audit, and deployment to a public network.
- More than one token, fees, refunds, and tokens that take a cut of transfers.
- Running more than one relayer process.
- Limits on reading, and protection against a flood of requests from many addresses.
