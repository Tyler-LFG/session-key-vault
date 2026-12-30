// Starts a local chain, deploys the vault, then runs the server and the web app against it.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { deployLocal, localAccounts, privateKeyOf, startAnvil } from "@vault/contracts/local";

const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const RPC_PORT = port("RPC_PORT", 8545);
const API_PORT = port("API_PORT", 4000);
const WEB_PORT = port("WEB_PORT", 3000);

const isFree = (p: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(p, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
for (const [name, p] of Object.entries({ RPC_PORT, API_PORT, WEB_PORT })) {
  if (!(await isFree(p))) {
    console.error(`Port ${p} is already in use. Choose another with ${name}=<port> pnpm dev`);
    process.exit(1);
  }
}

const children: ChildProcess[] = [];
let stopping = false;
const stop = (code: number) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  anvil?.stop();
  setTimeout(() => process.exit(code), 500);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(0));

const anvil = await startAnvil({ port: RPC_PORT, blockTime: 1 });
console.log("Local chain is up. Deploying…");
const deployed = await deployLocal(anvil.rpcUrl);

const run = (name: string, dir: string, args: string[], env: Record<string, string>) => {
  const cwd = fileURLToPath(new URL(`../${dir}`, import.meta.url));
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit" });
  child.once("exit", (code) => {
    if (!stopping) console.error(`${name} stopped (exit code ${code}).`);
    stop(code ?? 1);
  });
  children.push(child);
};

run("server", "server", ["src/main.ts"], {
  RPC_URL: anvil.rpcUrl,
  CHAIN_ID: "31337",
  VAULT_ADDRESS: deployed.vault,
  TOKEN_ADDRESS: deployed.token,
  PAYEE_ADDRESS: localAccounts.payee.address,
  RELAYER_PRIVATE_KEY: [localAccounts.relayer, localAccounts.relayer2].map(privateKeyOf).join(","),
  START_BLOCK: String(deployed.startBlock),
  CONFIRMATIONS: "2",
  POLL_MS: "250",
  PORT: String(API_PORT),
  DEV_TOOLS: "true",
  LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
});
run("web", "web", ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)], {
  API_URL: `http://127.0.0.1:${API_PORT}`,
  NEXT_PUBLIC_RPC_URL: anvil.rpcUrl,
});
console.log(`\n  Open http://localhost:${WEB_PORT}\n`);
