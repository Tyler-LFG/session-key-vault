import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export interface Queryable {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Row[]>;
}

export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Balances are never stored. They are the sum of `entries`, and every entry hangs off the block it came
 * from, so removing an orphaned block removes its effect on every balance in the same statement.
 */
const SCHEMA = `
create table if not exists blocks (
  number      bigint primary key,
  hash        text not null unique,
  parent_hash text not null
);

create table if not exists events (
  block_number bigint not null references blocks (number) on delete cascade,
  log_index    integer not null,
  tx_hash      text not null,
  kind         text not null check (kind in ('deposit', 'withdraw', 'spend', 'revoke', 'revoke_all')),
  account      text not null,
  payee        text,
  grant_id     text,
  order_id     text,
  amount       numeric(78, 0),
  primary key (block_number, log_index)
);
create index if not exists events_by_order on events (order_id) where kind = 'spend';

create table if not exists entries (
  block_number bigint not null,
  log_index    integer not null,
  account      text not null,
  amount       numeric(78, 0) not null,
  primary key (block_number, log_index, account),
  foreign key (block_number, log_index) references events (block_number, log_index) on delete cascade
);
create index if not exists entries_by_account on entries (account, block_number desc, log_index desc);

create table if not exists orders (
  id         text primary key,
  article    text not null,
  price      numeric(78, 0) not null,
  token_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists payments (
  order_id   text primary key references orders (id),
  owner      text not null,
  calldata   text not null,
  status     text not null check (status in ('queued', 'sent', 'failed')),
  attempts   integer not null default 0,
  nonce      bigint,
  raw_tx     text,
  tx_hash    text,
  error      text,
  created_at timestamptz not null default now()
);
-- Added later, so that a database made by an earlier version gets them too.
alter table payments add column if not exists sent_block bigint not null default 0;
alter table payments add column if not exists replaced text[] not null default '{}';
alter table payments add column if not exists relayer text;
create index if not exists payments_by_status on payments (status, created_at);
`;

export async function openDb(url?: string): Promise<Db> {
  const db = url ? postgres(url) : embedded();
  for (const statement of SCHEMA.split(";\n").filter((s) => s.trim())) await db.query(statement);
  return db;
}

/** Postgres compiled to WebAssembly, in memory. Enough for local runs, with nothing to install. */
function embedded(): Db {
  const lite = new PGlite();
  const wrap = (q: Pick<PGlite, "query">): Queryable => ({
    query: async <Row>(sql: string, params?: unknown[]) => (await q.query<Row>(sql, params)).rows,
  });
  return {
    ...wrap(lite),
    transaction: (fn) => lite.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
    close: () => lite.close(),
  };
}

function postgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const wrap = (q: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <Row>(sql: string, params?: unknown[]) => (await q.query(sql, params)).rows as Row[],
  });
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn(wrap(client));
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
