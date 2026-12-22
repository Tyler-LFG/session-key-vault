import { sessionVaultAbi, testUsdcAbi } from "@vault/contracts";
import {
  UserRejectedRequestError,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  http,
  type Hex,
  type TypedDataDefinition,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? "http://127.0.0.1:8545";

/** What the wallet is being asked to approve, in the shape the prompt shows it. */
export type WalletRequest = { title: string; rows: [label: string, value: string][] };
type Ask = (request: WalletRequest) => Promise<boolean>;

/** Anvil's fourth public test account. The key is known to everyone, so it only works on a local chain. */
const account = mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: 3 });

/**
 * A stand-in for a browser wallet, so that the demo runs without installing one. Like a real wallet it asks
 * before it signs anything, which is what makes the difference between the two kinds of payment visible.
 */
export function createDemoWallet() {
  const reader = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
  const signer = createWalletClient({ account, chain: foundry, transport: http(RPC_URL) });
  let ask: Ask = async () => false;
  // Remembered for the tab, so that a reload doesn't sign the reader out.
  const connection = {
    get: () => sessionStorage.getItem("demo-wallet") === "connected",
    set: (on: boolean) => sessionStorage.setItem("demo-wallet", on ? "connected" : "no"),
  };

  const approve = async (request: WalletRequest) => {
    if (!(await ask(request))) throw new UserRejectedRequestError(new Error("declined"));
  };

  const provider = {
    on() {},
    removeListener() {},
    async request({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> {
      switch (method) {
        case "eth_requestAccounts":
          connection.set(true);
          return [account.address];
        case "eth_accounts":
          return connection.get() ? [account.address] : [];
        case "eth_chainId":
          return `0x${foundry.id.toString(16)}`;
        case "wallet_requestPermissions":
          connection.set(true);
          return [{ parentCapability: "eth_accounts", caveats: [{ value: [account.address] }] }];
        case "wallet_revokePermissions":
          connection.set(false);
          return null;
        case "wallet_switchEthereumChain":
          return null;
        case "eth_signTypedData_v4": {
          const { EIP712Domain: _, ...types } = JSON.parse(params[1] as string).types;
          const data = { ...JSON.parse(params[1] as string), types } as TypedDataDefinition;
          await approve({
            title: `Sign “${data.primaryType}” for ${data.domain?.name}`,
            rows: Object.entries(data.message as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          });
          return account.signTypedData(data);
        }
        case "eth_sendTransaction": {
          const tx = params[0] as { to: Hex; data: Hex };
          const call = decodeFunctionData({ abi: [...sessionVaultAbi, ...testUsdcAbi], data: tx.data });
          await approve({
            title: `Send a transaction: ${call.functionName}`,
            rows: [["contract", tx.to], ...(call.args ?? []).map((a, i): [string, string] => [`argument ${i + 1}`, describe(a)])],
          });
          return signer.sendTransaction({ to: tx.to, data: tx.data });
        }
        default:
          return reader.request({ method, params } as never);
      }
    },
  };
  return { provider, onAsk: (handler: Ask) => void (ask = handler) };
}

const describe = (value: unknown): string =>
  typeof value === "object" && value !== null
    ? Object.entries(value).map(([k, v]) => `${k}: ${String(v)}`).join("\n")
    : String(value);
