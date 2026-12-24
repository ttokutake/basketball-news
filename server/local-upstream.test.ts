import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { fetchPublic } from "./local-upstream";

const { dns, get } = vi.hoisted(() => ({ dns: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: dns }));
vi.mock("node:https", () => ({ get }));

test("local relay rejects private and mixed DNS answers before connecting", async () => {
  const url = new URL("https://feeds.example.org/rss");
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.64.0.1",
    "192.168.1.1",
    "172.16.0.1",
    "0.0.0.0",
    "198.18.0.1",
    "224.0.0.1",
  ]) {
    dns.mockResolvedValueOnce([{ address: "93.184.216.34" }, { address }]);
    await expect(
      fetchPublic(url, new AbortController().signal),
    ).rejects.toThrow();
  }
  expect(get).not.toHaveBeenCalled();
});

test("local HTTPS keeps the hostname but pins the vetted address and never re-resolves it", async () => {
  const url = new URL("https://feeds.example.org/feed");
  dns.mockClear().mockResolvedValueOnce([{ address: "93.184.216.34" }]);
  get.mockImplementationOnce((_url, options, resolve) => {
    expect(options.agent).toBe(false);
    const done = vi.fn();
    options.lookup(_url.hostname, {}, done);
    expect(done).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    resolve(
      Object.assign(Readable.from([Buffer.from("fixture")]), {
        statusCode: 200,
        headers: { "content-type": "text/xml" },
      }),
    );
    return new EventEmitter();
  });
  const result = await fetchPublic(url, new AbortController().signal);
  expect(await result.text()).toBe("fixture");
  expect(dns).toHaveBeenCalledExactlyOnceWith(url.hostname, {
    all: true,
    family: 4,
  });
  expect(get).toHaveBeenCalledExactlyOnceWith(
    url,
    expect.objectContaining({ family: 4 }),
    expect.anything(),
  );
});
