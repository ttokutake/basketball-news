import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 780 } });
const key = "basketball-news:list-position";
function headline(n: number) {
  return {
    id: `item-${n}`,
    league: "NBA",
    title: `見出し ${n}`,
    publisher: "サンプル",
    publishedAt: "2026-12-09T02:00:00Z",
    url: `https://example.com/${n}`,
  };
}

test("remembers the furthest visible card across pages and new arrivals without opening articles", async ({
  page,
}) => {
  const items = Array.from({ length: 40 }, (_, i) => headline(i));
  let requests = 0;
  await page.route("**/api/news*", (route) => {
    const next = route.request().url().includes("after=");
    if (next) requests++;
    return route.fulfill({
      json: {
        items: next ? items.slice(20) : items.slice(0, 20),
        unavailable: [],
        nextCursor: next ? undefined : "next",
      },
    });
  });
  const saved = () => page.evaluate((k) => localStorage.getItem(k), key);
  await page.goto("/");
  await expect(page.getByText("前回ここまで")).toHaveCount(0);
  await page.locator(".news-page-marker").scrollIntoViewIfNeeded();
  const card = page.locator('[data-article="item-27"]');
  await card.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await expect.poll(saved).toBe("item-27");
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    sessionStorage.clear();
  });
  items.unshift(headline(-1));
  await page.reload();
  await expect(page.getByText("見出し -1")).toBeInViewport();
  expect(requests).toBe(1);
  expect(await saved()).toBe("item-27");
  await page.getByRole("button", { name: "前回の位置へ" }).click();
  await expect(card.getByText("前回ここまで")).toBeInViewport();
  expect(requests).toBe(2);
  await page
    .locator('[data-article="item-33"]')
    .evaluate((el) => el.scrollIntoView({ block: "end" }));
  await expect.poll(saved).toBe("item-33");
  await expect(card.getByText("前回ここまで")).toBeAttached();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.getByText("見出し -1")).toBeInViewport();
  expect(await saved()).toBe("item-33");
});

test("does not substitute another headline for a missing marker", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "gone"), key);
  await page.goto("/");
  await expect(
    page.getByText("前回の位置は今の一覧にありません。"),
  ).toBeVisible();
  await expect(page.getByText("前回ここまで")).toHaveCount(0);
});
test("shows headlines even when storage is blocked", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new Error("blocked");
      },
    }),
  );
  await page.goto("/");
  await expect(page.getByText("若手ガードが終盤に連続得点")).toBeVisible();
  await expect(page.getByText("前回の位置へ")).toHaveCount(0);
});

test("keeps the previous marker during a partial feed outage and retry", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "item-3"), key);
  let partial = true;
  await page.route("**/api/news", (route) =>
    route.fulfill({
      json: {
        items: partial ? [headline(0)] : [headline(0), headline(3)],
        unavailable: partial ? ["サンプル"] : [],
      },
    }),
  );
  await page.goto("/");
  await expect(
    page.getByText("前回の位置は今の一覧にありません。"),
  ).toBeVisible();
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe(
    "item-3",
  );
  partial = false;
  await page.getByRole("button", { name: "再試行" }).click();
  await expect(
    page.locator('[data-article="item-3"]').getByText("前回ここまで"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "前回の位置へ" }),
  ).toBeVisible();
});

test("keeps the previous visit marker through article navigation until reload", async ({
  page,
}) => {
  await page.addInitScript((k) => {
    if (!localStorage.getItem(k)) localStorage.setItem(k, "item-7");
  }, key);
  await page.route("**/api/news", (route) =>
    route.fulfill({
      json: {
        items: Array.from({ length: 20 }, (_, i) => headline(i)),
        unavailable: [],
      },
    }),
  );
  await page.route("**/api/articles/item-14", (route) =>
    route.fulfill({ json: { paragraphs: ["記事の本文"] } }),
  );
  await page.goto("/");
  const marked = page.locator("li").filter({ hasText: "前回ここまで" });
  await expect(marked).toHaveAttribute("data-article", "item-7");
  const later = page.locator('[data-article="item-14"]');
  await later.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await expect
    .poll(() => page.evaluate((k) => localStorage.getItem(k), key))
    .toBe("item-14");
  await later.getByRole("button").click();
  await expect(page.getByText("記事の本文")).toBeVisible();
  await page.goBack();
  await expect(marked).toHaveAttribute("data-article", "item-7");
  await page.reload();
  await expect(marked).toHaveAttribute("data-article", "item-14");
});
