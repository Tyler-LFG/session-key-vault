import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { grantIdOf, sessionVaultAbi } from "@vault/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { isAddress, isAddressEqual, type Address, type Hex } from "viem";
import { z } from "zod";
import { articleBySlug, articles } from "./articles.ts";
import type { Chain, Vault } from "./chain.ts";
import type { Db } from "./db.ts";
import { balanceOf, historyOf, paymentDepth, totalBalances } from "./ledger.ts";
import { RateLimit, visitorOf } from "./rate-limit.ts";
import { PaymentRejected, type Relayer } from "./relayer.ts";

export type ApiOptions = {
  db: Db;
  chain: Chain;
  vault: Vault;
  relayer: Relayer;
  confirmations: number;
  /** Called when there is new work, so that a payment does not wait for the next poll. */
  wake: () => void;
  devTools: boolean;
  /** How many orders, and separately how many payments, one visitor can send a minute. Leave out for no limit. */
  rateLimit?: number;
  /** Addresses of the reverse proxies in front, separated by commas. Only they are believed about who is asking. */
  trustProxy?: string;
  /** Leave out for no logs at all. */
  logLevel?: string;
};

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const address = z.string().refine((s): s is Address => isAddress(s, { strict: false }), "not an address");
const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/i, "not a 32-byte hex value") as unknown as z.ZodType<Hex>;
const signature = z.string().regex(/^0x([0-9a-f]{2}){0,2048}$/i, "not hex") as unknown as z.ZodType<Hex>;
/** Amounts travel as decimal strings. A JSON number would silently lose precision. */
const uint = (bits: number) =>
  z
    .string()
    .regex(/^\d{1,78}$/, "not a whole number")
    .transform(BigInt)
    .refine((n) => n < 2n ** BigInt(bits), `does not fit in uint${bits}`);

const payBody = z.object({
  grant: z.object({
    owner: address,
    key: address,
    payee: address,
    maxPerSpend: uint(128),
    maxTotal: uint(128),
    expiresAt: uint(64),
    epoch: uint(64),
  }),
  ownerSignature: signature,
  deadline: uint(64),
  keySignature: signature,
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

type Order = { id: Hex; article: string; price: string; token_hash: string };

export function createApi(options: ApiOptions): FastifyInstance {
  const { db, chain, vault, relayer, confirmations } = options;
  const app = Fastify({
    logger: options.logLevel ? { level: options.logLevel } : false,
    bodyLimit: 32 * 1024,
    trustProxy: options.trustProxy ?? false,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof PaymentRejected) {
      return reply.status(422).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]!;
      const message = `${issue.path.join(".") || "request"}: ${issue.message}`;
      return reply.status(400).send({ error: { code: "BadRequest", message } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "BadRequest", message: (error as Error).message } });
    }
    request.log.error(error);
    return reply.status(500).send({ error: { code: "Internal", message: "Something went wrong on the server." } });
  });

  /** Runs before the body is read, so that a refused request costs next to nothing. */
  const limited = () => {
    if (options.rateLimit === undefined) return {};
    const limit = new RateLimit(options.rateLimit);
    return {
      onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
        const seconds = limit.take(visitorOf(request.ip));
        if (seconds === 0) return;
        reply.header("retry-after", seconds);
        const wait = seconds === 1 ? "1 second" : `${seconds} seconds`;
        throw new HttpError(429, "TooManyRequests", `Too many requests. Try again in ${wait}.`);
      },
    };
  };

  const findOrder = async (request: FastifyRequest): Promise<Order> => {
    const { id } = z.object({ id: bytes32 }).parse(request.params);
    const [order] = await db.query<Order>("select id, article, price::text, token_hash from orders where id = $1", [
      id.toLowerCase(),
    ]);
    if (!order) throw new HttpError(404, "OrderNotFound", "There is no order with this id.");
    return order;
  };

  const describe = async (order: Order, request: FastifyRequest) => {
    const payment = await relayer.status(order.id);
    const depth = payment
      ? await paymentDepth(db, { id: order.id, owner: payment.owner, payee: vault.payee, price: order.price })
      : { confirmations: 0, txHash: null };
    const status =
      depth.confirmations >= confirmations
        ? "paid"
        : depth.confirmations > 0
          ? "confirming"
          : !payment
            ? "awaiting_payment"
            : payment.status === "failed"
              ? "failed"
              : "submitted";

    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const isBuyer = timingSafeEqual(Buffer.from(sha256(token)), Buffer.from(order.token_hash));
    return {
      id: order.id,
      article: order.article,
      price: order.price,
      status,
      confirmations: depth.confirmations,
      requiredConfirmations: confirmations,
      txHash: depth.txHash ?? payment?.tx_hash ?? null,
      error: status === "failed" ? payment!.error : null,
      body: status === "paid" && isBuyer ? articleBySlug(order.article)!.body : null,
    };
  };

  app.get("/config", async () => ({
    chainId: chain.chain.id,
    vault: vault.address,
    token: vault.token,
    payee: vault.payee,
    confirmations,
    devTools: options.devTools,
    articles: articles.map(({ slug, title, summary, price }) => ({ slug, title, summary, price: price.toString() })),
  }));

  app.post("/orders", limited(), async (request, reply) => {
    const { article: slug } = z.object({ article: z.string().max(100) }).parse(request.body);
    const article = articleBySlug(slug);
    if (!article) throw new HttpError(404, "ArticleNotFound", "There is no article with this name.");

    // The order id ends up on-chain for everyone to see. The token does not, so it can prove who bought it.
    const id = `0x${randomBytes(32).toString("hex")}`;
    const token = randomBytes(32).toString("base64url");
    await db.query("insert into orders (id, article, price, token_hash) values ($1, $2, $3, $4)", [
      id,
      slug,
      article.price.toString(),
      sha256(token),
    ]);
    return reply.status(201).send({ id, price: article.price.toString(), token });
  });

  app.get("/orders/:id", async (request) => describe(await findOrder(request), request));

  app.post("/orders/:id/pay", limited(), async (request, reply) => {
    const order = await findOrder(request);
    const body = payBody.parse(request.body);
    if (!isAddressEqual(body.grant.payee, vault.payee)) {
      throw new HttpError(422, "WrongPayee", "This grant pays someone else.");
    }
    // The amount and order id come from our own record, so a signature over anything else is rejected.
    await relayer.accept({
      orderId: order.id,
      price: BigInt(order.price),
      grant: body.grant,
      grantId: grantIdOf(body.grant),
      ownerSignature: body.ownerSignature,
      deadline: body.deadline,
      keySignature: body.keySignature,
    });
    options.wake();
    return reply.status(202).send(await describe(order, request));
  });

  app.get("/accounts/:address", async (request) => {
    const { address: account } = z.object({ address }).parse(request.params);
    const [balance, confirmed] = await Promise.all([balanceOf(db, account), balanceOf(db, account, confirmations)]);
    return { address: account, balance, confirmed };
  });

  app.get("/accounts/:address/history", async (request) => {
    const { address: account } = z.object({ address }).parse(request.params);
    const { limit, cursor } = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(20),
        cursor: z
          .string()
          .regex(/^\d{1,15}-\d{1,9}$/, "not a cursor")
          .transform((s) => s.split("-").map(Number) as [number, number])
          .optional(),
      })
      .parse(request.query);
    const items = await historyOf(db, account, {
      limit,
      cursor: cursor && { block: cursor[0], logIndex: cursor[1] },
    });
    return { items, nextCursor: items.length === limit ? items.at(-1)!.cursor : null };
  });

  app.get("/health", async (_, reply) => {
    const [chainTip, [index]] = await Promise.all([
      chain.client.getBlockNumber().then(Number),
      db.query<{ number: string | number | null }>("select max(number) as number from blocks"),
    ]);
    const indexed = index?.number == null ? null : Number(index.number);
    // Compare the ledger with the contract at the same block. A reorg between the two reads can make them
    // differ for a moment, so a single mismatch is a reason to look again, not proof of a bug.
    let ledgerMatchesChain: boolean | null = null;
    if (indexed !== null && indexed <= chainTip) {
      const [ledger, onChain] = await Promise.all([
        totalBalances(db, indexed),
        chain.client.readContract({
          address: vault.address,
          abi: sessionVaultAbi,
          functionName: "totalBalances",
          blockNumber: BigInt(indexed),
        }),
      ]).catch(() => [null, null] as const);
      ledgerMatchesChain = ledger === null ? null : BigInt(ledger) === onChain;
    }
    const lag = indexed === null ? null : chainTip - indexed;
    const ok = lag !== null && lag <= 5 && ledgerMatchesChain !== false;
    return reply.status(ok ? 200 : 503).send({ ok, chainTip, indexed, lag, ledgerMatchesChain });
  });

  return app;
}
