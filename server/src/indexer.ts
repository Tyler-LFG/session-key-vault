import { sessionVaultAbi } from "@vault/contracts";
import { BlockNotFoundError, parseEventLogs, type Block, type Log } from "viem";
import type { Chain, Vault } from "./chain.ts";
import type { Db, Queryable } from "./db.ts";

type Tip = { number: number; hash: string };

export type IndexerOptions = {
  startBlock: number;
  /** The most blocks to ask for in one request when far behind. RPC providers have different limits. */
  logRange?: number;
  onRollback?: (block: Tip) => void;
};

/** Blocks closer than this to the head are always added one at a time. */
export const NEAR_HEAD = 64;

/**
 * Follows the chain one block at a time. Each step either adds the next block, removes the newest block
 * because the chain no longer contains it, or finds nothing to do. When it is far behind, it reads many
 * blocks at once until it gets near the head.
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
    let nearHead = false;
    while (!signal?.aborted) {
      const result = await this.step();
      if (result === "idle") return;
      // Only look for the head after adding a block, so that polling an idle chain costs nothing extra.
      if (result === "removed") nearHead = false;
      else if (!nearHead) nearHead = await this.#catchUp(signal);
    }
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
    await this.#add(tip, [{ block: next, logs }]);
    return "added";
  }

  /** Adds old blocks in ranges. Returns false if the chain changed on the way, and `step` has to look first. */
  async #catchUp(signal?: AbortSignal): Promise<boolean> {
    const last = Number(await this.#chain.client.getBlockNumber()) - NEAR_HEAD;
    while (!signal?.aborted) {
      const tip = await this.tip();
      if (!tip) return false;
      const end = Math.min(tip.number + (this.#options.logRange ?? 1000), last);
      if (end <= tip.number + 1) return true;
      if (!(await this.#addRange(tip, end))) return false;
    }
    return true;
  }

  /**
   * Adds everything up to `end` in one transaction. Only blocks with events get a row, and the last one, which
   * becomes the new tip. If a reorg ever reaches this far back, removing rows leads to an older block that is
   * still on the chain, and indexing continues from there.
   */
  async #addRange(tip: Tip, end: number): Promise<boolean> {
    // Logs for a range can't be requested by hash. Seeing the same last block before and after, and our own tip
    // in between, means that the logs belong to the chain that connects the two.
    const last = await this.#block(end);
    if (!last || (await this.#block(tip.number))?.hash !== tip.hash) return false;
    const logs = await this.#chain.client.getLogs({
      address: this.#vault.address,
      fromBlock: BigInt(tip.number + 1),
      toBlock: BigInt(end),
    });

    const byBlock = new Map<number, Log[]>();
    for (const log of logs) {
      const number = Number(log.blockNumber);
      byBlock.set(number, [...(byBlock.get(number) ?? []), log]);
    }
    const found: { block: Block; logs: Log[] }[] = [];
    for (const [number, logs] of byBlock) {
      const block = number === end ? last : await this.#block(number);
      if (!block || logs.some((log) => log.blockHash !== block.hash)) return false;
      found.push({ block, logs });
    }
    if (!byBlock.has(end)) found.push({ block: last, logs: [] });

    if ((await this.#block(end))?.hash !== last.hash) return false;
    await this.#add(tip, found);
    return true;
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

  /** Writes the blocks and everything in them, or nothing at all. */
  async #add(expectedTip: Tip | null, blocks: { block: Block; logs: Log[] }[]): Promise<void> {
    await this.#db.transaction(async (tx) => {
      // If another process is indexing into the same database, only one of us may extend the tip.
      await tx.query("select pg_advisory_xact_lock(7310)");
      if ((await this.tip(tx))?.hash !== expectedTip?.hash) throw new Error("another indexer moved the tip");

      for (const { block, logs } of blocks) await this.#write(tx, block, logs);
    });
  }

  async #write(tx: Queryable, block: Block, logs: Log[]): Promise<void> {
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
  }
}
