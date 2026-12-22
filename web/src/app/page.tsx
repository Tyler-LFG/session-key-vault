"use client";

import { useQuery } from "@tanstack/react-query";
import { Shop } from "@/components/shop";
import { api } from "@/lib/api";
import { explain } from "@/lib/format";

export default function Page() {
  const config = useQuery({ queryKey: ["config"], queryFn: api.config, retry: 5, retryDelay: 1000 });

  if (config.data) return <Shop config={config.data} />;
  return (
    <main className="notice">
      {config.isError ? (
        <>
          <h1>The shop isn't open</h1>
          <p>{explain(config.error)} Start everything with <code>pnpm dev</code>, then reload.</p>
        </>
      ) : (
        <p role="status">Opening the shop…</p>
      )}
    </main>
  );
}
