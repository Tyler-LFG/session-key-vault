export type Article = { slug: string; title: string; summary: string; price: bigint; body: string[] };

const FIVE_CENTS = 50_000n;

/** Three short pieces about this project. Paying for one is the demo; reading it explains the demo. */
export const articles: Article[] = [
  {
    slug: "the-key-in-your-tab",
    title: "The key in your tab",
    summary: "What the temporary key can do, and what it can't even if someone steals it.",
    price: FIVE_CENTS,
    body: [
      "When you signed the card, your browser made a new key and kept it in this tab. It isn't your wallet's key. It is a separate one that your wallet has vouched for, in a message that says exactly how far the trust goes: who it may pay, how much at a time, how much in total, and until when.",
      "Opening this article used that key. The page signed “five cents, for this order” and sent it off, and your wallet was never asked. That is the whole appeal, and also the risk. A key that can act without asking can act for whoever is holding it.",
      "So assume it leaks. Say a browser extension reads it out of the tab. The thief can sign payments, but only to this shop, because the payee is part of what your wallet signed. They can't withdraw your balance or raise the limit, and they can't pay themselves. The worst they can do is buy you articles until the card is full.",
      "Closing the tab forgets the key. If you think it leaked before then, cancel the card. That works even for a card that has never been used, because the vault remembers the cancellation, not the card.",
    ],
  },
  {
    slug: "when-the-chain-changes-its-mind",
    title: "When the chain changes its mind",
    summary: "Recent blocks can be replaced. Here is how the ledger on this page keeps up.",
    price: FIVE_CENTS,
    body: [
      "A block that was on the chain a moment ago can stop being on it. Two valid blocks appear at nearly the same time, the network settles on one, and whatever was only in the other is undone. This is called a reorganisation. It is ordinary, and it is a good way to end up with a balance that no longer matches reality.",
      "The common mistake is to keep a balance column and add to it as events arrive. When a block is replaced, something has to work out what to subtract, in the right order, exactly once.",
      "The server behind this page doesn't store balances. It stores entries, each tied to the block it came from, and a balance is the sum of its entries. Before it adds a block it checks that the new block's parent is the newest one it has. If not, it deletes its newest block and looks again. The entries go with the block, so there is nothing to subtract.",
      "On a local chain you can watch this happen. Press “Replace the last blocks” under the ledger. Entries disappear, your punch comes off the card, and a few seconds later the same payment is mined again in a different block.",
    ],
  },
  {
    slug: "nobody-in-charge",
    title: "Nobody in charge",
    summary: "The vault has no admin and can't be upgraded. That costs something.",
    price: FIVE_CENTS,
    body: [
      "Most contracts that hold money have someone behind them who can pause, upgrade or rescue. It is a sensible thing to want. It also means every depositor is trusting that person's judgement, and their laptop.",
      "This vault has nobody. There is no owner and no pause switch, and the code can't be replaced. If the server goes offline, you can still withdraw or cancel your cards by calling the contract yourself.",
      "The cost is real. If there is a bug, nobody can fix it in place. The only remedy is to publish a new vault and ask people to move. For a small contract with one job, that trade is reasonable. For a large system that is still changing, an upgrade path behind a delay and several signers is often the better answer.",
      "The server isn't trusted much either. It pays the gas and delivers your payments, so it can be slow, or refuse. It can't invent a payment, because it never holds a key that could sign one. And each payment you sign carries its own deadline, so the server can't sit on it and use it next week.",
    ],
  },
];

export const articleBySlug = (slug: string) => articles.find((a) => a.slug === slug);
