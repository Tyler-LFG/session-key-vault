import { grantIdOf, vaultDomain, vaultTypes, type Grant, type Spend } from "@vault/contracts";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/**
 * A signed grant plus the session key it names. It lives in sessionStorage, so it survives a reload and is
 * gone when the tab closes. Anything that can run code on this page can read it, which is why the grant
 * limits what the key can do.
 */
export type Card = { grant: Grant; grantId: Hex; ownerSignature: Hex; privateKey: Hex };
type SavedOrder = { id: Hex; token: string };

const read = <T>(key: string): T | null => {
  const text = sessionStorage.getItem(key);
  return text === null ? null : JSON.parse(text, (_, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));
};
const write = (key: string, value: unknown) =>
  sessionStorage.setItem(key, JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v)));

const scope = (vault: Address, owner: Address) => `${vault}:${owner}`.toLowerCase();

export const savedCard = {
  get: (vault: Address, owner: Address) => read<Card>(`card:${scope(vault, owner)}`),
  set: (vault: Address, card: Card) => write(`card:${scope(vault, card.grant.owner)}`, card),
  clear: (vault: Address, owner: Address) => sessionStorage.removeItem(`card:${scope(vault, owner)}`),
};

/** Orders are saved before they are paid, so trying again pays the same order and can't charge twice. */
export const savedOrder = {
  get: (vault: Address, owner: Address, article: string) => read<SavedOrder>(`order:${scope(vault, owner)}:${article}`),
  set: (vault: Address, owner: Address, article: string, order: SavedOrder) =>
    write(`order:${scope(vault, owner)}:${article}`, order),
  clear: (vault: Address, owner: Address, article: string) =>
    sessionStorage.removeItem(`order:${scope(vault, owner)}:${article}`),
};

/** Makes a fresh session key and asks the wallet to vouch for it. This is the only signature the owner gives. */
export async function signCard(o: {
  chainId: number;
  vault: Address;
  grant: Omit<Grant, "key">;
  sign: (data: {
    domain: ReturnType<typeof vaultDomain>;
    types: typeof vaultTypes;
    primaryType: "Grant";
    message: Grant;
  }) => Promise<Hex>;
}): Promise<Card> {
  const privateKey = generatePrivateKey();
  const grant: Grant = { ...o.grant, key: privateKeyToAccount(privateKey).address };
  const domain = vaultDomain(o.chainId, o.vault);
  const ownerSignature = await o.sign({ domain, types: vaultTypes, primaryType: "Grant", message: grant });
  return { grant, grantId: grantIdOf(grant), ownerSignature, privateKey };
}

/** Signs one payment with the session key. No wallet involved. */
export async function signPayment(
  card: Card,
  o: { chainId: number; vault: Address; orderId: Hex; amount: bigint; deadline: bigint },
) {
  const message: Spend = { grantId: card.grantId, orderId: o.orderId, amount: o.amount, deadline: o.deadline };
  const keySignature = await privateKeyToAccount(card.privateKey).signTypedData({
    domain: vaultDomain(o.chainId, o.vault),
    types: vaultTypes,
    primaryType: "Spend",
    message,
  });
  const { grant } = card;
  return {
    grant: {
      ...grant,
      maxPerSpend: String(grant.maxPerSpend),
      maxTotal: String(grant.maxTotal),
      expiresAt: String(grant.expiresAt),
      epoch: String(grant.epoch),
    },
    ownerSignature: card.ownerSignature,
    deadline: String(o.deadline),
    keySignature,
  };
}
