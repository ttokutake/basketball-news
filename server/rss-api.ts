import { SaxesParser } from "saxes";
import { pageNews } from "./news-page.ts";
import { parseFeed, type Source } from "./rss.ts";
import { sources } from "./sources.ts";

const privateResponse = { headers: { "Cache-Control": "private, no-store" } };

class UpstreamError extends Error {}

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
  const prefix = new Uint8Array(2);
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done)
        return {
          xml: text + decoder.decode(),
          length,
          gzip: prefix[0] === 0x1f && prefix[1] === 0x8b,
        };
      if (length < 2) prefix.set(value.subarray(0, 2 - length), length);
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

function bodyKind(xml: string, length: number, gzip: boolean) {
  if (!length) return "empty";
  if (gzip) return "gzip-prefix";
  const start = xml.trimStart();
  if (!start) return "blank";
  if (/^<(?:!doctype\s+html|html|head|body)(?:\s|>)/i.test(start))
    return "html-like";
  return start.startsWith("<") ? "other-markup" : "other";
}

// Inspect only the prolog and first start tag. Stop before any DTD.
function markupDetails(xml: string) {
  let rest = xml.slice(0, 2048).trimStart();
  let declaration = false;
  let instruction = false;
  let root = "unknown";
  while (rest.startsWith("<!--") || rest.startsWith("<?")) {
    const comment = rest.startsWith("<!--");
    const delimiter = comment ? "-->" : "?>";
    const end = rest.indexOf(delimiter, comment ? 4 : 2);
    if (end < 0) break;
    if (!comment) {
      if (/^<\?xml\s/.test(rest)) declaration = true;
      else instruction = true;
    }
    rest = rest.slice(end + delimiter.length).trimStart();
  }
  const doctype = /^<!DOCTYPE\s/i.test(rest);
  if (/^<[a-zA-Z_]/.test(rest)) {
    const end = rest.indexOf(">");
    const tag = rest.slice(0, end + 1);
    if (end >= 0 && !tag.slice(1).includes("<")) {
      const parser = new SaxesParser({ xmlns: true });
      parser.on("opentag", ({ local, uri }) => {
        if (local === "feed" && uri === "http://www.w3.org/2005/Atom")
          root = "atom";
        else if (
          local === "RDF" &&
          uri === "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        )
          root = "rdf";
        else if (local === "rss" && !uri) root = "rss";
        else if (
          local.toLowerCase() === "html" &&
          (!uri || uri === "http://www.w3.org/1999/xhtml")
        )
          root = "html";
        else root = "other";
      });
      try {
        parser.write(tag);
      } catch {
        root = "unknown";
      }
    }
  }
  return `, declaration=${declaration}, pi=${instruction}, doctype=${doctype}, root=${root}`;
}

function encodingKind(headers: Headers) {
  const encoding = headers.get("content-encoding")?.toLowerCase();
  if (encoding === undefined) return "absent";
  return ["gzip", "br", "deflate", "identity", "zstd"].includes(encoding)
    ? encoding
    : "other";
}

async function fetchFeed(source: Source) {
  const response = await upstream(
    source,
    source.rssWithHtmlContentType ? /(?:xml|rss|text\/html)/i : /(?:xml|rss)/i,
  );
  const { xml, length, gzip } = await boundedText(response);
  if (!isRssDocument(xml)) {
    let detail = "";
    if (source.id === "nba-sweetdays") {
      const kind = bodyKind(xml, length, gzip);
      const markup =
        kind === "other-markup" || kind === "html-like"
          ? markupDetails(xml)
          : "";
      detail = ` (body=${kind}, encoding=${encodingKind(response.headers)}${markup})`;
    }
    throw new UpstreamError(`Expected an RSS document${detail}`);
  }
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
    .map(({ publisher, league }) =>
      configured.some(
        (source) => source.publisher === publisher && source.league !== league,
      )
        ? `${publisher}（${league}）`
        : publisher,
    );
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
