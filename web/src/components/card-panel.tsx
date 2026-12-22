"use client";

import { useEffect, useState } from "react";
import type { Config } from "@/lib/api";
import { explain, money, shortAddress, clockTime } from "@/lib/format";
import { useAction, type VaultState } from "@/lib/use-vault";

const SIZES = [2, 5, 10];
const DURATIONS: [label: string, seconds: bigint][] = [
  ["15 minutes", 900n],
  ["1 hour", 3600n],
  ["1 day", 86_400n],
];

/** Walks through the three things that have to happen: money in, card signed, card used. */
export function CardPanel({ config, vault }: { config: Config; vault: VaultState }) {
  const price = BigInt(config.articles[0]!.price);
  if (vault.card) return <SignedCard price={price} vault={vault} />;
  if (vault.inVault === undefined) return <div className="ticket blank" aria-busy="true" />;
  if (vault.inVault < price) return <AddMoneyFirst vault={vault} />;
  return <NewCard config={config} vault={vault} price={price} />;
}

function AddMoneyFirst({ vault }: { vault: VaultState }) {
  const { busy, problem, run } = useAction();
  return (
    <div className="ticket blank">
      <h2>Put some money in</h2>
      <p>
        Articles are paid from your balance in the vault. Your wallet will ask twice: once to allow the transfer, once to
        make it.
      </p>
      <button className="primary" disabled={!!busy} onClick={() => run("deposit", () => vault.deposit(1_000_000n))}>
        {busy ? "Adding…" : "Add $1.00"}
      </button>
      {problem != null && <p className="problem" role="alert">{explain(problem)}</p>}
    </div>
  );
}

function NewCard({ config, vault, price }: { config: Config; vault: VaultState; price: bigint }) {
  const [size, setSize] = useState(5);
  const [duration, setDuration] = useState(1);
  const { busy, problem, run } = useAction();
  const [, seconds] = DURATIONS[duration]!;
  return (
    <form
      className="ticket blank"
      onSubmit={(e) => {
        e.preventDefault();
        void run("sign", () => vault.signCard({ maxPerSpend: price, maxTotal: price * BigInt(size), seconds }));
      }}
    >
      <h2>Sign a card</h2>
      <fieldset>
        <legend>It can spend at most</legend>
        <div className="choices">
          {SIZES.map((n) => (
            <label key={n}>
              <input type="radio" name="size" checked={size === n} onChange={() => setSize(n)} />
              <span>{money(price * BigInt(n))}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>It stops working after</legend>
        <div className="choices">
          {DURATIONS.map(([label], i) => (
            <label key={label}>
              <input type="radio" name="duration" checked={duration === i} onChange={() => setDuration(i)} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <p>
        It can only pay this shop, <span className="mono">{shortAddress(config.payee)}</span>, up to {money(price)} at a
        time. Signing is free.
      </p>
      <button className="primary" disabled={!!busy}>{busy ? "Check your wallet…" : "Sign the card"}</button>
      {problem != null && <p className="problem" role="alert">{explain(problem)}</p>}
    </form>
  );
}

function SignedCard({ vault, price }: { vault: VaultState; price: bigint }) {
  const { grant } = vault.card!;
  const { busy, problem, run } = useAction();
  const now = useNow();
  const slots = Number(grant.maxTotal / price);
  const punched = Number(vault.spentOnCard / price);
  const expired = now > Number(grant.expiresAt);
  const over = vault.cardRevoked ? "Cancelled" : expired ? "Expired" : punched >= slots ? "Used up" : null;

  return (
    <div className={over ? "ticket card over" : "ticket card"} data-testid="card">
      <div className="card-head">
        <h2>{over ?? "Reading card"}</h2>
        <p>{money(grant.maxTotal)}</p>
      </div>
      <ol className="holes" aria-label={`${punched} of ${slots} punched`}>
        {Array.from({ length: slots }, (_, i) => (
          <li key={i} className={i < punched ? "punched" : undefined} aria-hidden>
            <span>{i + 1}</span>
          </li>
        ))}
      </ol>
      <dl>
        <div><dt>Pays only</dt><dd className="mono">{shortAddress(grant.payee)}</dd></div>
        <div><dt>At a time</dt><dd>{money(grant.maxPerSpend)}</dd></div>
        <div><dt>Until</dt><dd>{clockTime(grant.expiresAt)}</dd></div>
        <div><dt>Left</dt><dd>{money(grant.maxTotal - vault.spentOnCard)}</dd></div>
      </dl>
      {over ? (
        <button className="on-card" onClick={vault.discardCard}>Get a new card</button>
      ) : (
        <button className="on-card" disabled={!!busy} onClick={() => run("cancel", vault.cancelCard)}>
          {busy ? "Cancelling…" : "Cancel this card"}
        </button>
      )}
      {problem != null && <p className="problem" role="alert">{explain(problem)}</p>}
    </div>
  );
}

function useNow() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 5_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
