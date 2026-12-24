import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { BlockList } from "node:net";
import { Readable } from "node:stream";
import { accept } from "../src/feed.ts";

const blockedAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blockedAddresses.addSubnet(address, prefix);
}

export function isBlockedIPv4(address: string) {
  return blockedAddresses.check(address);
}

export async function fetchPublic(url: URL, signal: AbortSignal) {
  const addresses = await lookup(url.hostname, { family: 4, all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((a) => isBlockedIPv4(a.address)))
    throw new Error("No public address");
  // Do not resolve the hostname a second time. Keep TLS verification on it.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      url,
      {
        agent: false,
        family: 4,
        signal,
        headers: { Accept: accept, "Accept-Encoding": "identity" },
        lookup: (_hostname, _options, done) =>
          done(null, addresses[0].address, 4),
      },
      resolve,
    ).once("error", reject);
  });
  if (
    response.statusCode !== 200 ||
    (response.headers["content-encoding"] ?? "identity") !== "identity"
  ) {
    response.destroy();
    throw new Error("Unavailable");
  }
  const headers = new Headers();
  for (const name of ["content-type", "content-range", "content-length"]) {
    const value = response.headers[name];
    if (value !== undefined) headers.set(name, String(value));
  }
  return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
    headers,
  });
}
