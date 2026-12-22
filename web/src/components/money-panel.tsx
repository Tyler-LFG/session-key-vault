"use client";

import { explain, money } from "@/lib/format";
import { useAction, type VaultState } from "@/lib/use-vault";

export function MoneyPanel({ vault }: { vault: VaultState }) {
  const { busy, problem, run } = useAction();
  const inVault = vault.inVault ?? 0n;
  return (
    <section className="money" aria-label="Your money">
      <dl>
        <div><dt>In the vault</dt><dd data-testid="in-vault">{vault.inVault === undefined ? "…" : money(inVault)}</dd></div>
        <div><dt>In your wallet</dt><dd>{vault.inWallet === undefined ? "…" : money(vault.inWallet)}</dd></div>
      </dl>
      {inVault > 0n && (
        <div className="row">
          <button disabled={!!busy} onClick={() => run("add", () => vault.deposit(1_000_000n))}>
            {busy === "add" ? "Adding…" : "Add $1.00"}
          </button>
          <button disabled={!!busy} onClick={() => run("withdraw", () => vault.withdraw(inVault))}>
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw everything"}
          </button>
        </div>
      )}
      {problem != null && <p className="problem" role="alert">{explain(problem)}</p>}
    </section>
  );
}
