import type { Address, Hex } from "viem";

export type ArticleSummary = { slug: string; title: string; summary: string; price: string };
export type Config = {
  chainId: number;
  vault: Address;
  token: Address;
  payee: Address;
  confirmations: number;
  devTools: boolean;
  articles: ArticleSummary[];
};
export type OrderStatus = "awaiting_payment" | "submitted" | "confirming" | "paid" | "failed";
export type Order = {
  id: Hex;
  article: string;
  status: OrderStatus;
  confirmations: number;
  requiredConfirmations: number;
  error: string | null;
  body: string[] | null;
};
export type HistoryItem = {
  kind: "deposit" | "withdraw" | "spend" | "revoke" | "revoke_all";
  amount: string;
  article: string | null;
  txHash: Hex;
  block: number;
  confirmations: number;
  cursor: string;
};

export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { cache: "no-store", ...init });
  } catch {
    throw new ApiError("Offline", "Can't reach the server.");
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(body?.error?.code ?? "Unavailable", body?.error?.message ?? "Can't reach the server.");
  }
  return body as T;
}

const post = <T>(path: string, body: unknown) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  config: () => call<Config>("/config"),
  account: (address: Address) => call<{ balance: string; confirmed: string }>(`/accounts/${address}`),
  history: (address: Address) => call<{ items: HistoryItem[] }>(`/accounts/${address}/history?limit=12`),
  createOrder: (article: string) => post<{ id: Hex; price: string; token: string }>("/orders", { article }),
  order: (id: Hex, token: string) => call<Order>(`/orders/${id}`, { headers: { authorization: `Bearer ${token}` } }),
  pay: (id: Hex, payment: unknown) => post<Order>(`/orders/${id}/pay`, payment),
  replaceBlocks: () => post<{ replacedBlocks: number }>("/dev/reorg", { depth: 4 }),
};
