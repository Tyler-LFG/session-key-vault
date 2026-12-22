import { expect, test, type Page } from "@playwright/test";

const wallet = (page: Page) => page.getByRole("dialog");
const approve = async (page: Page) => {
  await wallet(page).getByRole("button", { name: "Approve" }).click();
};
const card = (page: Page) => page.getByTestId("card");
const punched = (page: Page, n: number, of: number) => expect(card(page).getByLabel(`${n} of ${of} punched`)).toBeVisible();
const article = (page: Page, title: string) =>
  page.getByRole("article").filter({ has: page.getByRole("heading", { name: title }) });
const ledger = (page: Page) => page.getByRole("region", { name: "Ledger" }).getByRole("listitem");
const inVault = (page: Page) => page.getByTestId("in-vault");

async function addMoney(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Use the demo wallet" }).click();
  await page.getByRole("button", { name: "Add $1.00" }).click();
  await expect(wallet(page)).toContainText("approve");
  await approve(page);
  await expect(wallet(page)).toContainText("deposit");
  await approve(page);
  await expect(inVault(page)).toHaveText("$1.00");
}

async function signCard(page: Page, limit: string) {
  await page.getByText(limit, { exact: true }).click();
  await page.getByRole("button", { name: "Sign the card" }).click();
  await expect(wallet(page)).toContainText("Grant");
  await approve(page);
  await expect(card(page)).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  // Put some blocks between this test and the last one, so that replacing blocks only affects our own transactions.
  const url = `http://127.0.0.1:${process.env.RPC_PORT ?? 18545}`;
  await request.post(url, { data: { jsonrpc: "2.0", id: 1, method: "anvil_mine", params: [5] } });
});

test.afterEach(async ({ page }) => {
  // Leave the vault empty for the next test, and check the books while we are here.
  if ((await inVault(page).textContent()) !== "$0.00") {
    await page.getByRole("button", { name: "Withdraw everything" }).click();
    await approve(page);
    await expect(inVault(page)).toHaveText("$0.00");
  }
  const health = await page.request.get("/api/health");
  expect(await health.json()).toMatchObject({ ok: true, ledgerMatchesChain: true });
});

test("sign once, read several articles, cancel, withdraw", async ({ page }) => {
  await addMoney(page);
  await signCard(page, "$0.25");

  // If the wallet asked anything from here on, its dialog would block the page and the test would time out.
  await article(page, "The key in your tab").getByRole("button", { name: "Open for $0.05" }).click();
  await expect(article(page, "The key in your tab")).toContainText("your browser made a new key");
  await article(page, "Nobody in charge").getByRole("button", { name: "Open for $0.05" }).click();
  await expect(article(page, "Nobody in charge").getByRole("button", { name: "Close" })).toBeVisible();
  await punched(page, 2, 5);
  await expect(page.getByLabel("Since you opened this page")).toHaveText("Wallet prompts3Payments2");
  await expect(inVault(page)).toHaveText("$0.90");
  for (const [row, text] of ["Nobody in charge", "The key in your tab", "Added money"].entries()) {
    await expect(ledger(page).nth(row)).toContainText(text);
  }

  await page.reload();
  await punched(page, 2, 5);
  await expect(article(page, "Nobody in charge").getByRole("button", { name: "Close" })).toBeVisible();

  await page.getByRole("button", { name: "Cancel this card" }).click();
  await approve(page);
  await expect(card(page)).toContainText("Cancelled");
  await expect(article(page, "When the chain changes its mind").getByRole("button")).toBeDisabled();
});

test("a used-up card can't pay for more", async ({ page }) => {
  await addMoney(page);
  await signCard(page, "$0.10");
  for (const title of ["The key in your tab", "Nobody in charge"]) {
    await article(page, title).getByRole("button", { name: "Open for $0.05" }).click();
    await expect(article(page, title).getByRole("button", { name: "Close" })).toBeVisible();
  }
  await expect(card(page)).toContainText("Used up");
  await article(page, "When the chain changes its mind").getByRole("button").click();
  await expect(article(page, "When the chain changes its mind").getByRole("alert")).toContainText("used up");
  await expect(inVault(page)).toHaveText("$0.90");
});

test("declining in the wallet changes nothing", async ({ page }) => {
  await addMoney(page);
  await page.getByRole("button", { name: "Sign the card" }).click();
  await wallet(page).getByRole("button", { name: "Decline" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "You declined it" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(inVault(page)).toHaveText("$1.00");
});

test("a payment in a replaced block is sent again and charged once", async ({ page }) => {
  await addMoney(page);
  await signCard(page, "$0.25");
  await article(page, "The key in your tab").getByRole("button", { name: "Open for $0.05" }).click();
  const payment = ledger(page).first();
  await expect(payment).toContainText("The key in your tab");
  const entries = await ledger(page).count();
  const block = async () => Number(/block (\d+)/.exec((await payment.textContent()) ?? "")?.[1]);
  const replaced = await block();

  await page.getByRole("button", { name: "Replace the last blocks" }).click();
  await expect(page.getByRole("region", { name: "Ledger" })).toContainText("Replaced 4 blocks");

  // The relayer sends the payment again by itself, so it turns up in a later block. Nobody clicks anything.
  await expect(async () => {
    await expect(payment).toContainText("The key in your tab", { timeout: 100 });
    expect(await block()).toBeGreaterThan(replaced);
  }).toPass({ timeout: 15_000 });
  await expect(article(page, "The key in your tab").getByRole("button", { name: "Close" })).toBeVisible();
  await expect(inVault(page)).toHaveText("$0.95");
  await expect(ledger(page)).toHaveCount(entries);
  await punched(page, 1, 5);
});

test("a replaced deposit disappears from the balance until it is mined again", async ({ page }) => {
  await addMoney(page);
  const entries = await ledger(page).count();
  await page.getByRole("button", { name: "Replace the last blocks" }).click();
  await expect(inVault(page)).toHaveText("$0.00");
  await expect(inVault(page)).toHaveText("$1.00");
  await expect(ledger(page)).toHaveCount(entries);
});
