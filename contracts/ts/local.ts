// Everything needed to run against a throwaway chain on this machine. Never used in production.
import { spawn, type ChildProcess } from "node:child_process";
import { createTestClient, createWalletClient, http, publicActions, walletActions, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { testUsdcAbi } from "./abi.generated.ts";
import { sessionVaultAbi } from "./abi.generated.ts";
import { sessionVaultBytecode, testUsdcBytecode } from "./bytecode.generated.ts";

/** Anvil's public test mnemonic. Everyone knows these keys, so they must never hold real money. */
const MNEMONIC = "test test test test test test test test test test test junk";
const account = (index: number) => mnemonicToAccount(MNEMONIC, { addressIndex: index });

export const localAccounts = {
  deployer: account(0),
  relayer: account(1),
  payee: account(2),
  reader: account(3),
  other: account(4),
  relayer2: account(5),
};

export const privateKeyOf = (a: { getHdKey(): { privateKey: Uint8Array | null } }): Hex =>
  `0x${Buffer.from(a.getHdKey().privateKey!).toString("hex")}`;

export const localClient = (rpcUrl: string) =>
  createTestClient({ chain: foundry, mode: "anvil", transport: http(rpcUrl), cacheTime: 0, pollingInterval: 50 })
    .extend(publicActions)
    .extend(walletActions);

export type LocalClient = ReturnType<typeof localClient>;

/** Starts anvil. Without `blockTime` it mines one block per transaction, which keeps tests deterministic. */
export async function startAnvil({ port, blockTime }: { port: number; blockTime?: number }) {
  const rpcUrl = `http://127.0.0.1:${port}`;
  const args = ["--port", String(port), "--silent", ...(blockTime ? ["--block-time", String(blockTime)] : [])];
  const child: ChildProcess = spawn("anvil", args, { stdio: ["ignore", "ignore", "inherit"] });
  let failure: Error | undefined;
  child.once("error", (e: NodeJS.ErrnoException) => {
    failure = e.code === "ENOENT" ? new Error("anvil not found. Install Foundry: https://getfoundry.sh") : e;
  });
  child.once("exit", (code) => {
    failure ??= new Error(`anvil exited with code ${code}. Is port ${port} already in use?`);
  });

  const client = localClient(rpcUrl);
  for (let i = 0; i < 100; i++) {
    if (failure) throw failure;
    if (await client.getChainId().catch(() => null)) return { rpcUrl, client, stop: () => void child.kill() };
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill();
  throw new Error("anvil did not start within 5 seconds");
}

export async function deployLocal(rpcUrl: string): Promise<{ token: Address; vault: Address; startBlock: number }> {
  const client = localClient(rpcUrl);
  const wallet = createWalletClient({ account: localAccounts.deployer, chain: foundry, transport: http(rpcUrl) });
  const startBlock = Number(await client.getBlockNumber()) + 1;

  const deployed = async (hash: Hex) => (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  const token = await deployed(await wallet.deployContract({ abi: testUsdcAbi, bytecode: testUsdcBytecode }));
  const vault = await deployed(
    await wallet.deployContract({ abi: sessionVaultAbi, bytecode: sessionVaultBytecode, args: [token] }),
  );
  const hash = await wallet.writeContract({
    address: token,
    abi: testUsdcAbi,
    functionName: "mint",
    args: [localAccounts.reader.address, 25_000_000n],
  });
  await client.waitForTransactionReceipt({ hash });
  return { token, vault, startBlock };
}
