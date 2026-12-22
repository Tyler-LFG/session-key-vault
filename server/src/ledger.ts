import type { Queryable } from "./db.ts";

export type HistoryItem = {
  kind: "deposit" | "withdraw" | "spend" | "revoke" | "revoke_all";
  /** Signed change to this account's balance, in the token's smallest unit. */
  amount: string;
  orderId: string | null;
  article: string | null;
  txHash: string;
  block: number;
  confirmations: number;
  cursor: string;
};

const tipNumber = "(select max(number) from blocks)";

export async function balanceOf(db: Queryable, account: string, confirmations = 1): Promise<string> {
  const [row] = await db.query<{ balance: string }>(
    `select coalesce(sum(amount), 0)::text as balance from entries
     where account = $1 and block_number <= ${tipNumber} - $2::bigint + 1`,
    [account.toLowerCase(), confirmations],
  );
  return row!.balance;
}

export async function totalBalances(db: Queryable, upToBlock: number): Promise<string> {
  const [row] = await db.query<{ total: string }>(
    "select coalesce(sum(amount), 0)::text as total from entries where block_number <= $1",
    [upToBlock],
  );
  return row!.total;
}

/** Newest first. `cursor` is the last item already seen, so new blocks never shift a page. */
export async function historyOf(
  db: Queryable,
  account: string,
  { limit = 20, cursor }: { limit?: number; cursor?: { block: number; logIndex: number } } = {},
): Promise<HistoryItem[]> {
  const rows = await db.query<Record<string, string | number | null>>(
    `select e.kind, coalesce(n.amount, 0)::text as amount, e.order_id, o.article, e.tx_hash,
            e.block_number, e.log_index, ${tipNumber} - e.block_number + 1 as confirmations
     from events e
     left join entries n on n.block_number = e.block_number and n.log_index = e.log_index and n.account = $1
     left join orders o on o.id = e.order_id
     where (e.account = $1 or e.payee = $1)
       and ($2::bigint is null or (e.block_number, e.log_index) < ($2::bigint, $3::integer))
     order by e.block_number desc, e.log_index desc
     limit $4`,
    [account.toLowerCase(), cursor?.block ?? null, cursor?.logIndex ?? null, limit],
  );
  return rows.map((r) => ({
    kind: r.kind as HistoryItem["kind"],
    amount: String(r.amount),
    orderId: r.order_id as string | null,
    article: r.article as string | null,
    txHash: String(r.tx_hash),
    block: Number(r.block_number),
    confirmations: Number(r.confirmations),
    cursor: `${r.block_number}-${r.log_index}`,
  }));
}

/**
 * How many blocks deep the payment for an order is, or 0 if the chain has no matching payment. The payer,
 * payee and amount must all match: the order id alone proves nothing, because anyone can put it in an event.
 */
export async function paymentDepth(
  db: Queryable,
  order: { id: string; owner: string; payee: string; price: string },
): Promise<{ confirmations: number; txHash: string | null }> {
  const [row] = await db.query<{ confirmations: string | number; tx_hash: string }>(
    `select ${tipNumber} - block_number + 1 as confirmations, tx_hash from events
     where kind = 'spend' and order_id = $1 and account = $2 and payee = $3 and amount = $4::numeric`,
    [order.id, order.owner.toLowerCase(), order.payee.toLowerCase(), order.price],
  );
  return row ? { confirmations: Number(row.confirmations), txHash: row.tx_hash } : { confirmations: 0, txHash: null };
}
