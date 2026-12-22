import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { sessionVaultAbi } from "@vault/contracts";
import { deployLocal } from "@vault/contracts/local";
import type { Db } from "../src/db.ts";
import { Indexer } from "../src/indexer.ts";
import { balanceOf, historyOf, totalBalances } from "../src/ledger.ts";
import { createWorld, localAccounts, type World } from "./setup.ts";

const { reader, other, payee } = localAccounts;
let w: World;
beforeEach(async () => void (w = await createWorld()));
afterEach(() => w.close());

const balance = (a: { address: string }) => balanceOf(w.db, a.address);

/** The one property that matters: the ledger and the contract agree about everyone. */
async function expectLedgerToMatchChain() {
  await w.indexer.sync();
  const tip = (await w.indexer.tip())!;
  expect(tip.hash).toBe((await w.client.getBlock()).hash);
  for (const a of [reader, other, payee]) expect(BigInt(await balance(a))).toBe(await w.onChain(a));
  const total = await w.client.readContract({
    address: w.vault.address,
    abi: sessionVaultAbi,
    functionName: "totalBalances",
  });
  expect(BigInt(await totalBalances(w.db, tip.number))).toBe(total);
}

test("follows deposits, payments and withdrawals", async () => {
  await w.deposit(reader, 5_000_000n);
  await w.deposit(other, 2n ** 100n);
  const p = await (await w.signGrant(reader)).pay(await w.newOrder(300_000n), 300_000n);
  await w.relayer.accept(p);
  await w.pump();
  await w.withdraw(reader, 700_000n);
  await expectLedgerToMatchChain();

  expect(await balance(reader)).toBe("4000000");
  expect(await balance(payee)).toBe("300000");
  expect((await historyOf(w.db, reader.address)).map((h) => [h.kind, h.amount])).toEqual([
    ["withdraw", "-700000"],
    ["spend", "-300000"],
    ["deposit", "5000000"],
  ]);
});

describe("when blocks are replaced", () => {
  test("undoes what the old blocks did", async () => {
    await w.deposit(reader, 1_000_000n);
    await w.deposit(reader, 2_000_000n);
    await w.withdraw(reader, 500_000n);
    await w.indexer.sync();
    expect(await balance(reader)).toBe("2500000");

    await w.reorg(2); // drops the withdrawal and the second deposit
    await expectLedgerToMatchChain();
    expect(await balance(reader)).toBe("1000000");
  });

  test("notices a new block at the same height, before any child arrives", async () => {
    await w.deposit(reader, 1_000_000n);
    await w.indexer.sync();
    const before = await w.indexer.tip();
    await w.reorg(1);
    expect(Number(await w.client.getBlockNumber())).toBe(before!.number);
    await expectLedgerToMatchChain();
    expect(await balance(reader)).toBe("0");
  });

  test("copes with the chain getting shorter", async () => {
    await w.deposit(reader, 1_000_000n);
    const snapshot = await w.client.snapshot();
    await w.deposit(reader, 1_000_000n);
    await w.mine(5);
    await w.indexer.sync();
    await w.client.revert({ id: snapshot });
    await expectLedgerToMatchChain();
    expect(await balance(reader)).toBe("1000000");
  });

  test("ends up right after a long random sequence", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 25; i++) {
      const who = random(2) ? reader : other;
      const have = await w.onChain(who);
      if (random(4) === 0) await w.reorg(1 + random(6));
      else if (random(3) === 0 && have > 0n) await w.withdraw(who, 1n + (have - 1n) / BigInt(1 + random(4)));
      else await w.deposit(who, BigInt(1 + random(1_000_000)));
      if (random(2)) await w.indexer.sync();
    }
    await expectLedgerToMatchChain();
  });
});

test("a crash halfway through a block leaves nothing behind", async () => {
  await w.deposit(reader, 1_000_000n);
  // Fails on the write that would move the money, after the block and the event were already written.
  const crashing: Db = {
    ...w.db,
    transaction: (fn) =>
      w.db.transaction((tx) =>
        fn({
          query: (sql, params) => {
            if (sql.startsWith("insert into entries")) throw new Error("crash");
            return tx.query(sql, params);
          },
        }),
      ),
  };
  const doomed = new Indexer(crashing, w.chain, w.vault, { startBlock: 1 });
  await expect(doomed.sync()).rejects.toThrow("crash");
  const [events] = await w.db.query("select count(*)::int as n from events");
  expect(events).toEqual({ n: 0 });

  const restarted = new Indexer(w.db, w.chain, w.vault, { startBlock: 1 });
  await restarted.sync();
  expect(await balance(reader)).toBe("1000000");
});

test("two indexers on one database do not count anything twice", async () => {
  await w.deposit(reader, 1_000_000n);
  await w.mine(10);
  const second = new Indexer(w.db, w.chain, w.vault, { startBlock: 1 });
  const first = new Indexer(w.db, w.chain, w.vault, { startBlock: 1 });
  for (let i = 0; i < 40; i++) await Promise.allSettled([first.step(), second.step()]);
  await expectLedgerToMatchChain();
  expect(await balance(reader)).toBe("1000000");
});

test("ignores another vault's events", async () => {
  const stranger = await deployLocal(w.rpcUrl);
  await w.send(reader, {
    address: stranger.token,
    abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }],
    functionName: "approve",
    args: [stranger.vault, 5n],
  });
  await w.send(reader, { address: stranger.vault, functionName: "deposit", args: [5n] });
  await w.indexer.sync();
  expect(await balance(reader)).toBe("0");
});
