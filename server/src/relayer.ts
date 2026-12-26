import { sessionVaultAbi, type Grant } from "@vault/contracts";
import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  type Hex,
  type LocalAccount,
} from "viem";
import type { Chain, Vault } from "./chain.ts";
import type { Db } from "./db.ts";

/** Generous: a first payment costs about 125k gas, and a contract wallet's signature check costs more. */
const GAS_LIMIT = 500_000n;
const MAX_ATTEMPTS = 5;

type Payment = {
  order_id: string;
  owner: string;
  calldata: Hex;
  status: "queued" | "sent" | "failed";
  attempts: number;
  nonce: string | number | null;
  raw_tx: Hex | null;
  tx_hash: Hex | null;
  error: string | null;
};

/** The contract would reject this payment. `code` is the name of the contract error. */
export class PaymentRejected extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`The vault rejected the payment: ${code}`);
    this.code = code;
  }
}

/**
 * Submits signed payments and pays their gas.
 *
 * Every transaction is signed and saved before it is broadcast. After a crash the same bytes go out again,
 * so a restart cannot turn one payment into two. Whether an order is paid is never decided here: that is
 * read from `Spent` events, because anyone may submit a signed payment and beat us to it.
 */
export class Relayer {
  readonly #db: Db;
  readonly #chain: Chain;
  readonly #vault: Vault;
  readonly #account: LocalAccount;

  constructor(db: Db, chain: Chain, vault: Vault, account: LocalAccount) {
    this.#db = db;
    this.#chain = chain;
    this.#vault = vault;
    this.#account = account;
  }

  /**
   * Checks a payment against the contract and queues it. Submitting the same order again changes nothing,
   * unless the earlier attempt failed, in which case the new one replaces it.
   */
  async accept(p: {
    orderId: Hex;
    price: bigint;
    grant: Grant;
    ownerSignature: Hex;
    deadline: bigint;
    keySignature: Hex;
    grantId: Hex;
  }): Promise<void> {
    const existing = await this.status(p.orderId);
    if (existing && existing.status !== "failed") return;

    // The owner's signature goes along every time. The contract only needs it once, but the transaction
    // that first used it can still be removed by a reorg.
    const calldata = encodeFunctionData({
      abi: sessionVaultAbi,
      functionName: "spend",
      args: [
        p.grant,
        p.ownerSignature,
        { grantId: p.grantId, orderId: p.orderId, amount: p.price, deadline: p.deadline },
        p.keySignature,
      ],
    });
    await this.#simulate(calldata);
    await this.#db.query(
      `insert into payments (order_id, owner, calldata, status) values ($1, $2, $3, 'queued')
       on conflict (order_id) do update
         set owner = excluded.owner, calldata = excluded.calldata, status = 'queued',
             attempts = 0, nonce = null, raw_tx = null, tx_hash = null, error = null
         where payments.status = 'failed'`,
      [p.orderId, p.grant.owner.toLowerCase(), calldata],
    );
  }

  async status(orderId: string): Promise<Payment | null> {
    const [row] = await this.#db.query<Payment>("select * from payments where order_id = $1", [orderId]);
    return row ?? null;
  }

  /** One pass over everything unfinished. Must not run concurrently with itself. */
  async tick(): Promise<void> {
    await this.#followUp();
    const queued = await this.#db.query<Payment>("select * from payments where status = 'queued' order by created_at");
    for (const payment of queued) await this.#send(payment);
  }

  /**
   * Looks at every payment we sent that has no matching event in the chain as indexed so far. Also at those
   * that do have one but still hold a nonce, because someone else submitted them first: until our own
   * transaction is mined too, nothing after it can be.
   */
  async #followUp(): Promise<void> {
    const used = await this.#chain.client.getTransactionCount({ address: this.#account.address });
    const open = await this.#db.query<Payment & { settled: boolean }>(
      `select * from (
         select p.*, exists (
           select 1 from events e
           where e.kind = 'spend' and e.order_id = p.order_id and e.account = p.owner
             and e.payee = $1 and e.amount = o.price) as settled
         from payments p join orders o on o.id = p.order_id
         where p.status = 'sent') as sent
       where not settled or nonce >= $2
       order by nonce`,
      [this.#vault.payee.toLowerCase(), used],
    );

    let expected = used;
    for (const payment of open) {
      const nonce = Number(payment.nonce);
      const receipt = await this.#receipt(payment.tx_hash!);
      if (receipt) {
        // Our transaction is in a block. If the index has not reached that block yet, wait for it. If it
        // has, and there is still no event, the transaction reverted.
        if (!payment.settled && receipt.status === "reverted" && (await this.#indexedUpTo()) >= receipt.blockNumber) {
          await this.#requeue(payment);
        }
      } else if (nonce < used || nonce > expected) {
        // Another transaction took this nonce, or a reorg removed one before it. This payment can never be
        // mined as signed, so sign it again. The vault charges an order at most once, even if both land.
        if (!payment.settled) await this.#requeue(payment);
      } else {
        await this.#broadcast(payment.raw_tx!, payment.tx_hash!);
        expected = nonce + 1;
      }
    }
  }

  async #send(payment: Payment): Promise<void> {
    try {
      await this.#simulate(payment.calldata);
    } catch (error) {
      if (!(error instanceof PaymentRejected)) throw error;
      // It was good when we first sent it, so a reorg may have removed the deposit it draws on. Deposits
      // usually come back within a few blocks. Keep it queued: once its deadline passes it fails as expired.
      if (error.code === "InsufficientBalance" && payment.attempts > 0) return;
      return this.#fail(payment, error.code);
    }

    const nonce = await this.#nextNonce();
    const fees = await this.#chain.client.estimateFeesPerGas();
    const rawTx = await this.#account.signTransaction({
      type: "eip1559",
      chainId: this.#chain.chain.id,
      to: this.#vault.address,
      data: payment.calldata,
      gas: GAS_LIMIT,
      nonce,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
    const txHash = keccak256(rawTx);

    // Save first, broadcast second.
    await this.#db.query(
      `update payments set status = 'sent', nonce = $2, raw_tx = $3, tx_hash = $4, attempts = attempts + 1
       where order_id = $1`,
      [payment.order_id, nonce, rawTx, txHash],
    );
    await this.#broadcast(rawTx, txHash);
  }

  /** The first nonce that is neither used on-chain nor reserved by a payment we have already signed. */
  async #nextNonce(): Promise<number> {
    let next = await this.#chain.client.getTransactionCount({ address: this.#account.address });
    const reserved = await this.#db.query<{ nonce: string | number }>(
      "select nonce from payments where status = 'sent' and nonce >= $1 order by nonce",
      [next],
    );
    for (const { nonce } of reserved) if (Number(nonce) === next) next++;
    return next;
  }

  async #broadcast(rawTx: Hex, txHash: Hex): Promise<void> {
    if (await this.#isKnown(txHash)) return;
    await this.#chain.client.sendRawTransaction({ serializedTransaction: rawTx });
  }

  async #isKnown(hash: Hex): Promise<boolean> {
    try {
      await this.#chain.client.getTransaction({ hash });
      return true;
    } catch (error) {
      if (error instanceof TransactionNotFoundError) return false;
      throw error;
    }
  }

  async #receipt(hash: Hex) {
    try {
      return await this.#chain.client.getTransactionReceipt({ hash });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    }
  }

  async #indexedUpTo(): Promise<bigint> {
    const [row] = await this.#db.query<{ tip: string }>("select coalesce(max(number), -1)::text as tip from blocks");
    return BigInt(row!.tip);
  }

  /** Throws `PaymentRejected` if the contract would refuse the payment right now. */
  async #simulate(calldata: Hex): Promise<void> {
    const { args } = decodeFunctionData({ abi: sessionVaultAbi, data: calldata });
    try {
      await this.#chain.client.simulateContract({
        address: this.#vault.address,
        abi: sessionVaultAbi,
        functionName: "spend",
        args: args as never,
        account: this.#account,
      });
    } catch (error) {
      const revert = error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError);
      if (revert instanceof ContractFunctionRevertedError) {
        throw new PaymentRejected(revert.data?.errorName ?? "Reverted");
      }
      throw error;
    }
  }

  async #requeue(payment: Payment): Promise<void> {
    if (payment.attempts >= MAX_ATTEMPTS) return this.#fail(payment, "TooManyAttempts");
    await this.#db.query(
      "update payments set status = 'queued', nonce = null, raw_tx = null, tx_hash = null where order_id = $1",
      [payment.order_id],
    );
  }

  async #fail(payment: Payment, code: string): Promise<void> {
    await this.#db.query("update payments set status = 'failed', error = $2 where order_id = $1", [
      payment.order_id,
      code,
    ]);
  }
}
