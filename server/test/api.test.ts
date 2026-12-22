import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Hex } from "viem";
import { createApi } from "../src/api.ts";
import { createWorld, localAccounts, type World } from "./setup.ts";

const { reader, other, payee } = localAccounts;
const PRICE = 50_000n;
let w: World;
let app: FastifyInstance;
beforeEach(async () => {
  w = await createWorld();
  app = createApi({ ...w, confirmations: 3, wake: () => {}, devTools: false });
  await w.deposit(reader, 1_000_000n);
  await w.indexer.sync();
});
afterEach(async () => {
  await app.close();
  await w.close();
});

const get = async (url: string, token?: string) => {
  const res = await app.inject({ url, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() };
};
const post = async (url: string, payload: object) => {
  const res = await app.inject({ method: "POST", url, payload });
  return { status: res.statusCode, body: res.json() };
};
const order = async (): Promise<{ id: Hex; token: string }> =>
  (await post("/orders", { article: "nobody-in-charge" })).body;

type Card = Awaited<ReturnType<World["signGrant"]>>;
async function payload(card: Card, id: Hex, amount = PRICE) {
  const p = await card.pay(id, amount);
  const text = { ...p.grant, maxPerSpend: `${p.grant.maxPerSpend}`, maxTotal: `${p.grant.maxTotal}`, expiresAt: `${p.grant.expiresAt}`, epoch: `${p.grant.epoch}` };
  return { grant: text, ownerSignature: p.ownerSignature, deadline: `${p.deadline}`, keySignature: p.keySignature };
}

test("order, pay, wait for confirmations, read", async () => {
  const { id, token } = await order();
  expect((await get(`/orders/${id}`, token)).body.status).toBe("awaiting_payment");

  const paid = await post(`/orders/${id}/pay`, await payload(await w.signGrant(reader), id));
  expect(paid).toMatchObject({ status: 202, body: { status: "submitted", body: null } });

  await w.pump();
  expect((await get(`/orders/${id}`, token)).body).toMatchObject({ status: "confirming", confirmations: 1, body: null });

  await w.mine(2);
  await w.indexer.sync();
  const done = (await get(`/orders/${id}`, token)).body;
  expect(done).toMatchObject({ status: "paid", confirmations: 3 });
  expect(done.body.length).toBeGreaterThan(1);

  // The order id is public on-chain. Knowing it is not enough to read what someone else paid for.
  expect((await get(`/orders/${id}`)).body).toMatchObject({ status: "paid", body: null });
  expect((await get(`/orders/${id}`, "guess")).body.body).toBeNull();
});

test("sending the same payment twice returns the same result and charges once", async () => {
  const { id } = await order();
  const body = await payload(await w.signGrant(reader), id);
  await post(`/orders/${id}/pay`, body);
  await w.pump();
  const again = await post(`/orders/${id}/pay`, body);
  expect(again).toMatchObject({ status: 202, body: { status: "confirming" } });
  await w.pump();
  expect(await w.onChain(payee)).toBe(PRICE);
});

test("a signature over a lower price is rejected", async () => {
  const { id } = await order();
  const cheap = await payload(await w.signGrant(reader), id, 1n);
  expect(await post(`/orders/${id}/pay`, cheap)).toMatchObject({ status: 422, body: { error: { code: "BadKeySignature" } } });
});

test("paying the wrong amount directly on-chain does not unlock the article", async () => {
  const { id, token } = await order();
  const card = await w.signGrant(reader);
  const p = await card.pay(id, 1n);
  await w.send(other, {
    functionName: "spend",
    args: [p.grant, p.ownerSignature, { grantId: p.grantId, orderId: id, amount: 1n, deadline: p.deadline }, p.keySignature],
  });
  await w.mine(5);
  await w.indexer.sync();
  expect((await get(`/orders/${id}`, token)).body).toMatchObject({ status: "awaiting_payment", body: null });
  expect(await post(`/orders/${id}/pay`, await payload(card, id))).toMatchObject({
    status: 422,
    body: { error: { code: "OrderAlreadyPaid" } },
  });
});

test("rejects bad requests with a reason", async () => {
  const { id } = await order();
  const good = await payload(await w.signGrant(reader), id);
  const elsewhere = await payload(await w.signGrant(reader, { payee: other.address }), id);
  expect(await post(`/orders/${id}/pay`, elsewhere)).toMatchObject({ status: 422, body: { error: { code: "WrongPayee" } } });
  expect(await post(`/orders/${id}/pay`, { ...good, deadline: 5 })).toMatchObject({ status: 400 });
  expect((await post(`/orders/${id}/pay`, { ...good, deadline: `${2n ** 64n}` })).body.error.message).toContain("uint64");
  expect(await post(`/orders/0x${"00".repeat(32)}/pay`, good)).toMatchObject({ status: 404 });
  expect(await post("/orders", { article: "nope" })).toMatchObject({ status: 404 });
  expect(await get("/accounts/0x123")).toMatchObject({ status: 400 });
});

test("balances separate what has arrived from what is confirmed", async () => {
  await w.mine(2);
  await w.deposit(reader, 1n);
  await w.indexer.sync();
  expect((await get(`/accounts/${reader.address}`)).body).toMatchObject({ balance: "1000001", confirmed: "1000000" });
});

test("history pages do not shift when new blocks arrive", async () => {
  for (let i = 1; i <= 4; i++) await w.deposit(reader, BigInt(i));
  await w.indexer.sync();
  const url = `/accounts/${reader.address}/history`;
  const first = (await get(`${url}?limit=2`)).body;
  expect(first.items.map((i: { amount: string }) => i.amount)).toEqual(["4", "3"]);

  await w.deposit(reader, 99n);
  await w.indexer.sync();
  const second = (await get(`${url}?limit=2&cursor=${first.nextCursor}`)).body;
  expect(second.items.map((i: { amount: string }) => i.amount)).toEqual(["2", "1"]);
  const last = (await get(`${url}?limit=2&cursor=${second.nextCursor}`)).body;
  expect(last).toMatchObject({ items: [{ amount: "1000000" }], nextCursor: null });
});

test("health compares the ledger with the contract", async () => {
  expect(await get("/health")).toMatchObject({ status: 200, body: { ok: true, lag: 0, ledgerMatchesChain: true } });
  await w.db.query("update entries set amount = amount + 1");
  expect(await get("/health")).toMatchObject({ status: 503, body: { ok: false, ledgerMatchesChain: false } });
});
