import { sessionVaultAbi } from "@vault/contracts";
import { BlockNotFoundError, parseEventLogs, type Block, type Log } from "viem";
import type { Chain, Vault } from "./chain.ts";
import type { Db, Queryable } from "./db.ts";

type Tip = { number: number; hash: string };

export type IndexerOptions = { startBlock: number; onRollback?: (block: Tip) => void };

/**
 * Follows the chain one block at a time. Each step either adds the next block, removes the newest block
 * because the chain no longer contains it, or finds nothing to do.
 */
export class Indexer {
  readonly #db: Db;
  readonly #chain: Chain;
  readonly #vault: Vault;
  readonly #options: IndexerOptions;

  constructor(db: Db, chain: Chain, vault: Vault, options: IndexerOptions) {
    this.#db = db;
    this.#chain = chain;
    this.#vault = vault;
    this.#options = options;
  }

  async tip(db: Queryable = this.#db): Promise<Tip | null> {
    const [row] = await db.query<{ number: string | number; hash: string }>(
      "select number, hash from blocks order by number desc limit 1",
    );
    return row ? { number: Number(row.number), hash: row.hash } : null;
  }

  /** Runs until the database matches the chain. */
  async sync(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted && (await this.step()) !== "idle");
  }

  async step(): Promise<"added" | "removed" | "idle"> {
    const tip = await this.tip();

    // The chain can replace our newest block with another at the same height, or get shorter, so check it
    // every time instead of waiting for a child with the wrong parent.
    if (tip && (await this.#block(tip.number))?.hash !== tip.hash) return this.#remove(tip);

    const next = await this.#block(tip ? tip.number + 1 : this.#options.startBlock);
    if (!next?.hash || next.number === null) return "idle";
    if (tip && next.parentHash !== tip.hash) return this.#remove(tip);

    // Asking by block hash means the node cannot answer with logs from a competing block.
    const logs = await this.#chain.client.getLogs({ address: this.#vault.address, blockHash: next.hash });
    await this.#add(tip, next, logs);
    return "added";
  }

  async #block(number: number): Promise<Block | null> {
    try {
      return await this.#chain.client.getBlock({ blockNumber: BigInt(number) });
    } catch (error) {
      if (error instanceof BlockNotFoundError) return null;
      throw error;
    }
  }

  async #remove(tip: Tip): Promise<"removed"> {
    await this.#db.query("delete from blocks where number = $1 and hash = $2", [tip.number, tip.hash]);
    this.#options.onRollback?.(tip);
    return "removed";
  }

  /** Writes a block and everything in it, or nothing at all. */
  async #add(expectedTip: Tip | null, block: Block, logs: Log[]): Promise<void> {
    await this.#db.transaction(async (tx) => {
      // If another process is indexing into the same database, only one of us may extend the tip.
      await tx.query("select pg_advisory_xact_lock(7310)");
      if ((await this.tip(tx))?.hash !== expectedTip?.hash) throw new Error("another indexer moved the tip");

      await tx.query("insert into blocks (number, hash, parent_hash) values ($1, $2, $3)", [
        Number(block.number),
        block.hash,
        block.parentHash,
      ]);
      for (const event of parseEventLogs({ abi: sessionVaultAbi, logs })) {
        const at = [Number(block.number), event.logIndex];
        const record = async (
          kind: string,
          account: string,
          more: { payee?: string; grantId?: string; orderId?: string; amount?: bigint } = {},
        ) => {
          await tx.query(
            `insert into events (block_number, log_index, tx_hash, kind, account, payee, grant_id, order_id, amount)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              ...at,
              event.transactionHash,
              kind,
              account.toLowerCase(),
              more.payee?.toLowerCase() ?? null,
              more.grantId ?? null,
              more.orderId ?? null,
              more.amount?.toString() ?? null,
            ],
          );
        };
        const move = (account: string, amount: bigint) =>
          tx.query("insert into entries (block_number, log_index, account, amount) values ($1, $2, $3, $4)", [
            ...at,
            account.toLowerCase(),
            amount.toString(),
          ]);

        switch (event.eventName) {
          case "Deposited":
            await record("deposit", event.args.account, { amount: event.args.amount });
            await move(event.args.account, event.args.amount);
            break;
          case "Withdrawn":
            await record("withdraw", event.args.account, { amount: event.args.amount });
            await move(event.args.account, -event.args.amount);
            break;
          case "Spent": {
            const { owner, payee, amount, grantId, orderId } = event.args;
            await record("spend", owner, { payee, grantId, orderId, amount });
            await move(owner, -amount);
            await move(payee, amount);
            break;
          }
          case "GrantRevoked":
            await record("revoke", event.args.owner, { grantId: event.args.grantId });
            break;
          case "AllGrantsRevoked":
            await record("revoke_all", event.args.owner);
            break;
        }
      }
    });
  }
}
