import type { NextConfig } from "next";

const config: NextConfig = {
  // Next writes an AGENTS.md into the project unless both of these are off.
  agentRules: false,
  experimental: { agentUpgrade: false },
  devIndicators: false,
  transpilePackages: ["@vault/contracts"],
  // The browser only ever talks to this origin, so the API needs no CORS rules.
  rewrites: async () => [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://127.0.0.1:4000"}/:path*` }],
};

export default config;
