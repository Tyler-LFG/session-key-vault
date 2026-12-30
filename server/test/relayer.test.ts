import { sessionVaultAbi } from "@vault/contracts";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseEther, parseGwei, parseTransaction, recoverTransactionAddress, type Hex } from "viem";
import type { Chain } from "../src/chain.ts";
import { balanceOf, paymentDepth } from "../src/ledger.ts";
import { PaymentRejected, Relayer, type RelayerOptions } from "../src/relayer.ts";
import { createWorld, localAccounts, type World } from "./setup.ts";

const { reader, other, payee, relayer: relayerAccount, relayer2 } = localAccounts;
const PRICE = 100_000n;
let w: World;
beforeEach(async () => {
  w = await createWorld();
  await w.deposit(reader, 1_000_000n);
});
afterEach(() => w.close());

const depth = async (id: Hex, owner = reader) =>
  (await paymentDepth(w.db, { id, owner: owner.address, payee: payee.address, price: PRICE.toString() })).confirmations;

/** The transaction that paid for an order, according to the index. */
const paymentTx = async (id: Hex) =>
  (await paymentDepth(w.db, { id, owner: reader.address, payee: payee.address, price: PRICE.toString() })).txHash;

/** The process dies after saving a transaction and before sending it. */
const dyingRelayer = (options?: RelayerOptions) => {
  const client = Object.create(w.chain.client, {
    sendRawTransaction: { value: () => Promise.reject(new Error("power cut")) },
  });
  return new Relayer(w.db, { ...w.chain, client } as Chain, w.vault, [relayerAccount], options);
};

test("submits a payment and pays the gas", async () => {
  const id = await w.newOrder(PRICE);
  await w.relayer.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  await w.pump();
  expect(await depth(id)).toBe(1);
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("after a crash it sends the same transaction, not a second one", async () => {
  const id = await w.newOrder(PRICE);
  const dying = dyingRelayer();
  await dying.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  await expect(w.pump(dying)).rejects.toThrow("power cut");
  const saved = (await w.relayer.status(id))!;
  expect(saved.status).toBe("sent");
  expect(await depth(id)).toBe(0);

  await w.mine(3); // gas prices move, so signing again would give a different transaction
  await w.pump(new Relayer(w.db, w.chain, w.vault, [relayerAccount]));
  expect((await w.relayer.status(id))!.tx_hash).toBe(saved.tx_hash);
  expect(await depth(id)).toBe(1);
  await w.pump();
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("after a long time down it sends what it had, and charges once", async () => {
  const id = await w.newOrder(PRICE);
  const dying = dyingRelayer();
  await dying.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  await expect(w.pump(dying)).rejects.toThrow("power cut");
  const saved = (await w.relayer.status(id))!;

  await w.mine(10);
  await w.pump();
  expect((await w.relayer.status(id))!).toMatchObject({ tx_hash: saved.tx_hash, replaced: [] });
  expect(await depth(id)).toBe(1);
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("submitting the same payment many times charges once", async () => {
  const id = await w.newOrder(PRICE);
  const p = await (await w.signGrant(reader)).pay(id, PRICE);
  await Promise.all([w.relayer.accept(p), w.relayer.accept(p), w.relayer.accept(p)]);
  await w.pump();
  await w.relayer.accept(p);
  await w.pump();
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("someone else submitting the payment first still counts as paid", async () => {
  const id = await w.newOrder(PRICE);
  const p = await (await w.signGrant(reader)).pay(id, PRICE);
  const dying = dyingRelayer();
  await dying.accept(p);
  await expect(w.pump(dying)).rejects.toThrow("power cut");

  await w.send(other, {
    functionName: "spend",
    args: [p.grant, p.ownerSignature, { grantId: p.grantId, orderId: id, amount: PRICE, deadline: p.deadline }, p.keySignature],
  });
  await w.pump();
  expect(await depth(id)).toBeGreaterThan(0);
  expect((await w.relayer.status(id))!.status).toBe("sent");
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("a payment that someone else submitted first does not block later ones", async () => {
  const id = await w.newOrder(PRICE);
  const card = await w.signGrant(reader);
  const p = await card.pay(id, PRICE);
  const dying = dyingRelayer();
  await dying.accept(p);
  await expect(w.pump(dying)).rejects.toThrow("power cut"); // signed with our next nonce, but never sent
  await w.send(other, {
    functionName: "spend",
    args: [p.grant, p.ownerSignature, { grantId: p.grantId, orderId: id, amount: PRICE, deadline: p.deadline }, p.keySignature],
  });
  await w.indexer.sync();

  const later = await w.newOrder(PRICE);
  await w.relayer.accept(await card.pay(later, PRICE));
  await w.pump();
  await w.pump();
  expect(await depth(later)).toBeGreaterThan(0);
  expect((await w.relayer.status(id))!.status).toBe("sent");
  expect(await w.onChain(payee)).toBe(PRICE * 2n);
});

test("a payment removed by a reorg is sent again", async () => {
  const id = await w.newOrder(PRICE);
  await w.relayer.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  await w.pump();
  expect(await depth(id)).toBe(1);

  await w.reorg(1);
  await w.indexer.sync();
  expect(await depth(id)).toBe(0);
  expect(await balanceOf(w.db, reader.address)).toBe("1000000");

  await w.pump();
  expect(await depth(id)).toBe(1);
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("a reorg that leaves a hole in our nonces does not block later payments", async () => {
  await w.deposit(other, 1_000_000n);
  // `lost` is mined but reverts, which uses up a nonce and leaves nothing to resend.
  const lost = await w.newOrder(PRICE);
  const dying = dyingRelayer();
  await dying.accept(await (await w.signGrant(reader)).pay(lost, PRICE));
  await expect(w.pump(dying)).rejects.toThrow("power cut");
  await w.withdraw(reader, 1_000_000n);
  await w.pump();
  await w.pump();
  expect((await w.relayer.status(lost))!).toMatchObject({ status: "queued", nonce: null });
  expect(await w.client.getTransactionCount({ address: relayerAccount.address })).toBe(1);

  const id = await w.newOrder(PRICE);
  await w.relayer.accept(await (await w.signGrant(other)).pay(id, PRICE));
  await w.pump();
  expect(await depth(id, other)).toBe(1);

  await w.reorg(2); // both transactions are gone, so the later one now waits behind an empty nonce
  await w.pump();
  await w.pump();
  expect(await depth(id, other)).toBeGreaterThan(0);
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("a payment waits for the deposit it draws on to come back after a reorg", async () => {
  const id = await w.newOrder(PRICE);
  await w.relayer.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  await w.pump();
  await w.reorg(4); // mint, approve, deposit and the payment
  expect(await w.onChain(reader)).toBe(0n);
  await w.pump();
  await w.pump();
  expect((await w.relayer.status(id))!.status).toBe("queued");

  await w.deposit(reader, 1_000_000n);
  await w.pump();
  expect(await depth(id)).toBe(1);
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("getting in first with a smaller payment does not settle the order", async () => {
  const id = await w.newOrder(PRICE);
  const card = await w.signGrant(reader);
  await w.relayer.accept(await card.pay(id, PRICE));

  // The buyer holds the session key, so they can also pay one unit for the same order, directly.
  const p = await card.pay(id, 1n);
  await w.send(reader, {
    functionName: "spend",
    args: [p.grant, p.ownerSignature, { grantId: p.grantId, orderId: id, amount: 1n, deadline: p.deadline }, p.keySignature],
  });
  await w.pump();
  expect(await depth(id)).toBe(0);
  expect((await w.relayer.status(id))!).toMatchObject({ status: "failed", error: "OrderAlreadyPaid" });
});

test("a failed payment can be tried again", async () => {
  const id = await w.newOrder(PRICE);
  const card = await w.signGrant(reader);
  await w.relayer.accept(await card.pay(id, PRICE));
  await w.withdraw(reader, 1_000_000n); // before the relayer gets to it
  await w.pump();
  expect((await w.relayer.status(id))!).toMatchObject({ status: "failed", error: "InsufficientBalance" });

  await w.deposit(reader, 1_000_000n);
  await w.relayer.accept(await card.pay(id, PRICE));
  await w.pump();
  expect(await depth(id)).toBe(1);
});

test("payments that together exceed the card stop at the limit", async () => {
  const card = await w.signGrant(reader, { maxTotal: PRICE * 2n });
  const ids = [await w.newOrder(PRICE), await w.newOrder(PRICE), await w.newOrder(PRICE)];
  for (const id of ids) await w.relayer.accept(await card.pay(id, PRICE)); // each one is fine on its own
  await w.pump();
  await w.pump();
  expect(await w.onChain(payee)).toBe(PRICE * 2n);
  expect((await w.relayer.status(ids[2]!))!).toMatchObject({ status: "failed", error: "OverTotalLimit" });
});

test("rejects a payment the vault would refuse, without spending gas", async () => {
  const card = await w.signGrant(reader);
  await w.send(reader, { functionName: "revokeAll", args: [] });
  const id = await w.newOrder(PRICE);
  await expect(w.relayer.accept(await card.pay(id, PRICE))).rejects.toMatchObject({ code: "GrantIsRevoked" });
  await expect(w.relayer.accept(await card.pay(id, PRICE))).rejects.toBeInstanceOf(PaymentRejected);
  expect(await w.client.getTransactionCount({ address: relayerAccount.address })).toBe(0);
});

test("our typed data hashes to the same grant id as the contract's", async () => {
  const { grant, grantId } = await (await w.signGrant(reader)).pay(await w.newOrder(PRICE), PRICE);
  expect(
    await w.client.readContract({ address: w.vault.address, abi: sessionVaultAbi, functionName: "hashGrant", args: [grant] }),
  ).toBe(grantId);
});

describe("a transaction that is stuck", () => {
  const options = { stuckAfter: 3 };
  const patient = () => new Relayer(w.db, w.chain, w.vault, [relayerAccount], options);
  const feesOf = (raw: Hex | null) => parseTransaction(raw!) as { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

  /** Sends payments for new orders. They wait in the pool, because blocks are now only mined by hand. */
  const sendWaiting = async (count = 1) => {
    await w.client.setAutomine(false);
    const card = await w.signGrant(reader);
    const ids: Hex[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(await w.newOrder(PRICE));
      await w.relayer.accept(await card.pay(ids[i]!, PRICE));
    }
    await patient().tick();
    return Promise.all(ids.map(async (id) => ({ id, sent: (await w.relayer.status(id))! })));
  };

  test("is replaced by one that pays more, which is charged once", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.mineTooExpensive(2, [sent.raw_tx!]);
    await patient().tick();
    expect((await w.relayer.status(id))!.tx_hash).toBe(sent.tx_hash); // too early

    await w.mineTooExpensive(1, [sent.raw_tx!]);
    await patient().tick();
    const raised = (await w.relayer.status(id))!;
    expect(raised).toMatchObject({ nonce: sent.nonce, attempts: 1, replaced: [sent.tx_hash] });
    const [before, after] = [feesOf(sent.raw_tx), feesOf(raised.raw_tx)];
    expect(after.maxFeePerGas * 10n).toBeGreaterThanOrEqual(before.maxFeePerGas * 11n);
    expect(after.maxPriorityFeePerGas * 10n).toBeGreaterThanOrEqual(before.maxPriorityFeePerGas * 11n);

    await patient().tick();
    expect((await w.relayer.status(id))!.tx_hash).toBe(raised.tx_hash); // the wait starts again

    await w.mine(1);
    await w.indexer.sync();
    await patient().tick();
    expect(await paymentTx(id)).toBe(raised.tx_hash);
    expect(await w.onChain(payee)).toBe(PRICE);
    expect(await w.client.getTransactionCount({ address: relayerAccount.address })).toBe(1);
  });

  test("may still be mined after it was replaced", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.mineTooExpensive(3, [sent.raw_tx!]);
    // The replacement is saved but never reaches the network, so the cheaper one is mined.
    await expect(dyingRelayer(options).tick()).rejects.toThrow("power cut");
    const raised = (await w.relayer.status(id))!;
    expect(raised.replaced).toEqual([sent.tx_hash]);
    await w.mine(1);

    // The index hasn't seen that block yet. The nonce is used, but not by a stranger.
    await patient().tick();
    expect((await w.relayer.status(id))!).toMatchObject({ status: "sent", tx_hash: raised.tx_hash });

    await w.indexer.sync();
    await patient().tick();
    expect(await paymentTx(id)).toBe(sent.tx_hash);
    expect((await w.relayer.status(id))!.status).toBe("sent");
    expect(await w.onChain(payee)).toBe(PRICE);
  });

  test("is not replaced when that would cost more than the limit", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    const capped = new Relayer(w.db, w.chain, w.vault, [relayerAccount], {
      ...options,
      maxFeePerGas: feesOf(sent.raw_tx).maxFeePerGas + 1n,
    });
    await w.mineTooExpensive(5, []);
    await capped.tick(); // the pool lost it, so it is sent again as it was
    expect((await w.relayer.status(id))!).toMatchObject({ tx_hash: sent.tx_hash, replaced: [] });
    await w.mine(1);
    await w.indexer.sync();
    expect(await depth(id)).toBe(1);
  });

  test("is not raised again and again while the account can't pay for gas", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.client.dropTransaction({ hash: sent.tx_hash! });
    await w.client.setBalance({ address: relayerAccount.address, value: 1n });
    for (let i = 0; i < 4; i++) {
      await w.mine(3);
      await expect(patient().tick()).rejects.toThrow();
    }
    expect((await w.relayer.status(id))!).toMatchObject({ tx_hash: sent.tx_hash, replaced: [] });

    await w.client.setBalance({ address: relayerAccount.address, value: parseEther("1") });
    await patient().tick();
    await w.mine(1);
    await w.indexer.sync();
    expect(await paymentTx(id)).toBe(sent.tx_hash);
  });

  test("is not raised again while the node refuses the last raise", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    for (let i = 0; i < 4; i++) {
      await w.mineTooExpensive(3, [sent.raw_tx!]);
      await expect(dyingRelayer(options).tick()).rejects.toThrow("power cut");
    }
    expect((await w.relayer.status(id))!.replaced).toEqual([sent.tx_hash]);
  });

  test("keeps its price when the account can't pay for a higher one", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    const { maxFeePerGas } = feesOf(sent.raw_tx);
    await w.mineTooExpensive(3, [sent.raw_tx!]);
    await w.client.setBalance({ address: relayerAccount.address, value: 500_000n * maxFeePerGas });
    await expect(patient().tick()).rejects.toThrow("can't pay for a higher fee");
    expect((await w.relayer.status(id))!).toMatchObject({ tx_hash: sent.tx_hash, replaced: [] });
    await w.mine(1);
    await w.indexer.sync();
    expect(await paymentTx(id)).toBe(sent.tx_hash);
  });

  test("is raised even if no node has it any more, when the network asks for more than it offers", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.client.dropTransaction({ hash: sent.tx_hash! });
    await w.client.setNextBlockBaseFeePerGas({ baseFeePerGas: feesOf(sent.raw_tx).maxFeePerGas * 2n });
    await w.mine(3);
    await patient().tick();
    expect((await w.relayer.status(id))!.replaced).toEqual([sent.tx_hash]);
    await w.mine(1);
    await w.indexer.sync();
    expect(await depth(id)).toBe(1);
  });

  test("is raised while it waits in the network, even if its price looks fine", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.mineTooExpensive(3, [sent.raw_tx!]);
    const client = Object.create(w.chain.client, { estimateFeesPerGas: { value: async () => feesOf(sent.raw_tx) } });
    await new Relayer(w.db, { ...w.chain, client } as Chain, w.vault, [relayerAccount], options).tick();
    expect((await w.relayer.status(id))!.replaced).toEqual([sent.tx_hash]);
  });

  test("is raised when only the tip it offers is too low", async () => {
    const { id, sent } = (await sendWaiting())[0]!;
    await w.client.dropTransaction({ hash: sent.tx_hash! });
    await w.mine(3);
    const old = feesOf(sent.raw_tx);
    const now = { maxFeePerGas: old.maxFeePerGas, maxPriorityFeePerGas: (old.maxPriorityFeePerGas * 3n) / 2n };
    const client = Object.create(w.chain.client, { estimateFeesPerGas: { value: async () => now } });
    await new Relayer(w.db, { ...w.chain, client } as Chain, w.vault, [relayerAccount], options).tick();
    const raised = (await w.relayer.status(id))!;
    expect(raised.replaced).toEqual([sent.tx_hash]);
    expect(feesOf(raised.raw_tx).maxPriorityFeePerGas).toBe(now.maxPriorityFeePerGas);
  });

  test("is the only one replaced, not the ones waiting behind it", async () => {
    const sent = await sendWaiting(3);
    await w.mineTooExpensive(3, sent.map((p) => p.sent.raw_tx!));
    await patient().tick();
    const now = await Promise.all(sent.map((p) => w.relayer.status(p.id)));
    expect(now.map((p) => p!.replaced.length)).toEqual([1, 0, 0]);
    await w.mine(1);
    await w.indexer.sync();
    for (const { id } of sent) expect(await depth(id)).toBe(1);
    expect(await w.onChain(payee)).toBe(PRICE * 3n);
  });
});

describe("several accounts", () => {
  const both = [relayerAccount, relayer2];
  const lower = (account: { address: Hex }) => account.address.toLowerCase();
  const row = async (id: Hex) => (await w.relayer.status(id))!;
  const nonces = () => Promise.all(both.map((a) => w.client.getTransactionCount({ address: a.address })));

  /** Accepts payments for new orders, without sending them yet. */
  const queue = async (count: number) => {
    const card = await w.signGrant(reader);
    const ids: Hex[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(await w.newOrder(PRICE));
      await w.relayer.accept(await card.pay(ids[i]!, PRICE));
    }
    return ids;
  };

  /** The node refuses everything the first account sends. */
  const firstRefused = () => {
    const client = Object.create(w.chain.client, {
      sendRawTransaction: {
        value: async (tx: { serializedTransaction: `0x02${string}` }) => {
          if ((await recoverTransactionAddress(tx)) === relayerAccount.address) throw new Error("refused");
          return w.chain.client.sendRawTransaction(tx);
        },
      },
    });
    return { ...w.chain, client } as Chain;
  };

  test("share the payments, each with its own nonces", async () => {
    await w.client.setAutomine(false);
    const ids = await queue(4);
    await new Relayer(w.db, w.chain, w.vault, both).tick();
    const sent = await Promise.all(ids.map(row));
    expect(sent.map((p) => [p.relayer, Number(p.nonce)])).toEqual([
      [lower(relayerAccount), 0],
      [lower(relayer2), 0],
      [lower(relayerAccount), 1],
      [lower(relayer2), 1],
    ]);
    await w.mine(1);
    await w.indexer.sync();
    for (const id of ids) expect(await depth(id)).toBe(1);
    expect(await w.onChain(payee)).toBe(PRICE * 4n);
  });

  test("a stuck account does not hold up the other one", async () => {
    const problems: string[] = [];
    const relayer = new Relayer(w.db, firstRefused(), w.vault, both, {
      onAccountError: (address) => problems.push(address),
    });
    const [stuck, second] = await queue(2);
    await w.pump(relayer); // the first is refused as it is sent, and the second goes on in the same pass
    expect(problems).toEqual([relayerAccount.address]);
    expect([await depth(stuck!), await depth(second!)]).toEqual([0, 1]);

    const [third] = await queue(1);
    await w.pump(relayer); // refused again, so the first account gets nothing new
    expect(await row(third!)).toMatchObject({ relayer: lower(relayer2), status: "sent" });
    expect(await depth(third!)).toBe(1);

    await w.pump(new Relayer(w.db, w.chain, w.vault, both));
    expect(await depth(stuck!)).toBe(1);
    expect(await w.onChain(payee)).toBe(PRICE * 3n);
  });

  test("an account that can't pay for gas is passed over", async () => {
    await w.client.setBalance({ address: relayerAccount.address, value: 1n });
    const ids = await queue(2);
    await w.pump(new Relayer(w.db, w.chain, w.vault, both));
    expect(await nonces()).toEqual([0, 2]);
    expect(await w.onChain(payee)).toBe(PRICE * 2n);
    for (const id of ids) expect(await row(id)).toMatchObject({ attempts: 1, relayer: lower(relayer2) });
  });

  test("an account doesn't promise more gas than it can pay for", async () => {
    await w.client.setAutomine(false);
    const ids = await queue(2);
    const one = new Relayer(w.db, w.chain, w.vault, [relayerAccount], { maxFeePerGas: parseGwei("100") });
    const { maxFeePerGas } = await w.client.estimateFeesPerGas();
    await w.client.setBalance({ address: relayerAccount.address, value: (500_000n * maxFeePerGas * 3n) / 2n });
    await one.tick();
    await one.tick(); // counts what was sent in an earlier pass too
    expect((await Promise.all(ids.map(row))).map((p) => p.status)).toEqual(["sent", "queued"]);

    await w.client.setBalance({ address: relayerAccount.address, value: parseEther("1") });
    await one.tick();
    await w.mine(1);
    await w.indexer.sync();
    expect(await w.onChain(payee)).toBe(PRICE * 2n);
  });

  test("says so when no account can pay for gas, and keeps the payment", async () => {
    for (const { address } of both) await w.client.setBalance({ address, value: 1n });
    const [id] = await queue(1);
    const relayer = new Relayer(w.db, w.chain, w.vault, both);
    await expect(relayer.tick()).rejects.toThrow("enough to pay for gas");
    expect(await row(id!)).toMatchObject({ status: "queued", nonce: null, relayer: null });
    await w.client.setBalance({ address: relayer2.address, value: parseEther("1") });
    await w.pump(relayer);
    expect(await depth(id!)).toBe(1);
  });

  test("another account takes over from one whose key was removed", async () => {
    const [id] = await queue(1);
    await expect(w.pump(dyingRelayer())).rejects.toThrow("power cut");
    const sent = await row(id!);
    expect(sent.relayer).toBe(lower(relayerAccount));

    // Its transaction is still good, so for a while it is only sent again. Here the node refuses it.
    const problems: string[] = [];
    const relayer = new Relayer(w.db, firstRefused(), w.vault, [relayer2], {
      onAccountError: (address) => problems.push(address),
    });
    await w.pump(relayer);
    expect(problems).toEqual([lower(relayerAccount)]);
    expect(await row(id!)).toMatchObject({ tx_hash: sent.tx_hash, attempts: 1 });

    await w.mine(5);
    await w.pump(relayer);
    expect(await row(id!)).toMatchObject({ relayer: lower(relayer2), attempts: 2 });
    expect(await depth(id!)).toBe(1);

    // The old transaction turns up after all. It fails, and nothing is charged twice.
    await w.client.sendRawTransaction({ serializedTransaction: sent.raw_tx! });
    await w.pump(relayer);
    expect(await nonces()).toEqual([1, 1]);
    expect(await w.onChain(payee)).toBe(PRICE);
  });

  test("a payment from before there were several still belongs to its account", async () => {
    const [id] = await queue(1);
    await expect(w.pump(dyingRelayer())).rejects.toThrow("power cut");
    const sent = await row(id!);
    await w.db.query("update payments set relayer = null"); // what an earlier version left behind

    await w.pump(new Relayer(w.db, w.chain, w.vault, [relayer2, relayerAccount]));
    expect(await row(id!)).toMatchObject({ relayer: lower(relayerAccount), tx_hash: sent.tx_hash });
    expect(await depth(id!)).toBe(1);
    expect(await nonces()).toEqual([1, 0]);
  });
});

test("a payment waits in the queue while gas costs more than the limit", async () => {
  const id = await w.newOrder(PRICE);
  await w.relayer.accept(await (await w.signGrant(reader)).pay(id, PRICE));
  const capped = new Relayer(w.db, w.chain, w.vault, [relayerAccount], { maxFeePerGas: parseGwei("20") });

  await w.client.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
  await w.mine(1);
  await w.pump(capped);
  expect((await w.relayer.status(id))!).toMatchObject({ status: "queued", nonce: null, attempts: 0 });

  await w.client.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("1") });
  await w.mine(1);
  await w.pump(capped);
  expect(await depth(id)).toBe(1);
});
