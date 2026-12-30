import type { LocalAccount } from "viem";
import { createApi } from "./api.ts";
import type { Chain, Vault } from "./chain.ts";
import type { Db } from "./db.ts";
import { registerDevTools } from "./dev-tools.ts";
import { Indexer } from "./indexer.ts";
import { Relayer, type RelayerOptions } from "./relayer.ts";

export type ServerOptions = {
  db: Db;
  chain: Chain;
  vault: Vault;
  /** They take turns paying for gas. One is enough. */
  relayerAccounts: LocalAccount[];
  startBlock: number;
  confirmations: number;
  logRange?: number;
  pollMs: number;
  devTools?: boolean;
  rateLimit?: number;
  trustProxy?: string;
  relayer?: RelayerOptions;
  logLevel?: string;
};

/** Wires the parts together. One loop does all the chain work, so indexing and relaying never overlap. */
export function createServer(o: ServerOptions) {
  const relayer = new Relayer(o.db, o.chain, o.vault, o.relayerAccounts, {
    onAccountError: (address, error) => app.log.error({ err: error, address }, "a relayer account has a problem"),
    ...o.relayer,
  });
  let nudge = () => {};
  const app = createApi({
    db: o.db,
    chain: o.chain,
    vault: o.vault,
    relayer,
    confirmations: o.confirmations,
    wake: () => nudge(),
    devTools: o.devTools ?? false,
    rateLimit: o.rateLimit,
    trustProxy: o.trustProxy,
    logLevel: o.logLevel,
  });
  const indexer = new Indexer(o.db, o.chain, o.vault, {
    startBlock: o.startBlock,
    logRange: o.logRange,
    onRollback: (block) => app.log.info({ block: block.number, hash: block.hash }, "block replaced, rolled back"),
  });
  if (o.devTools) registerDevTools(app, o.chain, o.relayerAccounts.map((a) => a.address));

  const stopping = new AbortController();
  const loop = async () => {
    let failures = 0;
    while (!stopping.signal.aborted) {
      try {
        await indexer.sync(stopping.signal);
        await relayer.tick();
        failures = 0;
      } catch (error) {
        failures++;
        app.log.error(error, "chain loop failed, will retry");
      }
      const wait = Math.min(o.pollMs * 2 ** failures, 30_000);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        nudge = () => (clearTimeout(timer), resolve());
      });
    }
  };

  let running: Promise<void> | undefined;
  return {
    app,
    start() {
      running = loop();
    },
    async stop() {
      stopping.abort();
      nudge();
      await running;
      await app.close();
      await o.db.close();
    },
  };
}
