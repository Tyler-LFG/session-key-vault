import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import {
  grantIdOf,
  sessionVaultAbi,
  testUsdcAbi,
  vaultDomain,
  vaultTypes,
  type Grant,
  type Spend,
} from "@vault/contracts";
import { deployLocal, localAccounts, startAnvil } from "@vault/contracts/local";
import pg from "pg";
import { parseGwei, type Hex, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { connect } from "../src/chain.ts";
import { openDb } from "../src/db.ts";
import { Indexer } from "../src/indexer.ts";
import { Relayer } from "../src/relayer.ts";

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** In-memory by default. With TEST_DATABASE_URL, a fresh schema on that Postgres server. */
export async function testDb() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return openDb();
  const schema = `test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client(url);
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const scoped = new URL(url);
  scoped.searchParams.set("options", `-csearch_path=${schema}`);
  return openDb(scoped.toString());
}

export type World = Awaited<ReturnType<typeof createWorld>>;

/** A fresh chain, vault and database. Blocks are only mined when a transaction arrives or `mine` is called. */
export async function createWorld() {
  const anvil = await startAnvil({ port: await freePort() });
  const { client } = anvil;
  const deployed = await deployLocal(anvil.rpcUrl);
  const db = await testDb();
  const chain = connect(anvil.rpcUrl, 31337);
  const vault = { address: deployed.vault, token: deployed.token, payee: localAccounts.payee.address };
  const indexer = new Indexer(db, chain, vault, { startBlock: deployed.startBlock });
  const relayer = new Relayer(db, chain, vault, [localAccounts.relayer]);

  const send = async (account: LocalAccount, request: object) => {
    const hash = await client.writeContract({ account, address: vault.address, abi: sessionVaultAbi, ...request } as never);
    return client.waitForTransactionReceipt({ hash });
  };

  /** Anvil answers as soon as it has a transaction and mines it a moment later. */
  const mined = async () => {
    for (;;) {
      const pool = (await client.request({ method: "txpool_status" } as never)) as { pending: Hex };
      if (Number(pool.pending) === 0) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  return {
    ...anvil,
    db,
    chain,
    vault,
    indexer,
    relayer,
    send,

    async deposit(account: LocalAccount, amount: bigint) {
      await send(account, { address: vault.token, abi: testUsdcAbi, functionName: "mint", args: [account.address, amount] });
      await send(account, { address: vault.token, abi: testUsdcAbi, functionName: "approve", args: [vault.address, amount] });
      await send(account, { functionName: "deposit", args: [amount] });
    },
    withdraw: (account: LocalAccount, amount: bigint) => send(account, { functionName: "withdraw", args: [amount] }),
    onChain: (account: { address: Hex }) =>
      client.readContract({ address: vault.address, abi: sessionVaultAbi, functionName: "balanceOf", args: [account.address] }),
    mine: (blocks: number) => client.mine({ blocks }),
    /** Mines blocks that cost too much for any transaction waiting now. Anvil forgets those, so they are put back. */
    async mineTooExpensive(blocks: number, waiting: Hex[]) {
      for (let i = 0; i < blocks; i++) {
        await client.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
        await client.mine({ blocks: 1 });
      }
      await client.setNextBlockBaseFeePerGas({ baseFeePerGas: 1n });
      for (const serializedTransaction of waiting) await client.sendRawTransaction({ serializedTransaction });
    },
    /** Replaces the newest `depth` blocks with empty ones. Their transactions are gone. */
    reorg: (depth: number) => client.request({ method: "anvil_reorg", params: [depth, []] } as never),

    async signGrant(owner: LocalAccount, limits: Partial<Grant> = {}) {
      const key = privateKeyToAccount(generatePrivateKey());
      const { timestamp } = await client.getBlock();
      const grant: Grant = {
        owner: owner.address,
        key: key.address,
        payee: vault.payee,
        maxPerSpend: 1_000_000n,
        maxTotal: 10_000_000n,
        expiresAt: timestamp + 3600n,
        epoch: 0n,
        ...limits,
      };
      const domain = vaultDomain(31337, vault.address);
      const ownerSignature = await owner.signTypedData({ domain, types: vaultTypes, primaryType: "Grant", message: grant });
      const deadline = timestamp + 600n;
      return {
        grant,
        ownerSignature,
        async pay(orderId: Hex, amount: bigint) {
          const spend: Spend = { grantId: grantIdOf(grant), orderId, amount, deadline };
          const keySignature = await key.signTypedData({ domain, types: vaultTypes, primaryType: "Spend", message: spend });
          return { grant, grantId: spend.grantId, ownerSignature, deadline, keySignature, orderId, price: amount };
        },
      };
    },
    async newOrder(price: bigint) {
      const id = `0x${randomBytes(32).toString("hex")}` as Hex;
      await db.query("insert into orders (id, article, price, token_hash) values ($1, 'test', $2, 'x')", [id, price.toString()]);
      return id;
    },
    /** What the server's loop does, once, plus reading back the result. */
    async pump(using = relayer) {
      await indexer.sync();
      await using.tick();
      await mined();
      await indexer.sync();
    },
    async close() {
      await db.close();
      anvil.stop();
    },
  };
}

export { localAccounts };
