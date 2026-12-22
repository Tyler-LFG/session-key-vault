import { hashStruct, type Address, type Hex } from "viem";

export { sessionVaultAbi, testUsdcAbi } from "./abi.generated.ts";

export type Grant = {
  owner: Address;
  key: Address;
  payee: Address;
  maxPerSpend: bigint;
  maxTotal: bigint;
  expiresAt: bigint;
  epoch: bigint;
};

export type Spend = {
  grantId: Hex;
  orderId: Hex;
  amount: bigint;
  deadline: bigint;
};

/** The EIP-712 types signed by the owner's wallet and by the session key. They must match the contract. */
export const vaultTypes = {
  Grant: [
    { name: "owner", type: "address" },
    { name: "key", type: "address" },
    { name: "payee", type: "address" },
    { name: "maxPerSpend", type: "uint128" },
    { name: "maxTotal", type: "uint128" },
    { name: "expiresAt", type: "uint64" },
    { name: "epoch", type: "uint64" },
  ],
  Spend: [
    { name: "grantId", type: "bytes32" },
    { name: "orderId", type: "bytes32" },
    { name: "amount", type: "uint128" },
    { name: "deadline", type: "uint64" },
  ],
} as const;

export const vaultDomain = (chainId: number, vault: Address) =>
  ({ name: "SessionVault", version: "1", chainId, verifyingContract: vault }) as const;

export const grantIdOf = (grant: Grant): Hex =>
  hashStruct({ types: vaultTypes, primaryType: "Grant", data: grant });
