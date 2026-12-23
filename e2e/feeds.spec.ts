import { expect, test } from "@playwright/test";
import { basketball, storageKey } from "../src/subscriptions";

const rss = "https://feeds.example.org/news.xml";
const atom = "https://example.org/posts.atom";
const first =
  "<rss><channel><title>Tech Weekly</title><item><title>今日のニュース</title><link>https://example.org/story</link><pubDate>Thu, 10 Dec 2026 03:00:00 GMT</pubDate><description>Private body</description></item></channel></rss>";
const second =
  '<feed xmlns="http://www.w3.org/2005/Atom"><title>Books</title><entry><title>&lt;img src=x onerror=alert(1)&gt;</title><updated>2026-12-11T12:00:00Z</updated><link href="/read"/></entry></feed>';
test.use({ viewport: { width: 390, height: 780 }, hasTouch: true });
test.beforeEach(async ({ page }) => {
  await page.route("**/api/news*", (route) =>
    route.fulfill({ json: { items: [], unavailable: [] } }),
  );
});
test("manages subscriptions separately, preserves the previous head, deduplicates and deletes", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("basketball-news:list-head"))
      localStorage.setItem(
        "basketball-news:list-head",
        "feed:https://example.org/story",
      );
  });
  await page.route(rss, (route) =>
    route.fulfill({
      contentType: "application/rss+xml",
      body: first,
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.route(atom, (route) =>
    route.fulfill({
      contentType: "application/atom+xml",
      body: second,
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.goto("/");
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await page.getByRole("link", { name: "フィード管理" }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(5);
  const input = page.getByLabel("フィードを追加");
  await input.fill(rss);
  await input.press("Enter");
  await expect(page.locator(".feeds li")).toHaveCount(6);
  await input.fill(`${rss}#dupe`);
  await page.getByRole("button", { name: "追加", exact: true }).tap();
  await expect(page.getByText("このフィードは購読済みです。")).toBeVisible();
  await input.fill(atom);
  await input.press("Enter");
  await expect(page.locator(".feeds li")).toHaveCount(7);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.getByText("ここから前回の一覧")).toBeVisible();
  await expect(page.locator(".headlines a").first()).toHaveAttribute(
    "href",
    "https://example.org/read",
  );
  await expect(page.locator(".headlines img")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: /今日のニュース/ }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("今日のニュース", { exact: false }),
  ).toBeVisible();
  await page.getByRole("link", { name: "フィード管理" }).click();
  await page.getByRole("button", { name: "Tech Weekly を削除" }).click();
  await page.getByText("キャンセル").click();
  await page.getByRole("button", { name: "Tech Weekly を削除" }).click();
  await page.getByText("削除する").click();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(6);
  await page.getByRole("link", { name: "記事一覧" }).click();
  await expect(page.locator(".headlines a")).toHaveCount(1);
  await expect(page.getByText("今日のニュース", { exact: false })).toHaveCount(
    0,
  );
});
test("validates and reports failures, falls back only for network failure and restores basketball subscriptions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript((key) => {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, "[]");
  }, storageKey);
  let failed = false;
  let relays = 0;
  await page.route(rss, (route) => route.abort("failed"));
  await page.route(atom, (route) =>
    route.fulfill({
      body: "<html/>",
      contentType: "text/html",
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.route("**/api/feed", (route) => {
    relays++;
    expect(route.request().headers()["x-feed-url"]).toBe(rss);
    return failed
      ? route.fulfill({ status: 502 })
      : route.fulfill({
          json: {
            title: "Weekly",
            items: [
              {
                id: "feed:https://example.org/test",
                url: "https://example.org/test",
                title: "Test",
                publisher: "Weekly",
                external: true,
                publishedAt: "",
              },
            ],
          },
        });
  });
  await page.goto("/#feeds");
  const input = page.getByLabel("フィードを追加");
  for (const invalid of [
    "http://example.org/feed",
    "https://127.0.0.1/feed",
    "https://user:pass@example.org/feed",
  ]) {
    await input.fill(invalid);
    await input.press("Enter");
    await expect(page.locator(".feeds").getByRole("status")).toContainText(
      "HTTPS",
    );
  }
  await input.fill(atom);
  await input.press("Enter");
  await expect(page.locator(".feeds").getByRole("status")).toContainText(
    "読み込めませんでした",
  );
  expect(relays).toBe(0);
  await input.fill(rss);
  await input.press("Enter");
  await expect(page.locator(".feeds li")).toHaveCount(1);
  expect(relays).toBe(1);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.locator(".headlines a")).toHaveCount(1);
  failed = true;
  await page.reload();
  await expect(page.getByRole("button", { name: "再試行" })).toBeVisible();
  await page.getByRole("link", { name: "フィード管理" }).tap();
  await expect(page.getByText("取得できませんでした")).toBeVisible();
  await page.getByRole("button", { name: "Weekly を削除" }).tap();
  await page.getByText("削除する").tap();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(0);
  await page.getByRole("button", { name: /未登録の/ }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(basketball.length);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
});
test("never relays an invalid document or saves a pending subscription after leaving management", async ({
  page,
}) => {
  let relays = 0;
  await page.route("**/api/feed", (route) => {
    relays++;
    return route.fulfill({ status: 502 });
  });
  await page.route(atom, (route) =>
    route.fulfill({
      body: Buffer.from([255]),
      contentType: "application/atom+xml",
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.goto("/#feeds");
  const input = page.getByLabel("フィードを追加");
  await input.fill(atom);
  await input.press("Enter");
  await expect(page.locator(".feeds").getByRole("status")).toContainText(
    "読み込めませんでした",
  );
  expect(relays).toBe(0);
  let resume!: () => void;
  const wait = new Promise<void>((r) => {
    resume = r;
  });
  await page.route(rss, async (route) => {
    await wait;
    await route.fulfill({
      body: first,
      contentType: "application/rss+xml",
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  await input.fill(rss);
  const started = page.waitForRequest(rss);
  await input.press("Enter");
  await started;
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(input).toHaveCount(0);
  const finished = page.waitForResponse(rss);
  resume();
  await (await finished).finished();
  await page.getByRole("link", { name: "フィード管理" }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(5);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBe(null);
});
