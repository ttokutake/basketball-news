import { pageNews } from "./news-page.ts";
import { parseFeed, type Source } from "./rss.ts";
import { sources } from "./sources.ts";

const privateResponse = { headers: { "Cache-Control": "private, no-store" } };

async function upstream(url: string, accept: RegExp) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (
    !response.ok ||
    !accept.test(response.headers.get("content-type") ?? "")
  ) {
    throw new Error("Invalid upstream response");
  }
  return response;
}

async function boundedText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing upstream body");
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > 2 * 1024 * 1024) throw new Error("Upstream body too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

async function fetchFeed(source: Source) {
  const response = await upstream(
    source.feedUrl,
    source.rssWithHtmlContentType ? /(?:xml|rss|text\/html)/i : /(?:xml|rss)/i,
  );
  const xml = await boundedText(response);
  if (
    !/^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<rss[\s>]/i.test(xml)
  )
    throw new Error("Expected an RSS document");
  return xml;
}

async function news(configured: readonly Source[], after?: string) {
  const results = await Promise.allSettled(
    configured.map(async (source) => {
      return parseFeed(await fetchFeed(source), source);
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
