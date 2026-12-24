import { isIPv6 } from "node:net";

const MINUTE = 60_000;

/**
 * Lets each visitor make `perMinute` requests at once, and hands them back one at a time over the next minute.
 * Kept in memory, so a restart forgets it and two servers would each count on their own.
 */
export class RateLimit {
  /** For each visitor, when they will have their whole allowance back. */
  private readonly fullAt = new Map<string, number>();
  private readonly interval: number;
  private readonly burst: number;
  private readonly now: () => number;
  private sweepAt = 0;

  /** The clock counts milliseconds. The default one never jumps when the system time is corrected. */
  constructor(perMinute: number, now: () => number = () => performance.now()) {
    this.interval = Math.ceil(MINUTE / perMinute);
    this.burst = this.interval * (perMinute - 1);
    this.now = now;
  }

  /** Counts one request. Returns 0 to let it through, or how many seconds to wait. A refused request isn't counted. */
  take(visitor: string): number {
    const now = Math.floor(this.now());
    this.sweep(now);
    const fullAt = Math.max(this.fullAt.get(visitor) ?? now, now);
    const wait = fullAt - now - this.burst;
    if (wait > 0) return Math.ceil(wait / 1000);
    this.fullAt.set(visitor, fullAt + this.interval);
    return 0;
  }

  /** How many visitors are being remembered. */
  get size(): number {
    return this.fullAt.size;
  }

  /** Someone with their whole allowance is the same as someone new, so there is no need to remember them. */
  private sweep(now: number): void {
    if (now < this.sweepAt) return;
    for (const [visitor, fullAt] of this.fullAt) if (fullAt <= now) this.fullAt.delete(visitor);
    this.sweepAt = now + MINUTE;
  }
}

/** One home or server usually has a whole /64 of IPv6 addresses, so those count as one visitor. */
export function visitorOf(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const address = ip.split("%")[0]!;
  if (!isIPv6(address)) return ip;
  const [head = "", tail] = address.toLowerCase().split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? [] : tail.split(":");
    // An IPv4 address at the end takes the place of two groups.
    const length = after.length + (tail.includes(".") ? 1 : 0);
    while (groups.length + length < 8) groups.push("0");
    groups.push(...after);
  }
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}
