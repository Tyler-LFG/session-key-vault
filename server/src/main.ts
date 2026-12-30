import { parseGwei } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { connect, type Address, type Hex } from "./chain.ts";
import { openDb } from "./db.ts";
import { createServer } from "./server.ts";

const hex = (bytes: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));
const flag = z.enum(["true", "false"]).default("false").transform((v) => v === "true");

const env = z
  .object({
    RPC_URL: z.url(),
    CHAIN_ID: z.coerce.number().int().positive(),
    VAULT_ADDRESS: hex(20),
    TOKEN_ADDRESS: hex(20),
    PAYEE_ADDRESS: hex(20),
    // One key, or several separated by commas.
    RELAYER_PRIVATE_KEY: z
      .string()
      .transform((v) => v.split(",").map((key) => key.trim().toLowerCase()))
      .pipe(z.array(hex(32)).refine((keys) => new Set(keys).size === keys.length, "has the same key twice")),
    START_BLOCK: z.coerce.number().int().min(0),
    CONFIRMATIONS: z.coerce.number().int().min(1).default(5),
    LOG_RANGE: z.coerce.number().int().min(1).default(1000),
    POLL_MS: z.coerce.number().int().min(50).default(1000),
    PORT: z.coerce.number().int().default(4000),
    HOST: z.string().default("127.0.0.1"),
    RATE_LIMIT: z.coerce.number().int().min(1).max(60_000).default(30),
    TRUST_PROXY: z.string().min(1).optional(),
    STUCK_AFTER: z.coerce.number().int().min(1).default(5),
    MAX_FEE_GWEI: z
      .string()
      .regex(/^\d+(\.\d{1,9})?$/, "must be a number with at most 9 decimals")
      .default("100")
      .transform((v) => parseGwei(v))
      .refine((v) => v > 0n, "must be more than 0"),
    DATABASE_URL: z.string().optional(),
    DEV_TOOLS: flag,
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  })
  .safeParse(process.env);

if (!env.success) {
  // Names and reasons only. Never print the values: one of them is a private key.
  for (const issue of env.error.issues) console.error(`${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}
const c = env.data;
if (c.DEV_TOOLS && c.CHAIN_ID !== 31337) {
  console.error("DEV_TOOLS only works on a local chain (CHAIN_ID 31337).");
  process.exit(1);
}

const chain = connect(c.RPC_URL, c.CHAIN_ID);
const actual = await chain.client.getChainId();
if (actual !== c.CHAIN_ID) {
  console.error(`RPC_URL is on chain ${actual}, but CHAIN_ID is ${c.CHAIN_ID}.`);
  process.exit(1);
}

const server = createServer({
  db: await openDb(c.DATABASE_URL),
  chain,
  vault: {
    address: c.VAULT_ADDRESS as Address,
    token: c.TOKEN_ADDRESS as Address,
    payee: c.PAYEE_ADDRESS as Address,
  },
  relayerAccounts: c.RELAYER_PRIVATE_KEY.map((key) => privateKeyToAccount(key as Hex)),
  startBlock: c.START_BLOCK,
  confirmations: c.CONFIRMATIONS,
  logRange: c.LOG_RANGE,
  pollMs: c.POLL_MS,
  devTools: c.DEV_TOOLS,
  rateLimit: c.RATE_LIMIT,
  trustProxy: c.TRUST_PROXY,
  relayer: { stuckAfter: c.STUCK_AFTER, maxFeePerGas: c.MAX_FEE_GWEI },
  logLevel: c.LOG_LEVEL,
});

server.start();
await server.app.listen({ port: c.PORT, host: c.HOST });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void server.stop().then(() => process.exit(0)));
}
