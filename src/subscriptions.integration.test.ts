import { afterEach, expect, test, vi } from "vitest";
import { subscribe } from "./subscriptions";

afterEach(() => vi.unstubAllGlobals());

test("never relays offline requests, explicit timeouts, HTTP denials or invalid direct documents", async () => {
  for (const failure of [
    new DOMException("timed out", "TimeoutError"),
    new Response(null, { status: 403 }),
    new Response(null, { status: 429 }),
    new Response("<html/>", { headers: { "content-type": "text/xml" } }),
    new TypeError("offline"),
  ]) {
    vi.stubGlobal("navigator", { onLine: !(failure instanceof TypeError) });
    const fetch = vi.fn(async () => {
      if (failure instanceof Response) return failure;
      throw failure;
    });
    vi.stubGlobal("fetch", fetch);
    await expect(subscribe("https://feeds.example.org/feed")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
