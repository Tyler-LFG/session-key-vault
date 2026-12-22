"use client";

import { useState } from "react";
import { api, type Config, type HistoryItem } from "@/lib/api";
import { explain, money } from "@/lib/format";
import { useAction, type VaultState } from "@/lib/use-vault";

const LABELS = { deposit: "Added money", withdraw: "Withdrew", revoke: "Cancelled a card", revoke_all: "Cancelled every card" };

export function Ledger({ config, vault }: { config: Config; vault: VaultState }) {
  const { busy, problem, run } = useAction();
  const [replaced, setReplaced] = useState(0);
  const items = vault.history ?? [];
  const titleOf = (h: HistoryItem) =>
    h.kind === "spend" ? (config.articles.find((a) => a.slug === h.article)?.title ?? "A payment") : LABELS[h.kind];

  return (
    <section className="ledger" aria-labelledby="ledger-title">
      <h2 id="ledger-title">Ledger</h2>
      {vault.offline && <p className="problem" role="alert">Can't reach the server, so this may be out of date.</p>}
      {items.length === 0 ? (
        <p className="empty">Nothing here yet. Everything that moves your money shows up in this list.</p>
      ) : (
        <ul>
          {items.map((h) => (
            <li key={`${h.txHash}:${h.kind}`}>
              <span className="what">{titleOf(h)}</span>
              <span className="where">
                {h.confirmations < config.confirmations
                  ? `block ${h.block}, ${h.confirmations} of ${config.confirmations} confirmations`
                  : `block ${h.block}`}
              </span>
              <span className="amount">{BigInt(h.amount) === 0n ? "" : `${BigInt(h.amount) > 0n ? "+" : ""}${money(h.amount)}`}</span>
            </li>
          ))}
        </ul>
      )}
      {config.devTools && (
        <div className="reorg">
          <button
            disabled={!!busy}
            onClick={() => run("reorg", async () => setReplaced((await api.replaceBlocks()).replacedBlocks))}
          >
            Replace the last blocks
          </button>
          <p role="status">
            {replaced
              ? `Replaced ${replaced} blocks. Anything that was in them is gone until it is mined again.`
              : "Real chains sometimes do this. Try it right after paying, and watch the ledger and the card."}
          </p>
          {problem != null && <p className="problem" role="alert">{explain(problem)}</p>}
        </div>
      )}
    </section>
  );
}
