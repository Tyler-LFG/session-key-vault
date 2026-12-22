import { createConfig, http, injected } from "wagmi";
import { foundry } from "wagmi/chains";
import { RPC_URL, createDemoWallet } from "./demo-wallet";

export const demoWallet = createDemoWallet();

export const wagmiConfig = createConfig({
  chains: [foundry],
  connectors: [
    injected({ target: { id: "demo", name: "Demo wallet", provider: demoWallet.provider as never } }),
    injected(),
  ],
  // Blocks can be replaced here on purpose, so never serve an old block number from cache.
  cacheTime: 0,
  pollingInterval: 500,
  transports: { [foundry.id]: http(RPC_URL) },
  ssr: true,
});
