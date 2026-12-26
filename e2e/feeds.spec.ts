import { expect, test } from "@playwright/test";
import { sources } from "../server/sources";
import { storageKey } from "../src/subscriptions";
import {
  ordered,
  savedFeeds,
  thumbnail,
  withSavedFeeds,
} from "./subscriptions";

const rss = "https://feeds.example.org/news.xml";
const atom = "https://example.org/posts.atom";
const first =
  "<rss><channel><title>Tech Weekly</title><item><title>今日のニュース</title><link>https://example.org/story</link><pubDate>Thu, 10 Dec 2026 03:00:00 GMT</pubDate><description>Private body</description></item></channel></rss>";
const second =
  '<feed xmlns="http://www.w3.org/2005/Atom"><title>Books</title><entry><title>&lt;img src=x onerror=alert(1)&gt;</title><updated>2026-12-11T12:00:00Z</updated><link href="/read"/></entry></feed>';
test.use({ viewport: { width: 390, height: 780 }, hasTouch: true });
test.beforeEach(async ({ page }) => {
  for (const s of sources)
    await page.route(s.feedUrl, (route) => route.abort());
  await page.route("**/api/feed", (route) => {
    const found = savedFeeds.find(
      (f) => f.url === route.request().postDataJSON().feed,
    );
    return found
      ? route.fulfill({ json: { title: found.title, items: [] } })
      : route.fulfill({ status: 502 });
  });
});
test("starts empty, then loads only manually registered server feeds", async ({
  page,
}) => {
  const queries: string[] = [];
  const attempts: string[] = [];
  page.on("request", (request) => {
    if (savedFeeds.some((f) => f.url === request.url()))
      attempts.push(request.url());
    const url = new URL(request.url());
    if (url.pathname === "/api/feed") queries.push(request.postDataJSON().feed);
  });
  await page.goto("/");
  const start = page.getByRole("link", { name: "フィード管理を開く" });
  await expect(start).toBeInViewport();
  await page.reload();
  await start.tap();
  await expect(page.locator(".feeds > h2")).toContainText("0");
  expect(queries).toEqual([]);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBeNull();
  const heading = page.locator(".feeds > h2");
  const top = await heading.evaluate((el) => el.getBoundingClientRect().top);
  await page
    .getByLabel("RSSフィードのURL")
    .fill(savedFeeds.map((f) => f.url).join("\n"));
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(4);
  await expect(page.locator(".feed-toast")).toHaveText("4件を登録しました");
  expect(await heading.evaluate((el) => el.getBoundingClientRect().top)).toBe(
    top,
  );
  expect(attempts).toEqual(savedFeeds.map((f) => f.url));
  expect(queries.splice(0)).toEqual(sources.map((s) => s.feedUrl));
  expect(
    await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "[]"),
      storageKey,
    ),
  ).toEqual(savedFeeds);
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(4);
  const news = page.getByRole("link", { name: "記事一覧" });
  await news.tap();
  await expect
    .poll(() => queries.slice().sort())
    .toEqual(savedFeeds.map((f) => f.url).sort());
  queries.length = 0;
  expect(attempts).toHaveLength(8);
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await page
    .getByRole("button", { name: `${savedFeeds[0].title} を削除` })
    .tap();
  await page.getByText("削除する").tap();
  await page.reload();
  await expect(page.locator(".feeds li")).toHaveCount(3);
  await news.tap();
  await expect
    .poll(() => queries.slice().sort())
    .toEqual(
      savedFeeds
        .slice(1)
        .map((f) => f.url)
        .sort(),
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
  await expect(page.locator(".feeds > h2")).toContainText("0");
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
test("only relays connection failures and stays empty after the last deletion", async ({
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
    "読み込めませんでした",
  );
  await expect(page.locator(".feeds li")).toHaveCount(0);
  failed = false;
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(1);
  expect(relays).toBe(1);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.locator(".headlines button")).toHaveCount(1);
  failed = true;
  await page.reload();
  await expect(page.getByRole("button", { name: "再試行" })).toBeVisible();
  await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
  await expect(page.getByText("取得できませんでした")).toBeVisible();
  expect(relays).toBe(2);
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
    await expect(nav.locator("svg")).toHaveCount(0);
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
    await expect(result).toContainText("1行目　公開HTTPS");
    await expect(result).toContainText("2行目　このフィードは購読済み");
    await expect(result).toContainText("3行目　読み込めませんでした");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(/未登録 3件/);
    await expect(page.locator(".feed-toast")).toBeEmpty();
    await expect(input).toHaveValue(
      ["bad", savedFeeds[0].url, blocked].join("\n"),
    );
    expect(requests).toBe(2);
    await expect(page.locator(".feeds li")).toHaveCount(6);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    expect((await nav.boundingBox())?.y).toBe(box.y);
    const last = await page.locator(".feeds li").last().boundingBox();
    if (!last) throw new Error("Missing feed");
    expect(last.y + last.height).toBeLessThanOrEqual(box.y);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.reload();
    await expect(page.locator(".feeds li")).toHaveCount(6);
    await nav.getByText("記事一覧").tap();
    await expect(page.locator(".headlines button")).toHaveCount(2);
    await nav.getByText("フィード管理").tap();
    await expect(nav.getByText("フィード管理")).toHaveAttribute(
      "aria-current",
      "page",
    );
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
      thumbnailUrl: i === 1 ? undefined : `https://cdn.example.net/img/${i}`,
    }));
    await page.route("**/api/feed", (route) =>
      route.fulfill({ json: ordered(items) }),
    );
    await page.route("**/api/articles/**", (route) => {
      urls.push("article");
      return route.abort();
    });
    await page.route("https://cdn.example.net/**", (route) => {
      const r = route.request();
      urls.push(new URL(r.url()).pathname);
      if (r.headers().referer || r.resourceType() !== "image")
        urls.push("unexpected");
      if (r.url().endsWith("/2")) return route.abort();
      return route.fulfill(thumbnail);
    });
    await page.goto("/");
    const buttons = page.locator(".headlines button");
    await expect(buttons).toHaveCount(20);
    await expect(buttons.first().locator("img")).toHaveAttribute(
      "loading",
      "lazy",
    );
    await expect.poll(() => urls.includes("/img/2")).toBe(true);
    for (const i of [1, 2]) {
      const button = buttons.nth(i);
      const slot = button.locator(".headline-thumbnail.no-image");
      await expect(slot).toBeVisible();
      await expect(button).toHaveAccessibleName(`Story ${i}`);
      await expect(slot).toHaveCSS("aspect-ratio", "4 / 3");
      await button.tap();
      const fallback = page.locator("article .article-image.no-image");
      await expect(fallback).toBeVisible();
      await expect(fallback).toHaveAttribute("aria-hidden", "true");
      await expect(fallback).toHaveCSS("aspect-ratio", "16 / 9");
      expect(
        await fallback.evaluate(
          (el) => getComputedStyle(el, "::before").content,
        ),
      ).toBe('"No image"');
      expect((await fallback.boundingBox())?.width).toBeLessThanOrEqual(256);
      await page.goBack();
      await expect(button).toBeVisible();
    }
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
      "loading",
      "lazy",
    );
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
    await expect(page.locator(".feeds li")).toHaveCount(4);
  });
}

const cbs = "https://www.cbssports.com/rss/headlines/nba/";
const story = "https://www.cbssports.com/nba/news/game/";
const cbsXml = `<rss><channel><title>CBS NBA</title><item><title>Game report</title><link>${story}</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate><description>Game summary</description></item></channel></rss>`;
const cbsResponse = {
  contentType: "text/xml",
  headers: { "Access-Control-Allow-Origin": "*" },
  body: cbsXml,
};

for (const prefix of ["basketball-news", "rss-feed-reader"]) {
  test(`reads saved CBS directly and preserves the previous headline from ${prefix}`, async ({
    page,
  }) => {
    const feeds = [...savedFeeds, { url: cbs, title: "CBS Sports · NBA" }];
    const oldId = `cbs-sports-nba:${story}`;
    await page.addInitScript(
      ({ prefix, feeds, oldId }) => {
        localStorage.setItem(
          `${prefix}:subscriptions:v1`,
          JSON.stringify(feeds),
        );
        localStorage.setItem(`${prefix}:list-head`, oldId);
        Object.defineProperty(window, "Translator", {
          value: {
            availability: async () => "available",
            create: async () => ({
              translate: async (s: string) => `翻訳 ${s}`,
            }),
          },
        });
      },
      { prefix, feeds, oldId },
    );
    const queries: string[] = [];
    await page.route("**/api/feed", (route) => {
      queries.push(route.request().postDataJSON().feed);
      return route.fulfill({
        json: {
          items: [
            {
              id: "new",
              title: "国内の新着",
              url: "https://basketballking.jp/news/1",
              publishedAt: "2026-12-10T00:00:00Z",
              publisher: "キング",
              summary: "",
            },
          ],
          title: "News",
        },
      });
    });
    let requests = 0;
    await page.route(cbs, (route) => {
      requests++;
      return route.fulfill(cbsResponse);
    });
    await page.goto("/");
    const card = page.locator(`[data-article="${oldId}"]`);
    await expect(card.locator(".list-boundary")).toBeVisible();
    await expect(card.getByRole("button")).toHaveText("翻訳 Game report");
    await card.getByRole("button").tap();
    await expect(page.getByText("翻訳 Game summary")).toBeVisible();
    await expect(page.locator("article a")).toHaveAttribute("href", story);
    await page.goBack();
    expect(requests).toBe(1);
    expect(queries.sort()).toEqual(savedFeeds.map((f) => f.url).sort());
    await page.getByRole("link", { name: "フィード管理", exact: true }).tap();
    await expect(page.locator(".feeds li strong")).toHaveText(
      [4, 2, 3, 0, 1].map((i) => feeds[i].title),
    );
    await page.getByLabel("RSSフィードのURL").fill(cbs);
    await page.getByRole("button", { name: "登録", exact: true }).tap();
    await expect(page.locator(".feeds [role=status]")).toContainText(
      "購読済み",
    );
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        `${prefix}:subscriptions:v1`,
      ),
    ).toBe(JSON.stringify(feeds));
    if (prefix === "basketball-news")
      expect(
        await page.evaluate((key) => localStorage.getItem(key), storageKey),
      ).toBeNull();
    expect(requests).toBe(1);
  });
}

test("CBS never falls back to the relay when a direct request fails", async ({
  page,
}) => {
  await withSavedFeeds(page);
  let failed = true;
  const queries: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/feed") queries.push(req.postDataJSON().feed);
  });
  await page.route(cbs, (route) =>
    failed ? route.abort() : route.fulfill(cbsResponse),
  );
  await page.route(rss, (route) =>
    route.fulfill({ ...cbsResponse, body: first }),
  );
  await page.goto("/#feeds");
  const input = page.getByLabel("RSSフィードのURL");
  await input.fill([cbs, rss].join("\n"));
  const register = page.getByRole("button", { name: "登録", exact: true });
  await register.tap();
  await expect(input).toHaveValue(cbs);
  await expect(page.locator(".feeds li")).toHaveCount(5);
  failed = false;
  await register.tap();
  await expect(page.locator(".feeds li")).toHaveCount(6);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  await expect(page.locator(".headlines button")).toHaveCount(2);
  failed = true;
  await page.reload();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /取得できなかった配信元.*CBS NBA/ }),
  ).toBeVisible();
  await expect(page.getByText("今日のニュース")).toBeVisible();
  await expect(page.getByText("Game report")).toHaveCount(0);
  failed = false;
  await page.getByRole("button", { name: "再試行" }).tap();
  await expect(page.getByText("Game report")).toHaveCount(1);
  await expect.poll(() => queries.length).toBe(12);
  expect(queries.every((q) => savedFeeds.some((f) => f.url === q))).toBe(true);
});

test("uses one retry through partial, total and recovered refreshes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const longTitle = "Long".repeat(25);
  await withSavedFeeds(page, [
    savedFeeds[0],
    { ...savedFeeds[1], title: longTitle },
  ]);
  const story = {
    id: "1",
    title: "News story",
    publishedAt: "2026-12-09T02:00:00Z",
    publisher: "News",
    url: "https://example.org/1",
  };
  let phase = "empty";
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route("**/api/feed", async (route) => {
    if (phase === "offline") await pending;
    if (
      phase === "offline" ||
      (phase !== "ok" &&
        route.request().postDataJSON().feed !== savedFeeds[0].url)
    )
      return route.fulfill({ status: 502 });
    return route.fulfill({ json: ordered(phase === "empty" ? [] : [story]) });
  });
  await page.goto("/");
  const retry = page.getByRole("button", { name: "再試行" });
  const article = page.getByText(story.title);
  await expect(retry).toBeInViewport();
  await expect(page.getByText("表示できる記事はありません。")).toHaveCount(0);
  phase = "partial";
  await retry.click();
  await expect(article).toBeVisible();
  await expect(page.getByText(longTitle)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  const top = (await article.boundingBox())?.y;
  phase = "offline";
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(retry).toBeDisabled();
  await expect(retry).toBeFocused();
  expect((await article.boundingBox())?.y).toBe(top);
  resume();
  await expect(page.getByText("前回の記事を表示しています")).toBeVisible();
  await expect(retry).toHaveCount(1);
  await expect(retry).toBeFocused();
  expect((await article.boundingBox())?.y).toBe(top);
  phase = "ok";
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(article).toBeVisible();
});

test("switches between direct and relay on CORS changes without editing subscriptions", async ({
  page,
}) => {
  const url = rss;
  const story = "https://feeds.example.org/story";
  const id = `feed:${story}`;
  const requests: string[] = [];
  let allowed = true;
  await page.route(url, (route) => {
    requests.push("direct");
    return route.fulfill({
      contentType: "application/rss+xml",
      headers: {
        "Access-Control-Allow-Origin": allowed
          ? "*"
          : "https://elsewhere.example.org",
      },
      body: `<rss><channel><item><title>Direct game</title><link>${story}</link><pubDate>Wed, 09 Dec 2026 03:00:00 GMT</pubDate></item></channel></rss>`,
    });
  });
  await page.route("**/api/feed", (route) => {
    const req = route.request();
    expect(req.method()).toBe("POST");
    expect(req.postDataJSON()).toEqual({ feed: url });
    expect(req.headers()["x-rss-relay"]).toBe("1");
    expect(req.headers()["content-type"]).toBe("application/json");
    requests.push("relay");
    return route.fulfill({
      json: {
        items: [
          {
            id,
            url: story,
            title: "Relay game",
            publisher: "feeds.example.org",
            publishedAt: "2026-12-09T03:00:00Z",
            summary: "",
          },
        ],
        title: "News",
      },
    });
  });
  await page.goto("/#feeds");
  await page.getByLabel("RSSフィードのURL").fill(url);
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  await expect(page.locator(".feeds li")).toHaveCount(1);
  await page.getByRole("link", { name: "記事一覧" }).tap();
  const card = page.locator(`[data-article="${id}"] button`);
  await expect(card).toHaveText("Direct game");
  allowed = false;
  await page.reload();
  await expect(card).toHaveText("Relay game");
  allowed = true;
  await page.reload();
  await expect(card).toHaveText("Direct game");
  expect(requests).toEqual(["direct", "direct", "relay", "direct"]);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), storageKey),
  ).toBe(JSON.stringify([{ url, title: "feeds.example.org" }]));
});

test("the local relay also blocks cross-origin preflight, arbitrary URLs and GET", async ({
  request,
  baseURL,
}) => {
  const endpoint = "/api/feed";
  const preflight = await request.fetch(endpoint, {
    method: "OPTIONS",
    headers: {
      Origin: "https://other.example.org",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "x-rss-relay, content-type",
    },
  });
  expect(preflight.status()).toBe(405);
  expect(preflight.headers()["access-control-allow-origin"]).toBeUndefined();
  expect((await request.get(endpoint)).status()).toBe(405);
  const blocked = await request.post(endpoint, {
    headers: {
      Origin: String(baseURL),
      "Sec-Fetch-Site": "same-origin",
      "X-RSS-Relay": "1",
    },
    data: { feed: "https://127.0.0.1/internal" },
  });
  expect(blocked.status()).toBe(400);
  expect(blocked.headers()["access-control-allow-origin"]).toBeUndefined();
  expect(blocked.headers()["cross-origin-resource-policy"]).toBe("same-origin");
  expect(await blocked.text()).toBe("");
});

test("sorts subscription names naturally without reordering storage or confusing duplicate names", async ({
  page,
}) => {
  const feeds = ["東京", "Feed 10", "あさ", "Feed 2", "あさ"].map(
    (title, i) => ({ title, url: `https://feeds.example.org/rss/${i}` }),
  );
  for (const { title, url } of feeds)
    await page.route(url, (route) =>
      route.fulfill({
        ...cbsResponse,
        body: first.replace("Tech Weekly", title),
      }),
    );
  await page.goto("/#feeds");
  await page
    .getByLabel("RSSフィードのURL")
    .fill(feeds.map((f) => f.url).join("\n"));
  await page.getByRole("button", { name: "登録", exact: true }).tap();
  const urls = page.locator(".feeds li small:first-of-type");
  const stored = () =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "[]"),
      storageKey,
    );
  const ordered = [3, 1, 2, 4, 0].map((i) => feeds[i].url);
  await expect(urls).toHaveText(ordered);
  expect(await stored()).toEqual(feeds);
  await page.reload();
  await expect(urls).toHaveText(ordered);
  await page.getByRole("button", { name: "あさ を削除" }).last().tap();
  await page.getByText("削除する").tap();
  await page.reload();
  await expect(urls).toHaveText(ordered.filter((url) => url !== feeds[4].url));
  expect(await stored()).toEqual(feeds.slice(0, 4));
});

test("keyboard confirmation identifies the feed, handles failed storage and restores focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await withSavedFeeds(page, savedFeeds.slice(0, 2));
  await page.goto("/#feeds");
  const remove = page.getByRole("button", {
    name: `${savedFeeds[0].title} を削除`,
  });
  const dialog = page.getByRole("dialog", { name: "フィードを削除しますか？" });
  const cancel = dialog.getByRole("button", { name: "キャンセル" });
  const confirm = dialog.getByRole("button", { name: "削除する" });
  await remove.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveAccessibleDescription(
    `${savedFeeds[0].title} ${savedFeeds[0].url}`,
  );
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  await expect(page.locator(".feeds li")).toHaveCount(2);
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage) {
        Storage.prototype.setItem = save;
        throw new Error("test quota");
      }
      save.call(this, key, value);
    };
  });
  await page.keyboard.press("Enter");
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("保存できません");
  await expect(page.locator(".feeds li")).toHaveCount(2);
  await confirm.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.locator(".feeds li button")).toBeFocused();
  await expect(page.locator(".feed-toast")).toHaveText("削除しました");
  await page.keyboard.press("Enter");
  await confirm.press("Enter");
  await expect(page.locator(".feeds > h2")).toBeFocused();
  await expect(page.locator(".feeds li")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("購読中のフィードはありません。")).toBeVisible();
});

test("retries just the remaining URL and keeps the toast above the bottom tabs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let attempts = 0;
  await page.route(rss, (r) => {
    attempts++;
    return r.fulfill({ ...cbsResponse, body: first });
  });
  await page.route(atom, (r) => r.abort());
  await page.goto("/#feeds");
  const field = page.getByLabel("RSSフィードのURL");
  const submit = page.getByRole("button", { name: "登録", exact: true });
  await field.fill([rss, atom].join("\n"));
  const top = () => submit.evaluate((el) => el.getBoundingClientRect().top);
  const before = await top();
  await submit.tap();
  await expect(field).toHaveValue(atom);
  await expect(field).toHaveAccessibleDescription(/登録 1件・未登録 1件/);
  expect(await top()).toBe(before);
  await page.route(atom, (r) => r.fulfill({ ...cbsResponse, body: second }));
  await submit.tap();
  const toast = page.locator(".feed-toast");
  await expect(toast).toHaveText("1件を登録しました");
  await expect(toast).toHaveAttribute("aria-live", "polite");
  await expect(field).toHaveValue("");
  await expect(field).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.locator(".feeds li")).toHaveCount(2);
  expect(attempts).toBe(1);
  expect(await top()).toBe(before);
  const nav = await page.getByRole("navigation").boundingBox();
  const box = await toast.boundingBox();
  if (!nav || !box) throw new Error("Missing tabs or toast");
  expect(box.y + box.height).toBeLessThan(nav.y);
  await expect(toast).toBeEmpty({ timeout: 6500 });
  await expect(page.locator(".feeds li")).toHaveCount(2);
});
