import { expect, test, vi } from "vitest";
import worker from "./worker";

test("serves demo API without reaching upstream and rejects unsupported methods", async () => {
  const upstream = vi.spyOn(globalThis, "fetch");
  try {
    const url = "https://app.example/api/news";
    const env = { DEMO_MODE: "true" };
    const response = await worker.fetch(new Request(url), env);
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(2);

    const write = await worker.fetch(new Request(url, { method: "POST" }), env);
    expect(write.status).toBe(405);
    expect(write.headers.get("allow")).toBe("GET");
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
  }
});

test("rejects article URLs when no source is configured", async () => {
  const encodedId = encodeURIComponent("demo:https://example.com/articles/1");
  const request = new Request(`https://app.example/api/articles/${encodedId}`);
  const upstream = vi.spyOn(globalThis, "fetch");
  try {
    expect((await worker.fetch(request, {})).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    upstream.mockRestore();
  }
});
