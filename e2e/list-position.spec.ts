import { expect, type Page, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 780 } });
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
  await expect(page.locator("li button").first()).toHaveText("見出し X");
  expect(await saved(page)).toBe("X");
  await openAndReturn();
  await expectBoundary(page, "A");
  ids.unshift("Z");
  await page.reload();
  await expectBoundary(page, "X");
  await page.reload();
  await expect(page.getByText("見出し Z")).toBeVisible();
  await expect.poll(() => saved(page)).toBe("Z");
  await expect(page.getByText(label)).toHaveCount(0);
});

test("waits for ordinary pagination to reveal the boundary", async ({
  page,
}) => {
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
  await page.route("**/api/news?after=next", (route) => {
    requests++;
    return route.fulfill({
      json: { items: [headline("Y"), headline("A")], unavailable: [] },
    });
  });
  await page.goto("/");
  await expect.poll(() => saved(page)).toBe("0");
  expect(requests).toBe(0);
  await expect(page.getByText(label)).toHaveCount(0);
  await page.mouse.wheel(0, 3000);
  await expectBoundary(page, "A");
  await page.mouse.wheel(0, 600);
  await expect(page.getByText(label)).toBeInViewport();
  expect(requests).toBe(1);
  expect(await saved(page)).toBe("0");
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

test("does not substitute another article when the previous head is gone", async ({
  page,
}) => {
  await page.addInitScript((k) => localStorage.setItem(k, "gone"), key);
  await page.goto("/");
  await expect.poll(() => saved(page)).toBe("demo-nba");
  await expect(page.getByText(label)).toHaveCount(0);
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
  await expect(page.getByText(label)).toHaveCount(0);
});
