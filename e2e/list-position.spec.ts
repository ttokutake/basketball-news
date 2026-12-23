import { expect, type Page, test } from "@playwright/test";
import { withSavedFeeds } from "./subscriptions";

test.use({ viewport: { width: 390, height: 780 } });
test.beforeEach(async ({ page }) => {
  await withSavedFeeds(page);
});
const key = "basketball-news:list-head";
const label = "ここから前回の一覧";
function headline(id: string) {
  return {
    id,
    league: "NBA",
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
    localStorage.setItem("basketball-news:list-position", "14"),
  );
  const ids = ["A", ...Array.from({ length: 18 }, (_, i) => String(i))];
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: ids.map(headline), unavailable: [] } }),
  );
  await page.route("**/api/articles/14", (route) =>
    route.fulfill({ json: { paragraphs: ["記事の本文"] } }),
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
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: ids.map(headline), unavailable: [] } }),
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
  await page.route("**/api/articles/0", (route) =>
    route.fulfill({ json: { paragraphs: ["記事の本文"] } }),
  );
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
      : "loads the second page once for initial alignment",
    async ({ page }) => {
      await page.addInitScript((k) => localStorage.setItem(k, "A"), key);
      let requests = 0;
      await page.route("**/api/news", (route) =>
        route.fulfill({
          json: {
            items: Array.from({ length: 20 }, (_, i) => headline(String(i))),
            nextCursor: "next",
            unavailable: [],
          },
        }),
      );
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/news?after=next", async (route) => {
        requests++;
        await gate;
        return route.fulfill({
          json: { items: [headline("Y"), headline("A")], unavailable: [] },
        });
      });
      await page.goto("/");
      await expect.poll(() => requests).toBe(1);
      if (interrupt) {
        await page.mouse.wheel(0, 350);
        await expect
          .poll(() => page.evaluate(() => scrollY))
          .toBeGreaterThan(0);
      }
      const before = await page.evaluate(() => scrollY);
      release();
      await expectBoundary(page, "A");
      if (interrupt) expect(await page.evaluate(() => scrollY)).toBe(before);
      else await expectBottom(page);
      expect(requests).toBe(1);
      expect(await saved(page)).toBe("0");
    },
  );
}

test("stops after three pages and still marks a later match on manual pagination", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "A"), key);
  let requests = 0;
  await page.route("**/api/news*", (route) => {
    const n = ++requests;
    return route.fulfill({
      json: {
        items:
          n === 4
            ? [headline("A")]
            : Array.from({ length: 20 }, (_, i) =>
                headline(String(n * 20 + i)),
              ),
        nextCursor: n < 4 ? String(n) : undefined,
        unavailable: [],
      },
    });
  });
  await page.goto("/");
  await expect(page.locator("li")).toHaveCount(60);
  await expect(page.getByText("見出し 20")).toBeInViewport();
  expect(requests).toBe(3);
  await page.mouse.wheel(0, 10000);
  await expectBoundary(page, "A");
  expect(requests).toBe(4);
  expect(await saved(page)).toBe("20");
});

test("keeps the last complete head through failures, empty lists and partial results", async ({
  page,
}) => {
  await page.addInitScript((k) => {
    if (!localStorage.getItem(k)) localStorage.setItem(k, "A");
  }, key);
  let attempt = 0;
  await page.route("**/api/news", (route) => {
    attempt++;
    if (attempt === 1) return route.fulfill({ status: 502 });
    return route.fulfill({
      json: {
        items: attempt === 2 ? [] : [headline("X"), headline("A")],
        unavailable: attempt === 3 ? ["サンプル"] : [],
      },
    });
  });
  await page.goto("/");
  await expect(page.getByText(/取得できませんでした/)).toBeVisible();
  expect(await saved(page)).toBe("A");
  await page.getByRole("button", { name: "再試行" }).click();
  await expect(page.getByText("表示できる記事はありません。")).toBeVisible();
  expect(await saved(page)).toBe("A");
  await page.reload();
  await expect(page.getByText(/取得できなかった配信元/)).toBeVisible();
  await expect(page.getByText(label)).toHaveCount(0);
  expect(await saved(page)).toBe("A");
  await page.getByRole("button", { name: "再試行" }).click();
  await expectBoundary(page, "A");
  expect(await saved(page)).toBe("X");
});

async function singleHeadline(page: Page) {
  await page.route("**/api/news", (route) =>
    route.fulfill({ json: { items: [headline("new")], unavailable: [] } }),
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
