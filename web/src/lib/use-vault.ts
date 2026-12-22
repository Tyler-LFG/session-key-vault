"use client";

import { sessionVaultAbi, testUsdcAbi } from "@vault/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { Address, Hex } from "viem";
import { usePublicClient, useReadContract, useSignTypedData, useWriteContract } from "wagmi";
import { api, type Config } from "./api";
import { savedCard, signCard, type Card } from "./card";

const EVERY = 800;

/** Everything the page knows and can do about one reader's money and card. */
export function useVault(config: Config, owner: Address | undefined) {
  const client = usePublicClient()!;
  const { mutateAsync: writeContract } = useWriteContract();
  const { mutateAsync: signTypedData } = useSignTypedData();
  const [walletPrompts, setWalletPrompts] = useState(0);
  const [paidOrders, setPaidOrders] = useState<ReadonlySet<Hex>>(new Set());
  const [card, setCard] = useState<Card | null>(null);

  useEffect(() => setCard(owner ? savedCard.get(config.vault, owner) : null), [config.vault, owner]);

  const account = useQuery({
    queryKey: ["account", owner],
    queryFn: () => api.account(owner!),
    enabled: !!owner,
    refetchInterval: EVERY,
  });
  const history = useQuery({
    queryKey: ["history", owner],
    queryFn: () => api.history(owner!),
    enabled: !!owner,
    refetchInterval: EVERY,
  });
  const wallet = useReadContract({
    address: config.token,
    abi: testUsdcAbi,
    functionName: "balanceOf",
    args: owner && [owner],
    query: { enabled: !!owner, refetchInterval: EVERY },
  });
  const grant = useReadContract({
    address: config.vault,
    abi: sessionVaultAbi,
    functionName: "grantState",
    args: card ? [card.grantId] : undefined,
    query: { enabled: !!card, refetchInterval: EVERY },
  });

  /** Sends a transaction from the reader's own wallet, which will ask them, and waits for it to be mined. */
  const send = useCallback(
    async (request: object) => {
      setWalletPrompts((n) => n + 1);
      const hash = (await writeContract({ address: config.vault, abi: sessionVaultAbi, ...request } as never)) as Hex;
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status === "reverted") throw new Error("The transaction was mined but failed. Nothing moved.");
    },
    [client, config.vault, writeContract],
  );

  const token = { address: config.token, abi: testUsdcAbi };
  return {
    owner,
    card,
    /** Both count from when the page was opened. */
    walletPrompts,
    payments: paidOrders.size,
    countPayment: (order: Hex) => setPaidOrders((orders) => new Set(orders).add(order)),
    inVault: account.data && BigInt(account.data.balance),
    inWallet: wallet.data,
    spentOnCard: grant.data?.spent ?? 0n,
    cardRevoked: grant.data?.revoked ?? false,
    history: history.data?.items,
    offline: account.isError || history.isError,

    async deposit(amount: bigint) {
      if ((wallet.data ?? 0n) < amount) await send({ ...token, functionName: "mint", args: [owner!, amount] });
      await send({ ...token, functionName: "approve", args: [config.vault, amount] });
      await send({ functionName: "deposit", args: [amount] });
    },
    withdraw: (amount: bigint) => send({ functionName: "withdraw", args: [amount] }),

    async signCard(limits: { maxPerSpend: bigint; maxTotal: bigint; seconds: bigint }) {
      const [{ timestamp }, epoch] = await Promise.all([
        client.getBlock(),
        client.readContract({ address: config.vault, abi: sessionVaultAbi, functionName: "epochOf", args: [owner!] }),
      ]);
      setWalletPrompts((n) => n + 1);
      const signed = await signCard({
        chainId: config.chainId,
        vault: config.vault,
        grant: {
          owner: owner!,
          payee: config.payee,
          maxPerSpend: limits.maxPerSpend,
          maxTotal: limits.maxTotal,
          expiresAt: timestamp + limits.seconds,
          epoch,
        },
        sign: (data) => signTypedData(data as never),
      });
      savedCard.set(config.vault, signed);
      setCard(signed);
    },
    async cancelCard() {
      await send({ functionName: "revoke", args: [card!.grant] });
    },
    discardCard() {
      savedCard.clear(config.vault, owner!);
      setCard(null);
    },
  };
}

export type VaultState = ReturnType<typeof useVault>;

/** Runs one action at a time and keeps the reason if it fails. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const run = async (name: string, action: () => Promise<unknown>) => {
    setBusy(name);
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(error);
    } finally {
      setBusy(null);
    }
  };
  return { busy, problem, run };
}
