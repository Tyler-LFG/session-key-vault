"use client";

import { useEffect, useRef, useState } from "react";
import type { WalletRequest } from "@/lib/demo-wallet";
import { demoWallet } from "@/lib/wagmi";

type Pending = { request: WalletRequest; answer: (yes: boolean) => void };

/** The demo wallet's own window. A browser wallet brings its own. */
export function WalletPrompt() {
  const [pending, setPending] = useState<Pending | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    demoWallet.onAsk((request) => new Promise((resolve) => setPending({ request, answer: resolve })));
  }, []);
  useEffect(() => {
    if (pending) dialog.current?.showModal();
    else dialog.current?.close();
  }, [pending]);

  const answer = (yes: boolean) => {
    pending?.answer(yes);
    setPending(null);
  };

  return (
    <dialog ref={dialog} className="wallet" aria-labelledby="wallet-title" onCancel={() => answer(false)}>
      {pending && (
        <>
          <p className="wallet-name">Demo wallet</p>
          <h2 id="wallet-title">{pending.request.title}</h2>
          <dl>
            {pending.request.rows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <div className="row">
            <button className="primary" onClick={() => answer(true)}>Approve</button>
            <button onClick={() => answer(false)}>Decline</button>
          </div>
        </>
      )}
    </dialog>
  );
}
