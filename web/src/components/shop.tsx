"use client";

import { useConnect, useConnection, useConnectors, useDisconnect } from "wagmi";
import type { Config } from "@/lib/api";
import { explain, money, shortAddress } from "@/lib/format";
import { useVault } from "@/lib/use-vault";
import { ArticleRow } from "./article-row";
import { CardPanel } from "./card-panel";
import { Ledger } from "./ledger";
import { MoneyPanel } from "./money-panel";

export function Shop({ config }: { config: Config }) {
  const { address } = useConnection();
  const disconnect = useDisconnect();
  const vault = useVault(config, address);
  const usable = vault.card && !vault.cardRevoked;
  const price = config.articles[0]!.price;

  return (
    <div className="shop">
      <header>
        <p className="name">Session-key vault</p>
        {address ? (
          <p className="who">
            <span className="mono">{shortAddress(address)}</span>{" "}
            <button className="link" onClick={() => disconnect.mutate({})}>Disconnect</button>
          </p>
        ) : (
          <p className="who">Test money on a local chain</p>
        )}
      </header>

      <section className="intro">
        <h1>Sign once, then just read.</h1>
        <p>
          Three short articles, {money(price)} each. Your wallet approves a card with a spending limit. After that,
          opening an article punches the card and your wallet stays closed.
        </p>
        {(vault.walletPrompts > 0 || vault.payments > 0) && (
          <dl className="tally" aria-label="Since you opened this page">
            <div><dt>Wallet prompts</dt><dd>{vault.walletPrompts}</dd></div>
            <div><dt>Payments</dt><dd>{vault.payments}</dd></div>
          </dl>
        )}
      </section>

      <aside>
        {address ? (
          <>
            <CardPanel config={config} vault={vault} />
            <MoneyPanel vault={vault} />
          </>
        ) : (
          <Connect />
        )}
      </aside>

      <section className="articles" aria-label="Articles">
        {!usable && <p className="hint">You need a signed card to open these.</p>}
        {config.articles.map((article) => (
          <ArticleRow key={`${address}:${article.slug}`} config={config} vault={vault} article={article} />
        ))}
      </section>

      {address && <Ledger config={config} vault={vault} />}

      <footer>
        <p>This code hasn't been audited. Don't put real money in it.</p>
      </footer>
    </div>
  );
}

function Connect() {
  const connect = useConnect();
  const connectors = useConnectors();
  const demo = connectors.find((c) => c.id === "demo")!;
  const browser = connectors.find((c) => c.id !== "demo");
  return (
    <div className="ticket blank">
      <h2>Start here</h2>
      <p>The demo wallet has test money in it and nothing to install.</p>
      <div className="stack">
        <button className="primary" onClick={() => connect.mutate({ connector: demo })}>Use the demo wallet</button>
        {browser && <button onClick={() => connect.mutate({ connector: browser })}>Use my browser wallet</button>}
      </div>
      {connect.error && (
        <p className="problem" role="alert">
          {(connect.error.name as string) === "ProviderNotFoundError"
            ? "No browser wallet found. The demo wallet works without one."
            : explain(connect.error)}
        </p>
      )}
    </div>
  );
}
