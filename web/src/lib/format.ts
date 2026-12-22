import { BaseError, UserRejectedRequestError } from "viem";
import { ApiError } from "./api";

/** Token amounts have six decimals. Works on integers throughout, so nothing is rounded on the way in. */
export function money(units: bigint | string): string {
  const n = BigInt(units);
  const abs = n < 0n ? -n : n;
  const cents = (abs + 5_000n) / 10_000n;
  return `${n < 0n ? "−" : ""}$${(cents / 100n).toLocaleString("en-US")}.${String(cents % 100n).padStart(2, "0")}`;
}

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** "3:58 PM", or "Wed 3:58 PM" when that isn't today. */
export function clockTime(seconds: bigint | number): string {
  const at = new Date(Number(seconds) * 1000);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString("en-US", { weekday: today ? undefined : "short", hour: "numeric", minute: "2-digit" });
}

const EXPLANATIONS: Record<string, string> = {
  InsufficientBalance: "There isn't enough money in the vault. Add some, then try again.",
  OverTotalLimit: "This card is used up. Get a new one, then try again.",
  OverSpendLimit: "This costs more than the card allows at a time.",
  GrantExpired: "This card has expired. Get a new one, then try again.",
  GrantIsRevoked: "This card was cancelled. Get a new one, then try again.",
  SpendExpired: "The payment took too long and ran out of time. You weren't charged. Try again.",
  OrderAlreadyPaid: "This order was already paid with a different amount, so it can't be used.",
};

export function explain(error: unknown): string {
  if (typeof error === "string") return EXPLANATIONS[error] ?? `The payment didn't go through (${error}).`;
  if (error instanceof ApiError) return EXPLANATIONS[error.code] ?? error.message;
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError)) return "You declined it in your wallet. Nothing changed.";
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}
