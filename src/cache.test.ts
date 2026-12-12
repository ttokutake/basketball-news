import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { loadCached } from "./cache";

const key = "basketball-news:v6:article";
const storage = new Map<string, string>();
const setItem = vi.fn((name: string, value: string) =>
  storage.set(name, value),
);

beforeEach(() => {
  storage.clear();
  setItem.mockClear();
  vi.useFakeTimers();
  vi.setSystemTime(100);
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => storage.get(name),
    setItem,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("reuses fresh entries and replaces them when they expire", async () => {
  const fetchValue = vi
    .fn()
    .mockResolvedValueOnce("first")
    .mockResolvedValueOnce("second");
  const publish = vi.fn();
  await loadCached("article", 20, fetchValue, publish);
  await loadCached("article", 20, fetchValue, publish);
  expect(fetchValue).toHaveBeenCalledTimes(1);
  vi.setSystemTime(120);
  await loadCached("article", 20, fetchValue, publish);
  expect(publish.mock.calls).toEqual([
    ["first", "updated"],
    ["first", "cached"],
    ["first", "stale"],
    ["second", "updated"],
  ]);
  expect(JSON.parse(storage.get(key) ?? "").savedAt).toBe(120);
});

test("keeps the expired value after failure and shares a subsequent request", async () => {
  storage.set(key, JSON.stringify({ savedAt: 10, value: "old" }));
  const publish = vi.fn();
  const failed = vi.fn().mockRejectedValue(new Error("offline"));
  await expect(loadCached("article", 20, failed, publish)).rejects.toThrow(
    "offline",
  );
  expect(publish).toHaveBeenCalledWith("old", "stale");
  expect(JSON.parse(storage.get(key) ?? "").value).toBe("old");
  const fetchValue = vi.fn().mockResolvedValue("new");
  await Promise.all([
    loadCached("article", 20, fetchValue, publish),
    loadCached("article", 20, fetchValue, publish),
  ]);
  expect(fetchValue).toHaveBeenCalledTimes(1);
});

test("accepts partial results and continues when storage is unavailable", async () => {
  storage.set(key, "{");
  const publish = vi.fn();
  await loadCached(
    "article",
    20,
    async () => "partial",
    publish,
    () => false,
  );
  expect(setItem).not.toHaveBeenCalled();
  vi.stubGlobal("sessionStorage", undefined);
  await loadCached("article", 20, async () => "complete", publish);
  expect(publish.mock.calls).toEqual([
    ["partial", "updated"],
    ["complete", "updated"],
  ]);
});
