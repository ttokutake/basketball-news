import { pageNews } from "./news-page.ts";
import { parseFeed, type Source } from "./rss.ts";
import { sources } from "./sources.ts";

const privateResponse = { headers: { "Cache-Control": "private, no-store" } };

class UpstreamError extends Error {}

async function guardianErrorDetails(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let sample = "";
  let remaining = 4096;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, remaining);
      sample += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
    }
    sample += decoder.decode();
  } catch {
    return " (unable to read HTML error page)";
  } finally {
    await reader.cancel().catch(() => {});
  }

  const heading = /<(?:title|h1)\b[^>]*>([^<]{1,120})<\/(?:title|h1)\s*>/i
    .exec(sample)?.[1]
    ?.trim()
    .replace(/\s+/g, " ");
  const indicators = sample.match(
    /client challenge|access denied|not acceptable|request blocked|captcha|fastly/gi,
  );
  const details = [
    heading,
    ...new Set(indicators?.map((term) => term.toLowerCase())),
  ]
    .filter(Boolean)
    .join(", ");
  return details
    ? ` (HTML error page: ${details})`
    : " (no error title or known indicator in HTML prefix)";
}

async function upstream(source: Source, accept: RegExp) {
  const response = await fetch(source.feedUrl, {
    headers: {
      Accept:
        "application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !accept.test(contentType)) {
    const format = /html/i.test(contentType) ? "html" : "other";
    let detail = "";
    if (
      source.id === "guardian-nba" &&
      response.status === 406 &&
      format === "html"
    ) {
      detail = await guardianErrorDetails(response);
    } else {
      await response.body?.cancel();
    }
    throw new UpstreamError(
      `HTTP ${response.status} (unexpected upstream response, format: ${format})${detail}`,
    );
  }
  return response;
}

async function boundedText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new UpstreamError("Missing upstream body");
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > 2 * 1024 * 1024)
        throw new UpstreamError("Upstream body too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

function isRssDocument(xml: string) {
  const whitespace = /\s*/y;
  const root = /<rss[\s>]/iy;
  let cursor = 0;
  while (cursor < xml.length) {
    whitespace.lastIndex = cursor;
    whitespace.exec(xml);
    cursor = whitespace.lastIndex;

    if (xml.startsWith("<!--", cursor)) {
      const end = xml.indexOf("-->", cursor + 4);
      if (end < 0) return false;
      cursor = end + 3;
    } else if (xml.startsWith("<?xml", cursor)) {
      const end = xml.indexOf("?>", cursor + 5);
      if (end < 0) return false;
      cursor = end + 2;
    } else {
      root.lastIndex = cursor;
      return root.test(xml);
    }
  }
  return false;
}

async function fetchFeed(source: Source) {
  const response = await upstream(
    source,
    source.rssWithHtmlContentType ? /(?:xml|rss|text\/html)/i : /(?:xml|rss)/i,
  );
  const xml = await boundedText(response);
  if (!isRssDocument(xml)) throw new UpstreamError("Expected an RSS document");
  return xml;
}

async function news(configured: readonly Source[], after?: string) {
  const results = await Promise.allSettled(
    configured.map(async (source) => {
      try {
        return parseFeed(await fetchFeed(source), source);
      } catch (error) {
        console.warn("RSS feed unavailable", {
          source: source.id,
          reason:
            error instanceof UpstreamError
              ? error.message
              : error instanceof Error
                ? error.name
                : "Unknown error",
        });
        throw error;
      }
    }),
  );
  const unavailable = configured
    .filter((_, index) => results[index].status === "rejected")
    .map((source) => source.publisher);
  if (unavailable.length === configured.length)
    return Response.json({ unavailable }, { status: 502 });
  const items = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  return Response.json(pageNews(items, unavailable, after), privateResponse);
}

const articlePath = "/api/articles/";

export async function rssApi(path: string, after?: string) {
  if (path === "/api/news") return news(sources, after);
  if (!path.startsWith(articlePath)) return new Response(null, { status: 404 });

  let id: string;
  try {
    id = decodeURIComponent(path.slice(articlePath.length));
  } catch {
    return new Response(null, { status: 400 });
  }

  const source = sources.find((source) => id.startsWith(`${source.id}:`));
  if (!source) return new Response(null, { status: 403 });
  try {
    let article:
      | {
          rssContent: string;
          author?: string;
          image?: { url: string; alt: string };
        }
      | undefined;
    parseFeed(
      await fetchFeed(source),
      source,
      (item, rssContent, author, mainImageUrl) => {
        if (item.id !== id) return;
        article = {
          rssContent,
          author,
          image: mainImageUrl ? { url: mainImageUrl, alt: "" } : undefined,
        };
      },
    );
    return article
      ? Response.json(article, privateResponse)
      : new Response(null, { status: 403 });
  } catch {
    return new Response(null, { status: 502 });
  }
}
