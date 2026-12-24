import {
  accept,
  boundedText,
  cbsFeed,
  decodeFeed,
  feedUrl,
} from "../src/feed.ts";

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};
const requestLimit = 2048;
const reject = (status: number) => new Response(null, { status, headers });

// Cloudflare's global fetch blocks private DNS targets when connecting.
// The local server supplies a separate, DNS-pinned HTTPS transport.
async function upstream(url: URL, signal: AbortSignal) {
  return fetch(url.href, {
    method: "GET",
    redirect: "manual",
    cache: "no-store",
    credentials: "omit",
    headers: { Accept: accept },
    signal,
  });
}

let active = 0;
type RateLimit = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};
type Environment = {
  FEED_RATE_LIMIT: RateLimit;
  RELAY_RATE_LIMIT: RateLimit;
};

export async function relay(
  request: Request,
  get: typeof upstream,
  allowed: () => Promise<boolean>,
) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/feed") return reject(404);
  if (request.method !== "POST")
    return new Response(null, {
      status: 405,
      headers: { ...headers, Allow: "POST" },
    });
  if (url.search || url.hash) return reject(400);
  if (
    request.headers.get("Origin") !== url.origin ||
    request.headers.get("Sec-Fetch-Site") !== "same-origin" ||
    request.headers.get("X-RSS-Relay") !== "1"
  )
    return reject(403);
  if (
    request.headers.get("Content-Type") !== "application/json" ||
    request.headers.has("Content-Encoding") ||
    !request.body
  )
    return reject(415);
  if (Number(request.headers.get("Content-Length")) > requestLimit)
    return reject(413);
  if (active >= 6) return reject(429);
  active++;
  try {
    let target: URL;
    try {
      const input = JSON.parse(
        await boundedText(
          request.body,
          requestLimit,
          AbortSignal.any([request.signal, AbortSignal.timeout(3000)]),
        ),
      );
      if (typeof input?.feed !== "string" || Object.keys(input).length !== 1)
        return reject(400);
      const canonical = feedUrl(input.feed);
      target = new URL(canonical);
      if (
        canonical !== input.feed ||
        target.hostname === url.hostname.replace(/\.$/, "") ||
        target.hostname.endsWith(".example") ||
        canonical === cbsFeed
      )
        return reject(400);
    } catch {
      return reject(400);
    }
    if (!(await allowed()))
      return new Response(null, {
        status: 429,
        headers: { ...headers, "Retry-After": "60" },
      });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    const response = await get(target, signal);
    const data = await decodeFeed(response, target.href, true);
    return Response.json(data, { headers });
  } catch {
    return reject(502);
  } finally {
    active--;
  }
}

export default {
  fetch(request: Request, env: Environment) {
    return relay(request, upstream, async () => {
      const ip = request.headers.get("CF-Connecting-IP");
      if (!ip || !env?.FEED_RATE_LIMIT || !env.RELAY_RATE_LIMIT) return false;
      return (
        (await env.FEED_RATE_LIMIT.limit({ key: ip })).success === true &&
        (await env.RELAY_RATE_LIMIT.limit({ key: "all" })).success === true
      );
    });
  },
};
