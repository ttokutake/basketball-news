import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ARTICLE_TTL, type Headline } from "../src/news";
import { withSavedFeeds } from "./subscriptions";

const fixtures: Headline[] = [
  {
    id: "demo-nba",
    league: "NBA",
    thumbnailUrl: "/images/demo-basketball.png",
    title: "若手ガードが終盤に連続得点",
    publisher: "NBAサンプル",
    publishedAt: "2026-12-09T02:00:00Z",
    url: "https://example.com/nba",
  },
  {
    id: "demo-b",
    league: "Bリーグ",
    thumbnailUrl: "/images/demo-basketball.png",
    title: "ホームチームが延長戦を制す",
    publisher: "Bリーグサンプル",
    publishedAt: "2026-12-09T01:00:00Z",
    url: "https://example.com/b-league",
  },
];

test.beforeEach(async ({ page }) => {
  await withSavedFeeds(page);
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: fixtures, unavailable: [] } }),
  );
  await page.route("**/api/articles/demo-nba", (route) =>
    route.fulfill({
      json: {
        rssContent: "<p>チームは残り時間を守り切った。</p>",
        image: {
          url: "/images/demo-basketball.png",
          alt: "屋内コートでゴールに向かうバスケットボールのイメージ",
        },
      },
    }),
  );
});

test("Wrangler points to the tested Worker and built site", () => {
  const { main, assets } = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
  expect(realpathSync(main)).toBe(realpathSync("server/worker.ts"));
  expect(realpathSync(join(assets.directory, "index.html"))).toBe(
    realpathSync("dist/index.html"),
  );
});

test("opens and refreshes an in-app article at mobile width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let articleRequests = 0;
  await page.route("**/api/articles/demo-nba", async (route) => {
    articleRequests++;
    await route.fallback();
  });
  await page.goto("/");
  const nba = page.getByRole("button", { name: "若手ガードが終盤に連続得点" });
  const bLeague = page.getByRole("button", {
    name: "ホームチームが延長戦を制す",
  });
  await expect(bLeague).toBeVisible();
  const thumbnail = nba.locator("img");
  await expect(thumbnail).toBeVisible();
  await expect
    .poll(() =>
      thumbnail.evaluate(
        (element) => (element as HTMLImageElement).naturalWidth,
      ),
    )
    .toBeGreaterThan(0);
  expect((await thumbnail.boundingBox())?.width).toBeLessThanOrEqual(96);
  await expect(page.getByRole("navigation", { name: "リーグ" })).toHaveCount(0);
  await nba.click();
  await expect(page.getByRole("button", { name: "一覧に戻る" })).toHaveCount(0);
  const image = page.getByRole("img", {
    name: "屋内コートでゴールに向かうバスケットボールのイメージ",
  });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
  await expect(page.getByText("チームは残り時間を守り切った。")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "配信元で記事を読む" }),
  ).toHaveAttribute("href", "https://example.com/nba");
  await page.goBack();
  await nba.click();
  await expect(page.getByText("チームは残り時間を守り切った。")).toBeVisible();
  expect(articleRequests).toBe(1);

  await page.evaluate((ttl) => {
    const key = "rss-feed-reader:v9:/api/articles/demo-nba";
    const value = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    sessionStorage.setItem(
      key,
      JSON.stringify({ ...value, savedAt: Date.now() - ttl }),
    );
  }, ARTICLE_TTL);
  await page.goBack();
  const refreshed = page.waitForResponse("**/api/articles/demo-nba");
  await nba.click();
  await refreshed;
  expect(articleRequests).toBe(2);
});

test("keeps a cached article visible when refresh fails", async ({ page }) => {
  await page.goto("/");
  const title = page.getByRole("button", {
    name: "若手ガードが終盤に連続得点",
  });
  const body = page.getByText("チームは残り時間を守り切った。");
  await title.click();
  await expect(body).toBeVisible();
  await page.goBack();

  await page.evaluate(() => {
    const key = "rss-feed-reader:v9:/api/articles/demo-nba";
    const cached = JSON.parse(sessionStorage.getItem(key) ?? "{}");
    sessionStorage.setItem(key, JSON.stringify({ ...cached, savedAt: 0 }));
  });
  await page.route("**/api/articles/demo-nba", (route) =>
    route.fulfill({ status: 502 }),
  );
  await title.click();
  await expect(page.getByRole("button", { name: "再試行" })).toBeVisible();
  await expect(body).toBeVisible();
});

test("renders RSS content as text without embedded elements", async ({
  page,
}) => {
  await page.route("**/api/articles/demo-nba", (route) =>
    route.fulfill({
      json: {
        rssContent:
          "<p>前半は接戦でした。</p><script>throw new Error('must not run')</script><p>後半は逆転しました。</p>",
        author: "配信元の記者",
      },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("button", { name: "若手ガードが終盤に連続得点" })
    .click();
  await expect(page.getByText("前半は接戦でした。")).toBeVisible();
  await expect(page.getByText("後半は逆転しました。")).toBeVisible();
  await expect(page.getByText("配信元の記者")).toBeVisible();
  await expect(page.locator("article script")).toHaveCount(0);
});

test("downloads only visible thumbnails and always shows an article image", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 360 });
  const imageRequests: string[] = [];
  const first = {
    id: "demo-nba",
    league: "NBA",
    title: "記事 1",
    publisher: "サンプル",
    publishedAt: "2026-12-09T02:00:00Z",
    url: "https://example.com/nba",
  };
  const items = Array.from({ length: 32 }, (_, index) => ({
    ...first,
    id: index === 0 ? first.id : `item-${index}`,
    title: `記事 ${index + 1}`,
    thumbnailUrl:
      index === 1
        ? undefined
        : index === 2
          ? "/bad-image.png"
          : `/images/demo-basketball.png?index=${index}`,
  }));
  await page.route("**/api/news", (route) =>
    route.fulfill({
      json: { unavailable: [], items: items.slice(0, 20), nextCursor: "next" },
    }),
  );
  let nextRequests = 0;
  await page.route("**/api/news?after=next", (route) => {
    nextRequests++;
    return route.fulfill({ json: { unavailable: [], items: items.slice(20) } });
  });
  await page.route("**/images/demo-basketball.png?index=*", (route) => {
    imageRequests.push(
      new URL(route.request().url()).searchParams.get("index") ?? "",
    );
    return route.continue();
  });
  await page.route("**/api/articles/demo-nba", (route) =>
    route.fulfill({
      json: {
        paragraphs: ["本文"],
        image: { url: "/bad-image.png", alt: "壊れた画像" },
      },
    }),
  );
  await page.route("**/bad-image.png", (route) => route.abort());
  await page.goto("/");
  await expect.poll(() => imageRequests.includes("0")).toBe(true);
  for (const title of ["記事 2", "記事 3"]) {
    const image = page
      .getByRole("button", { name: title, exact: true })
      .locator("img");
    await expect(image).toHaveAttribute("src", "/images/demo-basketball.png");
    await expect
      .poll(() =>
        image.evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
  }
  const last = page.getByRole("button", { name: "記事 32" });
  await expect(page.locator(".headlines li")).toHaveCount(20);
  await expect(last).toHaveCount(0);
  expect(nextRequests).toBe(0);
  await page.locator(".news-page-marker").scrollIntoViewIfNeeded();
  await expect(page.locator(".headlines li")).toHaveCount(32);
  expect(nextRequests).toBe(1);
  await expect(last.locator("img")).toHaveCount(0);
  expect(imageRequests).not.toContain("31");
  await last.scrollIntoViewIfNeeded();
  await expect.poll(() => imageRequests.includes("31")).toBe(true);
  await page.getByRole("button", { name: "記事 1", exact: true }).click();
  const fallback = page.getByRole("img", {
    name: "バスケットボールのイメージ画像",
  });
  await expect(fallback).toBeVisible();
  await expect
    .poll(() =>
      fallback.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
});

const touchTest = test.extend({ hasTouch: true });
touchTest(
  "translates English RSS on demand and preserves the source text",
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await page.addInitScript(() => {
      let first = true;
      Object.defineProperty(globalThis, "Translator", {
        configurable: true,
        value: {
          availability: async () => "downloadable",
          create: async () => {
            if (!navigator.userActivation.isActive)
              throw new Error("Activation required");
            if (first) {
              first = false;
              await new Promise((resolve) =>
                window.addEventListener("fail-download", resolve, {
                  once: true,
                }),
              );
              throw new Error("Download failed");
            }
            return {
              translate: async (text: string) => {
                if (text === "The next game is on Tuesday.") {
                  throw new Error("Translation unavailable");
                }
                return text === "The home team wins"
                  ? "ホームチームが勝利"
                  : "第4クォーターで逆転した。";
              },
            };
          },
        },
      });
    });
    const item = {
      id: "demo-nba",
      title: "The home team wins",
      publisher: "Example",
      publishedAt: "2026-12-09T02:00:00Z",
      url: "https://example.com/nba",
    };
    await page.route("**/api/news", (route) =>
      route.fulfill({
        json: {
          unavailable: [],
          items: [
            { ...item, league: "NBA", language: "en" },
            {
              ...item,
              id: "demo-b",
              league: "Bリーグ",
              title: "国内リーグの試合結果",
            },
          ],
        },
      }),
    );
    await page.route("**/api/articles/demo-nba", (route) =>
      route.fulfill({
        json: {
          paragraphs: [
            "They took the lead in the fourth quarter.",
            "The next game is on Tuesday.",
          ],
        },
      }),
    );
    await page.goto("/");
    await expect(page.getByRole("button", { name: item.title })).toBeVisible();
    const menu = page.getByRole("combobox", { name: "英語記事の表示言語" });
    await expect(menu).toHaveValue("en");
    expect((await menu.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await menu.press("Home");
    const progress = page.getByRole("progressbar", {
      name: "翻訳データを取得中",
    });
    await expect(progress).toBeVisible();
    await expect(progress).not.toHaveAttribute("aria-valuenow");
    await expect(page.getByRole("status")).toHaveText("翻訳データを取得中");
    expect(
      await progress.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await expect(menu).toBeFocused();
    await expect(menu).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("fail-download")));
    await expect(page.getByText(/翻訳を開始できませんでした/)).toBeVisible();
    await expect(page.getByRole("button", { name: item.title })).toBeVisible();
    await expect(menu).toHaveValue("en");
    await expect(progress).toHaveCount(0);
    await page.clock.install();
    await menu.press("Home");
    await expect(menu).toHaveValue("ja");
    await expect(
      page.getByRole("button", { name: "国内リーグの試合結果" }),
    ).toBeVisible();
    const translatedHeadline = page.getByRole("button", {
      name: "ホームチームが勝利",
    });
    await expect(translatedHeadline).toBeVisible();
    await expect(
      page.getByRole("button", { name: "翻訳をリセット" }),
    ).toHaveCount(0);
    await menu.press("End");
    await expect(page.getByRole("button", { name: item.title })).toBeVisible();
    await menu.selectOption("ja");
    await page.clock.fastForward(1000);
    await expect(progress).toHaveCount(0);
    await translatedHeadline.tap();
    await expect(
      page.getByRole("heading", { name: "ホームチームが勝利" }),
    ).toBeVisible();
    await expect(page.getByText("第4クォーターで逆転した。")).toBeVisible();
    await expect(page.getByText("The next game is on Tuesday.")).toBeVisible();
    await page.getByRole("button", { name: "英語に切り替え" }).tap();
    await expect(page.getByRole("heading", { name: item.title })).toBeVisible();
    await expect(
      page.getByText("They took the lead in the fourth quarter."),
    ).toBeVisible();
    await page.getByRole("button", { name: "日本語に切り替え" }).press("Enter");
    await expect(
      page.getByRole("heading", { name: "ホームチームが勝利" }),
    ).toBeVisible();
    await page.goBack();
    await expect(menu).toHaveValue("ja");
    await page.getByRole("button", { name: "国内リーグの試合結果" }).tap();
    await expect(
      page.getByRole("heading", { name: "国内リーグの試合結果" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /に切り替え/ })).toHaveCount(
      0,
    );
  },
);
test("hides translation when unavailable", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(globalThis, "Translator", { value: undefined }),
  );
  await page.goto("/");
  await expect(page.getByText("若手ガードが終盤に連続得点")).toBeVisible();
  await expect(page.getByRole("combobox")).toHaveCount(0);
});

test("uses an installed translator automatically and keeps the publisher link separate", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() =>
    Object.defineProperty(globalThis, "Translator", {
      value: {
        availability: async () => "available",
        create: async () => {
          await new Promise((resolve) =>
            window.addEventListener("ready", resolve, { once: true }),
          );
          return { translate: async (text: string) => `訳文 ${text}` };
        },
      },
    }),
  );
  const item = {
    id: "demo-nba",
    title: "Home win",
    league: "NBA",
    language: "en",
    publisher: "Example",
    publishedAt: "2026-12-09T02:00:00Z",
    url: "https://example.com/nba",
  };
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: [item], unavailable: [] } }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("combobox", { name: "英語記事の表示言語" }),
  ).toHaveValue("ja");
  await page.clock.fastForward(1500);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("ready")));
  await page.getByRole("button", { name: "訳文 Home win" }).click();
  const link = page.getByRole("link", { name: "配信元で記事を読む" });
  await expect(link).toHaveAttribute("href", item.url);
  await page.getByRole("button", { name: "英語に切り替え" }).click();
  await expect(
    page.getByRole("heading", { name: item.title, exact: true }),
  ).toBeVisible();
  await expect(link).toHaveAttribute("href", item.url);
});

test("model download keeps the article readable, focused and scrollable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "Translator", {
      value: {
        availability: async () => "downloadable",
        create: async ({
          monitor,
        }: {
          monitor: (target: EventTarget) => void;
        }) => {
          document.body.dataset.starts = String(
            Number(document.body.dataset.starts ?? 0) + 1,
          );
          monitor(window);
          await new Promise((resolve) =>
            window.addEventListener("downloaded", resolve, { once: true }),
          );
          return { translate: async (text: string) => text };
        },
      },
    });
  });
  const item = {
    id: "demo-nba",
    title: "Home win",
    language: "en",
    league: "NBA",
    publisher: "Example",
    publishedAt: "2026-12-09T02:00:00Z",
    url: "https://example.com/nba",
  };
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: [item], unavailable: [] } }),
  );
  await page.route("**/api/articles/demo-nba", (route) =>
    route.fulfill({
      json: {
        paragraphs: Array.from({ length: 30 }, (_, i) => `Paragraph ${i}`),
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: item.title }).click();
  const control = page.getByRole("button", { name: "日本語に切り替え" });
  const text = page.getByText("Paragraph 0", { exact: true });
  await expect(text).toBeVisible();
  const before = await text.boundingBox();
  await control.press("Enter");
  await control.press("Enter");
  const loader = page.getByRole("progressbar");
  await expect(loader).toBeVisible();
  await expect(loader.locator("svg")).toHaveCSS("animation-name", "none");
  await expect(control).toBeFocused();
  await expect(page.locator("body")).toHaveAttribute("data-starts", "1");
  await page.evaluate(() =>
    window.dispatchEvent(
      Object.assign(new Event("downloadprogress"), { loaded: 0.42 }),
    ),
  );
  await expect(loader).toHaveAttribute("aria-valuenow", "42");
  await expect(loader).toContainText("42%");
  expect(await text.boundingBox()).toEqual(before);
  await page.mouse.wheel(0, 290);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  const scroll = await page.evaluate(() => scrollY);
  await page.evaluate(() => window.dispatchEvent(new Event("downloaded")));
  await expect(loader).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "英語に切り替え" }),
  ).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  await expect(page.getByRole("status")).toHaveText("翻訳データを取得しました");
});
