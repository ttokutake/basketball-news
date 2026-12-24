import { SaxesParser } from "saxes";
import { embeddedImage, type FeedImage, mediaImage } from "./feed-image";
import { feedText } from "./feed-text";
import type { Headline } from "./news";

export type FeedResult = { title: string; items: Headline[] };
const maxUrlLength = 1024;
const maxBytes = 1024 * 1024;

// URL normalizes alternate IPv4 spellings before the DNS-name check.
function webUrl(input: string, base?: string) {
  if (input.length > maxUrlLength || /[\\\p{Cc}]/u.test(input))
    throw new Error("URL");
  const url = new URL(input, base);
  const host = url.hostname;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > maxUrlLength ||
    host.length > 253 ||
    !/^[a-z]{2,63}$/.test(host.split(".").at(-1) ?? "") ||
    !host.includes(".") ||
    host
      .split(".")
      .some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    /\.(?:localhost|local|localdomain|internal|home|lan|arpa|onion|invalid|test)$/.test(
      host,
    )
  )
    throw new Error("URL");
  url.hash = "";
  return url;
}

export function feedUrl(input: string) {
  const value = input.trim();
  if (!/^https:\/\//i.test(value) || /\s/.test(value)) throw new Error("URL");
  const url = webUrl(value);
  // Only common feed format options are accepted in the query string.
  if (url.search && !/^\?(feed|format)=(rss2?|atom|xml)$/i.test(url.search))
    throw new Error("URL");
  return url.href;
}

export function parseSubscription(xml: string, source: string): FeedResult {
  const parser = new SaxesParser({ xmlns: true });
  const stack: { name: string; base: string; english: boolean }[] = [];
  const items: Headline[] = [];
  const seen = new Set<string>();
  let atom = false;
  let channel = false;
  let title = "";
  let english = false;
  let entry:
    | {
        images: FeedImage[];
        content: string;
        summary: string;
        title: string;
        link: string;
        date: string;
        updated: string;
        english: boolean;
        base: string;
      }
    | undefined;
  const invalid = (): never => {
    throw new Error("Invalid feed");
  };
  parser.on("doctype", invalid);
  parser.on("opentag", (tag) => {
    const parent = stack.at(-1);
    const name = tag.local;
    const lang = tag.attributes["xml:lang"]?.value;
    const base = tag.attributes["xml:base"]?.value;
    stack.push({
      name,
      base: base
        ? webUrl(base, parent?.base ?? source).href
        : (parent?.base ?? source),
      english: lang ? /^en(?:-|$)/i.test(lang) : (parent?.english ?? false),
    });
    if (stack.length > 32) invalid();
    if (!parent) {
      atom = name === "feed" && tag.uri === "http://www.w3.org/2005/Atom";
      if (!atom && name !== "rss") invalid();
      return;
    }
    if (!atom && stack.length === 2 && name === "channel") channel = true;
    if (
      stack.length === (atom ? 2 : 3) &&
      parent.name === (atom ? "feed" : "channel") &&
      name === (atom ? "entry" : "item")
    ) {
      entry = {
        images: [],
        content: "",
        summary: "",
        title: "",
        link: "",
        date: "",
        updated: "",
        english: stack.at(-1)?.english ?? false,
        base: stack.at(-1)?.base ?? source,
      };
    }
    if (entry && entry.images.length < 16) {
      const image = mediaImage(tag, stack.at(-1)?.base ?? source);
      if (image) entry.images.push(image);
    }
    if (entry && stack.length === (atom ? 3 : 4) && name === "link") {
      if (
        atom &&
        (tag.attributes.rel?.value ?? "alternate") === "alternate" &&
        !entry.link
      ) {
        entry.link = tag.attributes.href?.value ?? "";
        entry.base = stack.at(-1)?.base ?? source;
      } else if (!atom && !tag.uri) entry.base = stack.at(-1)?.base ?? source;
    }
  });
  function text(value: string) {
    const field = stack.at(-1)?.name;
    if (
      stack.length === (atom ? 2 : 3) &&
      stack.at(-2)?.name === (atom ? "feed" : "channel")
    ) {
      if (field === "title") title += value;
      if (field === "language" && /^en(?:-|$)/i.test(value.trim()))
        english = true;
    }
    if (!entry || stack.length !== (atom ? 3 : 4)) return;
    if (field === "title") entry.title += value;
    if (field === (atom ? "summary" : "description")) entry.summary += value;
    if (field === (atom ? "content" : "encoded")) entry.content += value;
    if (!atom && field === "link") entry.link += value;
    if (field === (atom ? "published" : "pubDate")) entry.date += value;
    if (field === "updated" || field === "date") entry.updated += value;
  }
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => {
    const closing = stack.pop();
    if (
      !entry ||
      stack.length !== (atom ? 1 : 2) ||
      closing?.name !== (atom ? "entry" : "item")
    )
      return;
    const item = entry;
    entry = undefined;
    const headline = item.title.replace(/\s+/g, " ").trim().slice(0, 300);
    if (!headline || !item.link.trim() || items.length >= 50) return;
    let url: string;
    try {
      url = webUrl(item.link.trim(), item.base).href;
    } catch {
      return;
    }
    if (seen.has(url)) return;
    seen.add(url);
    const origins = [new URL(source).origin, new URL(url).origin];
    const images = item.images.filter((image) =>
      origins.includes(new URL(image.url).origin),
    );
    const thumbnailUrl =
      images.find((image) => image.thumbnail)?.url ??
      images[0]?.url ??
      embeddedImage(origins, item.content, url) ??
      embeddedImage(origins, item.summary, url);
    const time = Date.parse(item.date.trim() || item.updated.trim());
    items.push({
      id: `feed:${url}`,
      url,
      title: headline,
      publisher: "",
      summary: feedText(item.content, 8000) || feedText(item.summary, 8000),
      thumbnailUrl,
      publishedAt: Number.isFinite(time) ? new Date(time).toISOString() : "",
      language: item.english ? "en" : undefined,
    });
  });
  parser.write(xml).close();
  if ((!atom && !channel) || !items.length) invalid();
  title =
    title.replace(/\s+/g, " ").trim().slice(0, 100) || new URL(source).hostname;
  for (const item of items) {
    item.publisher = title;
    if (english) item.language = "en";
  }
  return { title, items };
}

export class BrowserNetworkError extends Error {}

export async function readFeed(input: string): Promise<FeedResult> {
  const url = feedUrl(input);
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    redirect: "manual",
    mode: "cors",
    referrerPolicy: "no-referrer",
    headers: {
      Accept:
        "application/rss+xml, application/atom+xml, application/xml, text/xml",
    },
    signal: AbortSignal.timeout(8000),
  }).catch((error: unknown) => {
    if (error instanceof TypeError) throw new BrowserNetworkError();
    throw error;
  });
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  if (
    response.status !== 200 ||
    !response.body ||
    response.redirected ||
    !/^(?:application\/(?:rss\+xml|atom\+xml|xml)|text\/xml)$/i.test(
      type ?? "",
    ) ||
    Number(response.headers.get("content-length")) > maxBytes
  ) {
    await response.body?.cancel();
    throw new Error("Feed unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    xml = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Too large");
      xml += decoder.decode(value, { stream: true });
    }
    return parseSubscription(xml + decoder.decode(), url);
  } finally {
    await reader.cancel();
  }
}
