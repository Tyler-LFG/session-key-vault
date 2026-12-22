"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Hex } from "viem";
import { usePublicClient } from "wagmi";
import { ApiError, api, type ArticleSummary, type Config, type Order } from "@/lib/api";
import { savedOrder, signPayment } from "@/lib/card";
import { explain, money } from "@/lib/format";
import { useAction, type VaultState } from "@/lib/use-vault";

const TEN_MINUTES = 600n;

export function ArticleRow({ config, vault, article }: { config: Config; vault: VaultState; article: ArticleSummary }) {
  const client = usePublicClient()!;
  const { owner, card } = vault;
  const [order, setOrder] = useState<{ id: Hex; token: string } | null>(null);
  const [open, setOpen] = useState(true);
  const { busy, problem, run } = useAction();

  useEffect(() => setOrder(owner ? savedOrder.get(config.vault, owner, article.slug) : null), [config.vault, owner, article.slug]);

  const { data: status, error: lost, refetch } = useQuery({
    queryKey: ["order", order?.id],
    queryFn: () => api.order(order!.id, order!.token),
    enabled: !!order,
    // Once the article is here it is yours. Until then, keep looking.
    refetchInterval: (q) => (q.state.data?.status === "paid" ? false : 500),
  });

  const forget = () => {
    savedOrder.clear(config.vault, owner!, article.slug);
    setOrder(null);
  };
  // The server no longer knows this order, for example because the local chain was started again.
  useEffect(() => {
    if (lost instanceof ApiError && lost.code === "OrderNotFound") forget();
  });

  const buy = () =>
    run("pay", async () => {
      let current = status?.error === "OrderAlreadyPaid" ? null : order;
      if (!current) {
        current = await api.createOrder(article.slug);
        savedOrder.set(config.vault, owner!, article.slug, current);
      }
      const { timestamp } = await client.getBlock();
      const payment = await signPayment(card!, {
        chainId: config.chainId,
        vault: config.vault,
        orderId: current.id,
        amount: BigInt(article.price),
        deadline: timestamp + TEN_MINUTES,
      });
      await api.pay(current.id, payment);
      vault.countPayment(current.id);
      setOrder(current);
      await refetch();
    });

  const body = status?.body;
  const failed = status?.status === "failed" ? status.error : null;
  const waiting = !!busy || status?.status === "submitted" || status?.status === "confirming";
  const usable = card && !vault.cardRevoked;

  return (
    <article className={body && open ? "open" : undefined}>
      <div className="article-head">
        <div>
          <h2>{article.title}</h2>
          <p>{article.summary}</p>
        </div>
        {body ? (
          <button onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Close" : "Read"}</button>
        ) : (
          <button className="primary" disabled={!usable || waiting} onClick={buy}>
            {waiting ? "Paying…" : failed || problem ? "Try again" : `Open for ${money(article.price)}`}
          </button>
        )}
      </div>
      {!body && waiting && <p className="progress" role="status">{progress(status)}</p>}
      {!body && !waiting && (problem ?? failed) != null && (
        <p className="problem" role="alert">{explain(problem ?? failed)}</p>
      )}
      {body && open && (
        <div className="prose">
          {body.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
        </div>
      )}
    </article>
  );
}

function progress(order: Order | undefined): string {
  if (order?.status !== "confirming") return "Sent. Waiting for it to be mined.";
  const more = order.requiredConfirmations - order.confirmations;
  return `Mined. Waiting for ${more} more ${more === 1 ? "block" : "blocks"} on top.`;
}
