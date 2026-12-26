import { sessionVaultAbi } from "@vault/contracts";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Hex } from "viem";
import type { Chain } from "../src/chain.ts";
import { balanceOf, paymentDepth } from "../src/ledger.ts";
import { PaymentRejected, Relayer } from "../src/relayer.ts";
import { createWorld, localAccounts, type World } from "./setup.ts";

const { reader, other, payee, relayer: relayerAccount } = localAccounts;
const PRICE = 100_000n;
let w: World;
beforeEach(async () => {
  w = await createWorld();
  await w.deposit(reader, 1_000_000n);
});
afterEach(() => w.close());

const depth = async (id: Hex, owner = reader) =>
  (await paymentDepth(w.db, { id, owner: owner.address, payee: payee.address, price: PRICE.toString() })).confirmations;

/** The process dies after saving a transaction and before sending it. */
const dyingRelayer = () => {
  const client = Object.create(w.chain.client, {
    sendRawTransaction: { value: () => Promise.reject(new Error("power cut")) },
  });
  return new Relayer(w.db, { ...w.chain, client } as Chain, w.vault, relayerAccount);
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

  await w.mine(10); // gas prices move, so signing again would give a different transaction
  await w.pump(new Relayer(w.db, w.chain, w.vault, relayerAccount));
  expect((await w.relayer.status(id))!.tx_hash).toBe(saved.tx_hash);
  expect(await depth(id)).toBe(1);
  await w.pump();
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
