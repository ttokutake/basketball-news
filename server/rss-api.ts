import { feedText } from "../src/feed-text.ts";
import { pageNews } from "./news-page.ts";
import { allowsArticle, parseFeed, type Source } from "./rss.ts";
import { sources } from "./sources.ts";

const privateResponse = { headers: { "Cache-Control": "private, no-store" } };

class UpstreamError extends Error {}

async function upstream(source: Source, accept: RegExp) {
  const response = await fetch(source.feedUrl, {
    method: "GET",
    credentials: "omit",
    headers: {
      Accept:
        "application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (
    response.status !== 200 ||
    response.redirected ||
    !accept.test(contentType)
  ) {
    const format = /html/i.test(contentType) ? "html" : "other";
    await response.body?.cancel();
    throw new UpstreamError(
      `HTTP ${response.status} (unexpected upstream response, format: ${format})`,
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

async function news(
  configured: readonly Source[],
  after: string | undefined,
  selected: boolean,
  publicList: boolean,
) {
  // Only return a short excerpt for the requested page. Never fetch article pages.
  const descriptions = new Map<string, string>();
  const results = await Promise.allSettled(
    configured.map(async (source) => {
      try {
        return parseFeed(
          await fetchFeed(source),
          source,
          publicList
            ? (item, _content, _author, _image, description) => {
                if (description) descriptions.set(item.id, description);
              }
            : undefined,
        );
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
  const failed = configured.filter(
    (_, index) => results[index].status === "rejected",
  );
  const unavailable = failed.map((source) => source.publisher);
  if (unavailable.length === configured.length)
    return Response.json({ unavailable }, { status: 502 });
  const items = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  const data = pageNews(items, unavailable, after, selected ? 300 : 20);
  if (publicList) {
    data.items = data.items.map(
      ({
        id,
        title,
        publisher,
        league,
        language,
        publishedAt,
        url,
        thumbnailUrl,
      }) => ({
        id,
        title,
        publisher,
        league,
        language,
        publishedAt,
        url,
        thumbnailUrl,
        summary: feedText(descriptions.get(id), 400),
      }),
    );
  }
  if (failed.length) data.unavailableIds = failed.map((s) => s.id);
  return Response.json(data, privateResponse);
}

const articlePath = "/api/articles/";

export async function listNews(
  after: string | undefined,
  selection: string | undefined,
  mode:
    | "loopback"
    | {
        limit: (
          cost: number,
          load: () => Promise<Response>,
        ) => Promise<Response>;
      },
) {
  let chosen = sources;
  if (selection !== undefined) {
    if (selection.length > 256 || after !== undefined)
      return new Response(null, { status: 400 });
    const ids = selection.split(",");
    chosen = sources.filter((s) => ids.includes(s.id));
    if (chosen.length !== ids.length)
      return new Response(null, { status: 400 });
  }
  const load = () =>
    news(chosen, after, selection !== undefined, mode !== "loopback");
  return mode === "loopback" ? load() : mode.limit(chosen.length, load);
}

// Used only by Vite on loopback. The public Worker has no article endpoint.
export async function rssApi(path: string, after?: string, selection?: string) {
  if (path === "/api/news") return listNews(after, selection, "loopback");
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
    const articleUrl = new URL(id.slice(source.id.length + 1));
    if (
      !allowsArticle(source, articleUrl) ||
      articleUrl.hash ||
      id !== `${source.id}:${articleUrl.href}`
    )
      return new Response(null, { status: 403 });
  } catch {
    return new Response(null, { status: 400 });
  }
  return articleResponse(source, id);
}

async function articleResponse(source: Source, id: string) {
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
