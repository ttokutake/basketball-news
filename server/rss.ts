import { SaxesParser } from "saxes";
import {
  embeddedImage,
  type FeedImage,
  mediaImage,
} from "../src/feed-image.ts";
import type { Headline, League } from "../src/news";

export type Source = {
  id: string;
  league: League;
  publisher: string;
  feedUrl: string;
  articleOrigin: string;
  articlePathPrefix: string;
  imageOrigins?: readonly string[];
  categories?: readonly string[];
};

export function allowsArticle(source: Source, url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.origin === source.articleOrigin &&
    url.pathname.startsWith(source.articlePathPrefix)
  );
}

export function parseFeed(
  xml: string,
  source: Source,
  onArticle?: (
    item: Headline,
    content: string,
    author?: string,
    mainImageUrl?: string,
    description?: string,
  ) => void,
  onFiltered?: () => void,
): Headline[] {
  const parser = new SaxesParser({ xmlns: true });
  const items: Headline[] = [];
  const stack: string[] = [];
  const categories = new Set<string>();
  let thumbnailUrl: string | undefined;
  let enclosureUrl: string | undefined;
  let mainImage: FeedImage | undefined;
  const origins = source.imageOrigins ?? [];
  let fields: Record<string, string> | undefined;

  function addText(text: string) {
    const field = stack.at(-1);
    if (fields && field && stack.at(-2) === "item")
      fields[field] = (fields[field] ?? "") + text;
  }

  parser.on("opentag", (tag) => {
    stack.push(tag.local);
    if (
      items.length < 50 &&
      tag.local === "item" &&
      stack.length === 3 &&
      stack.at(-2) === "channel"
    ) {
      fields = {};
      categories.clear();
      thumbnailUrl = undefined;
      enclosureUrl = undefined;
      mainImage = undefined;
    }
    if (!fields) return;
    const candidate = mediaImage(tag, source.feedUrl);
    if (!candidate || !origins.includes(new URL(candidate.url).origin)) return;
    if (candidate.thumbnail) thumbnailUrl ??= candidate.url;
    else {
      enclosureUrl ??= candidate.url;
      if (!mainImage || candidate.width > mainImage.width)
        mainImage = candidate;
    }
  });
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    const tag = stack.pop();
    if (!fields) return;
    if (tag === "category" && stack.at(-1) === "item") {
      categories.add(fields.category?.trim() ?? "");
      delete fields.category;
    }
    if (tag !== "item") return;
    const { title, link, pubDate, ...credits } = fields;
    fields = undefined;
    const time = Date.parse(pubDate);
    if (!title?.trim() || !Number.isFinite(time)) return;
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      return;
    }
    if (url.href.length > 1024 || !allowsArticle(source, url)) return;
    if (
      source.categories &&
      !source.categories.some((tag) => categories.has(tag))
    ) {
      onFiltered?.();
      return;
    }
    url.hash = "";
    const content = credits.encoded?.trim() || credits.description?.trim();
    const fallbackImage =
      !thumbnailUrl && !enclosureUrl
        ? (embeddedImage(origins, credits.encoded, url.href) ??
          embeddedImage(origins, credits.description, url.href))
        : undefined;
    const item: Headline = {
      id: `${source.id}:${url.href}`,
      league: source.league,
      title: title.replace(/\s+/g, " ").trim(),
      publisher: credits.source?.trim() || source.publisher,
      publishedAt: new Date(time).toISOString(),
      url: url.href,
      thumbnailUrl: thumbnailUrl ?? enclosureUrl ?? fallbackImage,
    };
    items.push(item);
    if (content)
      onArticle?.(
        item,
        content,
        credits.creator?.trim() || credits.author?.trim(),
        mainImage?.url ?? item.thumbnailUrl,
        credits.description,
      );
  });
  parser.write(xml).close();
  return items;
}
