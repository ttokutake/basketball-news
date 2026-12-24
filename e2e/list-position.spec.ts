import { expect, type Page, test } from "@playwright/test";
import { ordered, savedFeeds, withSavedFeeds } from "./subscriptions";

test.use({ viewport: { width: 390, height: 780 } });
test.beforeEach(async ({ page }) => {
  await withSavedFeeds(page, savedFeeds.slice(0, 2));
});
const key = "rss-feed-reader:list-head";
const label = "ここから前回の一覧";
function headline(id: string) {
  return {
    id,
    summary: "記事の本文",
    league: "NBA" as const,
    title: `見出し ${id}`,
    publisher: "サンプル",
    publishedAt: "2026-12-09T02:00:00Z",
    url: `https://example.com/${id}`,
  };
}
const saved = (page: Page) =>
  page.evaluate((k) => localStorage.getItem(k), key);
async function expectBoundary(page: Page, id: string) {
  await expect(page.getByText(label)).toHaveCount(1);
  await expect(
    page.locator(
      `[data-article="${id}"] > .list-boundary:first-child + button`,
    ),
  ).toHaveText(`見出し ${id}`);
  await expect(page.getByRole("button", { name: /前回/ })).toHaveCount(0);
}

test("remembers the list head across scrolling and article navigation, then advances on reload", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("rss-feed-reader:list-position", "14"),
  );
  const ids = ["A", ...Array.from({ length: 18 }, (_, i) => String(i))];
  await page.route("**/api/feed", (route) =>
    route.fulfill({ json: ordered(ids.map(headline)) }),
  );
  await page.goto("/");
  await expect.poll(() => saved(page)).toBe("A");
  await expect(page.getByText(label)).toHaveCount(0);
  const firstTop = () =>
    page
      .locator("li")
      .first()
      .evaluate((el) => el.getBoundingClientRect().top);
  const initialTop = await firstTop();
  async function expectNaturalStart(id: string) {
    await expect(page.locator("li button").first()).toHaveText(`見出し ${id}`);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(await firstTop()).toBe(initialTop);
    await expect(page.getByText(label)).toBeInViewport();
  }
  async function openAndReturn() {
    const button = page.getByRole("button", { name: "見出し 14" });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await expect(page.getByText("記事の本文")).toBeVisible();
    await page.goBack();
    await expect(button).toBeAttached();
  }
  await openAndReturn();
  expect(await saved(page)).toBe("A");
  ids.unshift("X", "Y");
  await page.reload();
  await expectBoundary(page, "A");
  await expectNaturalStart("X");
  expect(await saved(page)).toBe("X");
  await openAndReturn();
  await expectBoundary(page, "A");
  ids.unshift("Z");
  await page.reload();
  await expectBoundary(page, "X");
  await expectNaturalStart("Z");
  await page.reload();
  await expect(page.getByText("見出し Z")).toBeVisible();
  await expect.poll(() => saved(page)).toBe("Z");
  await expect(page.getByText(label)).toHaveCount(0);
});

async function expectBottom(page: Page) {
  const nav = await page.getByRole("navigation").boundingBox();
  if (!nav) throw new Error("No navigation");
  await expect
    .poll(() =>
      page
        .locator('[data-article="A"]')
        .evaluate(
          (el, bottom) => Math.abs(el.getBoundingClientRect().bottom - bottom),
          nav.y,
        ),
    )
    .toBeLessThan(2);
}

test("starts at the previous head and scrolls up toward the newest article", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "A"), key);
  const ids = [
    ...Array.from({ length: 12 }, (_, i) => String(i)),
    "A",
    "older",
  ];
  await page.route("**/api/feed", (route) =>
    route.fulfill({ json: ordered(ids.map(headline)) }),
  );
  await page.goto("/");
  await expectBoundary(page, "A");
  await expectBottom(page);
  await expect(page.getByText("見出し 11")).toBeInViewport();
  const older = await page.locator('[data-article="older"]').boundingBox();
  const nav = await page.getByRole("navigation").boundingBox();
  expect(older?.y).toBeGreaterThanOrEqual((nav?.y ?? 780) - 1);
  await page.mouse.wheel(0, -2500);
  await expect(page.getByText("見出し 0", { exact: true })).toBeInViewport();
  expect(await saved(page)).toBe("0");
  await page.getByRole("button", { name: "見出し 0", exact: true }).click();
  await expect(page.getByText("記事の本文")).toBeVisible();
  await page.goBack();
  await expectBoundary(page, "A");
  await expect(page.getByText("見出し 0", { exact: true })).toBeInViewport();
});

for (const interrupt of [false, true]) {
  test(
    interrupt
      ? "cancels pending alignment on manual scroll"
      : "loads the second page from the same snapshot for alignment",
    async ({ page }) => {
      await page.addInitScript((k) => localStorage.setItem(k, "A"), key);
      const ids = [...Array.from({ length: 21 }, (_, i) => String(i)), "A"];
      let requests = 0;
      await page.route("**/api/feed", (route) => {
        requests++;
        return route.fulfill({ json: ordered(ids.map(headline)) });
      });
      await page.goto("/");
      if (interrupt) {
        // Keep the cached first page visible until the user has scrolled.
        await expectBoundary(page, "A");
        await expectBottom(page);
        expect(requests).toBe(2);
        requests = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route("**/api/feed", async (route) => {
          await gate;
          await route.fallback();
        });
        await page.reload();
        await expect(page.locator("li")).toHaveCount(20);
        await page.mouse.wheel(0, 350);
        await expect
          .poll(() => page.evaluate(() => scrollY))
          .toBeGreaterThan(0);
        // Browser scroll anchoring compensates when the updating label disappears.
        const anchor = page.getByRole("button", {
          name: "見出し 4",
          exact: true,
        });
        await expect(anchor).toBeInViewport();
        const top = () =>
          anchor.evaluate((el) => el.getBoundingClientRect().top);
        const before = await top();
        release();
        await expect.poll(() => saved(page)).toBe("0");
        await expect(page.locator("li")).toHaveCount(20);
        await expect.poll(top).toBe(before);
        await page.mouse.wheel(0, 10000);
        await expectBoundary(page, "A");
        await expect(
          page.getByText("見出し 0", { exact: true }),
        ).not.toBeInViewport();
      } else {
        await expectBoundary(page, "A");
        await expectBottom(page);
      }
      expect(requests).toBe(2);
      expect(await saved(page)).toBe("0");
    },
  );
}

test("stops after three pages and still marks a later match on manual pagination", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "A"), key);
  let requests = 0;
  await page.route("**/api/feed", (route) => {
    requests++;
    const start =
      route.request().postDataJSON().feed === savedFeeds[0].url ? 0 : 30;
    const items = Array.from({ length: 30 }, (_, i) =>
      headline(String(start + i)),
    );
    if (start) items.push(headline("A"));
    const data = ordered(items);
    if (start)
      for (const item of data.items)
        item.publishedAt = item.publishedAt.replace("12-09", "12-08");
    return route.fulfill({ json: data });
  });
  await page.goto("/");
  await expect(page.locator("li")).toHaveCount(60);
  await expect(page.getByText("見出し 0", { exact: true })).toBeInViewport();
  await page.mouse.wheel(0, 10000);
  await expectBoundary(page, "A");
  expect(requests).toBe(2);
  expect(await saved(page)).toBe("0");
});

test("keeps the last complete head through failures, empty lists and partial results", async ({
  page,
}) => {
  await page.addInitScript((k) => {
    if (!localStorage.getItem(k)) localStorage.setItem(k, "A");
  }, key);
  let attempt = 1;
  await page.route("**/api/feed", (route) => {
    if (
      attempt === 1 ||
      (attempt === 3 &&
        route.request().postDataJSON().feed === savedFeeds[0].url)
    )
      return route.fulfill({ status: 502 });
    return route.fulfill({
      json: ordered(attempt === 2 ? [] : [headline("X"), headline("A")]),
    });
  });
  await page.goto("/");
  await expect(page.getByText(/取得できませんでした/)).toBeVisible();
  expect(await saved(page)).toBe("A");
  attempt++;
  await page.getByRole("button", { name: "再試行" }).click();
  await expect(page.getByText("表示できる記事はありません。")).toBeVisible();
  expect(await saved(page)).toBe("A");
  attempt++;
  await page.reload();
  await expect(page.getByText(/取得できなかった配信元/)).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
  expect(await saved(page)).toBe("A");
  attempt++;
  await page.getByRole("button", { name: "再試行" }).click();
  await expectBoundary(page, "A");
  expect(await saved(page)).toBe("X");
});

async function singleHeadline(page: Page) {
  await page.route("**/api/feed", (route) =>
    route.fulfill({ json: ordered([headline("new")]) }),
  );
}

test("does not substitute another article when the previous head is gone", async ({
  page,
}) => {
  await singleHeadline(page);
  await page.addInitScript((k) => localStorage.setItem(k, "gone"), key);
  await page.goto("/");
  await expect.poll(() => saved(page)).toBe("new");
  await expect(page.getByText(label)).toHaveCount(0);
});

test("shows subscribed headlines even when saving the list head fails", async ({
  page,
}) => {
  await singleHeadline(page);
  await page.addInitScript((head) => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (k === head) throw new Error("blocked");
      original.call(this, k, value);
    };
  }, key);
  await page.goto("/");
  await expect(page.getByText("見出し new")).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
});
