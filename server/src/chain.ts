import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";

export function connect(rpcUrl: string, chainId: number) {
  const chain = defineChain({
    id: chainId,
    name: `chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const transport = http(rpcUrl, { retryCount: 2, timeout: 10_000 });
  return {
    chain,
    // cacheTime 0: during a reorg a cached block number would be wrong.
    client: createPublicClient({ chain, transport, cacheTime: 0 }),
    wallet: (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport }),
  };
}

export type Chain = ReturnType<typeof connect>;
export type Vault = { address: Address; token: Address; payee: Address };
export type { Address, Hex };
