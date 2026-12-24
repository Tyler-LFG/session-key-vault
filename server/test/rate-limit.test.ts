import type { FastifyInstance } from "fastify";
import { afterEach, expect, test, vi } from "vitest";
import { createApi, type ApiOptions } from "../src/api.ts";
import { RateLimit, visitorOf } from "../src/rate-limit.ts";
import { testDb } from "./setup.ts";

test("allows a burst, then one more request each time a share of the minute has passed", () => {
  let now = 5_000;
  const limit = new RateLimit(3, () => now);
  expect([1, 2, 3].map(() => limit.take("a"))).toEqual([0, 0, 0]);
  expect(limit.take("a")).toBe(20);
  expect(limit.take("b")).toBe(0);

  now += 19_999;
  expect(limit.take("a")).toBe(1);
  now += 1;
  expect(limit.take("a")).toBe(0);
  expect(limit.take("a")).toBe(20);

  now += 60_000;
  expect([1, 2, 3, 4].map(() => limit.take("a"))).toEqual([0, 0, 0, 20]);
});

test("being refused doesn't make the wait longer", () => {
  let now = 0;
  const limit = new RateLimit(1, () => now);
  limit.take("a");
  for (let i = 0; i < 100; i++) expect(limit.take("a")).toBe(60);
  now = 60_000;
  expect(limit.take("a")).toBe(0);
});

test("the whole burst is allowed when a minute doesn't divide evenly", () => {
  const limit = new RateLimit(7, () => 0);
  for (let i = 0; i < 7; i++) expect(limit.take("a")).toBe(0);
  expect(limit.take("a")).toBeGreaterThan(0);
});

test("forgets visitors who have their whole allowance back", () => {
  let now = 0;
  const limit = new RateLimit(2, () => now);
  for (let i = 0; i < 1_000; i++) limit.take(`visitor ${i}`);
  expect(limit.size).toBe(1_000);
  now = 60_000;
  limit.take("a");
  expect(limit.size).toBe(1);
});

test("counts a /64 of IPv6 addresses as one visitor", () => {
  expect(visitorOf("203.0.113.7")).toBe("203.0.113.7");
  expect(visitorOf("::ffff:203.0.113.7")).toBe("203.0.113.7");
  expect(visitorOf("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
  expect(visitorOf("2001:DB8:1:2::9")).toBe("2001:db8:1:2::/64");
  expect(visitorOf("2001:0db8:0001:0002::9")).toBe("2001:db8:1:2::/64");
  expect(visitorOf("2001:db8:1:3::9")).toBe("2001:db8:1:3::/64");
  expect(visitorOf("2001:db8::9")).toBe("2001:db8:0:0::/64");
  expect(visitorOf("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  expect(visitorOf("::1")).toBe("0:0:0:0::/64");
  expect(visitorOf("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
});

let app: FastifyInstance | undefined;
let db: Awaited<ReturnType<typeof testDb>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await db?.close();
  app = db = undefined;
});

/** Making an order needs a database, but no chain. */
async function start(options: Partial<ApiOptions>) {
  db = await testDb();
  app = createApi({ db, confirmations: 1, wake: () => {}, devTools: false, ...options } as ApiOptions);
}
const send = (url: string, { from = "203.0.113.1", forwarded }: { from?: string; forwarded?: string } = {}) =>
  app!.inject({
    method: "POST",
    url,
    payload: { article: "nobody-in-charge" },
    remoteAddress: from,
    headers: forwarded ? { "x-forwarded-for": forwarded } : {},
  });
const order = async (from?: { from?: string; forwarded?: string }) => (await send("/orders", from)).statusCode;

test("answers 429 with Retry-After, creates no order, and recovers", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  await start({ rateLimit: 2 });
  expect([await order(), await order()]).toEqual([201, 201]);

  const refused = await send("/orders");
  expect(refused.statusCode).toBe(429);
  expect(refused.headers["retry-after"]).toBe("30");
  expect(refused.json()).toEqual({
    error: { code: "TooManyRequests", message: "Too many requests. Try again in 30 seconds." },
  });
  expect(await db!.query("select id from orders")).toHaveLength(2);
  expect(await order({ from: "203.0.113.2" })).toBe(201);

  now = 30_000;
  expect(await order()).toBe(201);
});

test("orders and payments are counted separately, and reading isn't limited", async () => {
  await start({ rateLimit: 1 });
  const pay = `/orders/0x${"00".repeat(32)}/pay`;
  expect(await order()).toBe(201);
  expect(await order()).toBe(429);
  expect((await send(pay)).statusCode).toBe(404);
  expect((await send(pay)).statusCode).toBe(429);
  for (let i = 0; i < 5; i++) {
    const read = await app!.inject({ url: `/orders/0x${"00".repeat(32)}`, remoteAddress: "203.0.113.1" });
    expect(read.statusCode).toBe(404);
  }
});

test("a visitor can't choose their own address", async () => {
  await start({ rateLimit: 1 });
  expect(await order({ forwarded: "198.51.100.1" })).toBe(201);
  expect(await order({ forwarded: "198.51.100.2" })).toBe(429);
});

test("behind trusted proxies, the visitor is the last address that isn't a proxy", async () => {
  await start({ rateLimit: 1, trustProxy: "127.0.0.1,10.0.0.0/8" });
  const viaProxy = (forwarded: string) => order({ from: "127.0.0.1", forwarded });
  expect(await viaProxy("198.51.100.1, 10.0.0.5")).toBe(201);
  expect(await viaProxy("198.51.100.2, 10.0.0.5")).toBe(201);
  // Whatever the visitor put in front of the address that the proxy added makes no difference.
  expect(await viaProxy("192.0.2.99, 198.51.100.1, 10.0.0.5")).toBe(429);
  // Someone who goes around the proxy isn't believed.
  expect(await order({ from: "203.0.113.9", forwarded: "192.0.2.1" })).toBe(201);
  expect(await order({ from: "203.0.113.9", forwarded: "192.0.2.2" })).toBe(429);
});
