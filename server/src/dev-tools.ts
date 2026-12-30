import type { FastifyInstance } from "fastify";
import { isAddressEqual, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Chain } from "./chain.ts";

/** Local chains only: replaces the newest blocks so that you can watch the ledger cope. */
export function registerDevTools(app: FastifyInstance, { client }: Chain, relayers: Address[]): void {
  const rpc = (method: string, params: unknown[]) =>
    (client.request as (r: { method: string; params: unknown[] }) => Promise<unknown>)({ method, params });

  app.post("/dev/reorg", async (request) => {
    const { depth } = z.object({ depth: z.number().int().min(1).max(20).default(4) }).parse(request.body ?? {});
    const tip = await client.getBlockNumber();
    const blocks = Math.min(depth, Number(tip) - 1);

    // On a real network, transactions from a replaced block go back to waiting. Anvil forgets them, so
    // hand them back ourselves. The relayer's own are left out on purpose: resending those is its job.
    const orphaned: Hex[] = [];
    for (let n = tip - BigInt(blocks) + 1n; n <= tip; n++) {
      const block = await client.getBlock({ blockNumber: n, includeTransactions: true });
      for (const tx of block.transactions) {
        if (relayers.some((r) => isAddressEqual(tx.from, r))) continue;
        orphaned.push((await rpc("eth_getRawTransactionByHash", [tx.hash])) as Hex);
      }
    }
    await rpc("anvil_reorg", [blocks, []]);
    setTimeout(() => {
      void (async () => {
        for (const raw of orphaned) await client.sendRawTransaction({ serializedTransaction: raw });
      })().catch((error) => app.log.error(error, "could not return transactions after the reorg"));
    }, 2_000);
    return { replacedBlocks: blocks };
  });
}
