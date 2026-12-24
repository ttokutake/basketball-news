import { expect, test } from "@playwright/test";
import { storageKey } from "../src/subscriptions";
import { savedFeeds, withSavedFeeds } from "./subscriptions";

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
test("starts empty, then loads only manually registered server feeds", async ({
  page,
}) => {
  const queries: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/news") queries.push(url.search);
  });
  await page.goto("/");
  const start = page.getByRole("link", { name: "フィード管理を開く" });
  await expect(start).toBeInViewport();
  await page.reload();
  await start.tap();
  await expect(page.locator(".feeds h2")).toContainText("0");
  expect(queries).toEqual([]);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBeNull();
  await page
    .getByLabel("RSSフィードのURL")
    .fill(savedFeeds.map((f) => f.url).join("\n"));
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(5);
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(5);
  const news = page.getByRole("link", { name: "記事一覧" });
  await news.tap();
  await expect.poll(() => queries).toEqual([""]);
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await page.locator(".feeds li button").first().tap();
  await page.getByText("削除する").tap();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(4);
  await news.tap();
  await expect
    .poll(() => queries.at(-1))
    .toBe(
      "?sources=basketballking-nba,basket-count,basket-count-nba,cbs-sports-nba",
    );
});

test("keeps old subscriptions until edited and respects an empty new list", async ({
  page,
}) => {
  const legacyKey = "basketball-news:subscriptions:v1";
  const previous = JSON.stringify([{ url: rss, title: "Tech Weekly" }]);
  await page.addInitScript(
    ({ key, value }) => localStorage.setItem(key, value),
    { key: legacyKey, value: previous },
  );
  await page.goto("/#feeds");
  await expect(page).toHaveTitle("RSS Feed Reader");
  await expect(page.locator(".feeds li")).toContainText("Tech Weekly");
  await page.getByRole("button", { name: "Tech Weekly を削除" }).tap();
  await page.getByText("削除する").tap();
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBe("[]");
  expect(
    await page.evaluate((key) => localStorage.getItem(key), legacyKey),
  ).toBe(previous);
  await page.reload();
  await expect(page.locator(".feeds h2")).toContainText("0");
});

test("does not fall back to automatic subscriptions when storage is blocked", async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new Error("blocked");
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("link", { name: "フィード管理を開く" }).tap();
  await page.getByLabel("RSSフィードのURL").fill(savedFeeds[0].url);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds").getByRole("status")).toContainText(
    "保存できません",
  );
  await expect(page.locator(".feeds li")).toHaveCount(0);
});

test("manages subscriptions separately, preserves the previous head, deduplicates and deletes", async ({
  page,
}) => {
  await page.addInitScript(() => {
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
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(0);
  const input = page.getByLabel("RSSフィードのURL");
  await input.fill(rss);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(1);
  await input.fill(`${rss}#dupe`);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.getByText("このフィードは購読済みです。")).toBeVisible();
  await input.fill(atom);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(2);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.getByText("ここから前回の一覧")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("rss-feed-reader:list-head")),
    )
    .toBe("feed:https://example.org/read");
  await page.locator(".headlines button").first().tap();
  await expect(page.getByText("本文は配信元でご覧ください。")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "配信元で記事を読む" }),
  ).toHaveAttribute("href", "https://example.org/read");
  await page.goBack();
  await expect(page.locator(".headlines img")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /今日のニュース/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: /今日のニュース/ }).tap();
  await expect(page.getByText("Private body")).toBeVisible();
  await expect(page.locator("article a")).toHaveAttribute(
    "href",
    "https://example.org/story",
  );
  await page.goBack();
  await page.reload();
  await expect(
    page.getByText("今日のニュース", { exact: false }),
  ).toBeVisible();
  await page.getByRole("link", { name: "フィード管理", exact: true }).click();
  await page.getByRole("button", { name: "Tech Weekly を削除" }).click();
  await page.getByText("キャンセル").click();
  await page.getByRole("button", { name: "Tech Weekly を削除" }).click();
  await page.getByText("削除する").click();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(1);
  await page.getByRole("link", { name: "記事一覧" }).click();
  await expect(page.locator(".headlines button")).toHaveCount(1);
  await expect(page.getByText("今日のニュース", { exact: false })).toHaveCount(
    0,
  );
});
test("validates and reports failures, never forwards user URLs to the server and stays empty after the last deletion", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let failed = true;
  let relays = 0;
  await page.route(rss, (route) =>
    failed
      ? route.abort("failed")
      : route.fulfill({
          contentType: "application/rss+xml",
          body: first,
          headers: { "Access-Control-Allow-Origin": "*" },
        }),
  );
  await page.route(atom, (route) =>
    route.fulfill({
      body: "<html/>",
      contentType: "text/html",
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.route("**/api/feed", (route) => {
    relays++;
    return route.fulfill({ status: 404 });
  });
  await page.goto("/#feeds");
  const input = page.getByLabel("RSSフィードのURL");
  for (const invalid of [
    "http://example.org/feed",
    "https://127.0.0.1/feed",
    "https://user:pass@example.org/feed",
  ]) {
    await input.fill(invalid);
    await page.getByRole("button", { name: "登録", exact: true }).tap();
    await expect(page.locator(".feeds").getByRole("status")).toContainText(
      "HTTPS",
    );
  }
  await input.fill(atom);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds").getByRole("status")).toContainText(
    "読み込めませんでした",
  );
  expect(relays).toBe(0);
  await input.fill(rss);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds").getByRole("status")).toContainText(
    "直接取得できません",
  );
  await expect(page.locator(".feeds li")).toHaveCount(0);
  failed = false;
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(1);
  expect(relays).toBe(0);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.locator(".headlines button")).toHaveCount(1);
  failed = true;
  await page.reload();
  await expect(page.getByRole("button", { name: "再試行" })).toBeVisible();
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await expect(page.getByText("取得できませんでした")).toBeVisible();
  expect(relays).toBe(0);
  await page.getByRole("button", { name: "Tech Weekly を削除" }).tap();
  await page.getByText("削除する").tap();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(0);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await page.reload();
  await expect(
    page.getByRole("link", { name: "フィード管理を開く" }),
  ).toBeInViewport();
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
  const input = page.getByLabel("RSSフィードのURL");
  await input.fill(atom);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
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
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await started;
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(input).toHaveCount(0);
  const finished = page.waitForResponse(rss);
  resume();
  await (await finished).finished();
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(0);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBe(null);
});

for (const width of [320, 390]) {
  test(`multiline registration keeps only failed inputs and bottom tabs clear of content at ${width}px`, async ({
    page,
  }) => {
    await withSavedFeeds(page);
    await page.setViewportSize({ width, height: 700 });
    let requests = 0;
    for (const [url, body] of [
      [rss, first],
      [atom, second],
    ]) {
      await page.route(url, (route) => {
        requests++;
        return route.fulfill({
          body,
          contentType: "application/xml",
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      });
    }
    const blocked = "https://example.org/no-access";
    await page.route(blocked, (route) => route.abort("failed"));
    await page.goto("/#feeds");
    const input = page.getByLabel("RSSフィードのURL");
    const nav = page.getByRole("navigation");
    const submit = page.getByRole("button", { name: "登録", exact: true });
    await expect(input).toHaveAttribute("rows", "3");
    const box = await nav.boundingBox();
    if (!box) throw new Error("Missing tabs");
    expect(box.y + box.height).toBe(700);
    for (const link of await nav.getByRole("link").all()) {
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await input.fill(
      [
        `  ${rss}  `,
        "",
        rss,
        `${rss}#same`,
        "bad",
        savedFeeds[0].url,
        blocked,
        atom,
      ].join("\r\n"),
    );
    await submit.focus();
    await submit.press("Enter");
    const result = page.locator(".feeds").getByRole("status");
    await expect(result).toContainText("登録 2件・未登録 3件");
    await expect(result).toContainText("5行目");
    await expect(result).toContainText("購読済み");
    await expect(result).toContainText("直接取得できません");
    await expect(input).toHaveValue(
      ["bad", savedFeeds[0].url, blocked].join("\n"),
    );
    expect(requests).toBe(2);
    await expect(page.locator(".feeds li")).toHaveCount(7);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    expect((await nav.boundingBox())?.y).toBe(box.y);
    const last = await page.locator(".feeds li").last().boundingBox();
    if (!last) throw new Error("Missing feed");
    expect(last.y + last.height).toBeLessThanOrEqual(box.y);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.reload();
    await expect(page.locator(".feeds li")).toHaveCount(7);
    await nav.getByText("記事一覧").tap();
    await expect(page.locator(".headlines button")).toHaveCount(2);
    await page.setViewportSize({ width: 1024, height: 768 });
    expect((await nav.boundingBox())?.y).toBeLessThan(60);
  });
}

for (const width of [320, 390]) {
  test(`public feed thumbnails and in-app details keep scroll at ${width}px`, async ({
    page,
  }) => {
    await withSavedFeeds(page);
    await page.setViewportSize({ width, height: 690 });
    const urls: string[] = [];
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `story-${i}`,
      title: `Story ${i}`,
      url: `https://example.org/story/${i}`,
      publisher: "News",
      publishedAt: "2026-01-02T00:00:00Z",
      summary: "First paragraph\nSecond paragraph",
      thumbnailUrl: i === 1 ? undefined : `https://example.org/img/${i}`,
    }));
    await page.route("**/api/news", (route) =>
      route.fulfill({ json: { items, unavailable: [] } }),
    );
    await page.route("**/api/articles/**", (route) => {
      urls.push("article");
      return route.abort();
    });
    await page.route("https://example.org/**", (route) => {
      const r = route.request();
      urls.push(new URL(r.url()).pathname);
      if (r.headers().referer || r.resourceType() !== "image")
        urls.push("unexpected");
      if (r.url().endsWith("/2")) return route.abort();
      return route.fulfill({
        path: "public/images/demo-basketball.png",
        contentType: "image/png",
      });
    });
    await page.goto("/");
    const buttons = page.locator(".headlines button");
    await expect(buttons).toHaveCount(20);
    await expect(buttons.first().locator("img")).toHaveAttribute(
      "loading",
      "lazy",
    );
    await expect(buttons.nth(1).locator(".headline-thumbnail")).toHaveCount(0);
    await expect.poll(() => urls.includes("/img/2")).toBe(true);
    await expect(buttons.nth(2).locator(".headline-thumbnail")).toHaveCount(0);
    expect(urls).not.toContain("/img/19");
    const late = buttons.nth(16);
    await late.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        late.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth),
      )
      .toBeGreaterThan(0);
    const top = await page.evaluate(() => scrollY);
    expect(top).toBeGreaterThan(0);
    await late.tap();
    await expect(page.locator("article h2")).toHaveText("Story 16");
    await expect(page.getByText("First paragraph")).toBeVisible();
    await expect(page.locator("article img")).toHaveAttribute(
      "src",
      items[16].thumbnailUrl as string,
    );
    await expect(page.locator("article a")).toHaveAttribute(
      "href",
      items[16].url,
    );
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.goBack();
    await expect(late).toBeInViewport();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(top);
    expect(urls).not.toContain("article");
    expect(urls).not.toContain("unexpected");
    await page.getByRole("link", { name: "フィード管理" }).tap();
    await expect(page.locator(".feeds li")).toHaveCount(5);
  });
}
