import { SaxesParser } from "saxes";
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
  articlePathPattern?: RegExp;
  language?: "en";
  rssWithHtmlContentType?: boolean;
};

export function allowsArticle(source: Source, url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.origin === source.articleOrigin &&
    url.pathname.startsWith(source.articlePathPrefix) &&
    (!source.articlePathPattern || source.articlePathPattern.test(url.pathname))
  );
}

export function imageUrl(source: Source, value: string, base: string | URL) {
  try {
    const url = new URL(value, base);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      source.imageOrigins?.includes(url.origin)
    )
      return url.href;
  } catch {
    // An invalid image URL does not invalidate the article.
  }
}

function embeddedImage(source: Source, html: string | undefined, base: URL) {
  if (!html || !source.imageOrigins?.length) return;
  for (const [tag] of html.matchAll(/<img\b[^>]*>/gi)) {
    const width = tag.match(/\swidth\s*=\s*["']?(\d+)/i)?.[1];
    const height = tag.match(/\sheight\s*=\s*["']?(\d+)/i)?.[1];
    if ((width && Number(width) < 32) || (height && Number(height) < 32))
      continue;
    const src = tag.match(/\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const url =
      src &&
      imageUrl(source, (src[1] ?? src[2]).replaceAll("&amp;", "&"), base);
    if (url) return url;
  }
}

export function parseFeed(
  xml: string,
  source: Source,
  onArticle?: (
    item: Headline,
    content: string,
    author?: string,
    mainImageUrl?: string,
  ) => void,
): Headline[] {
  const parser = new SaxesParser({ xmlns: true });
  const items: Headline[] = [];
  const stack: string[] = [];
  const categories = new Set<string>();
  let thumbnailUrl: string | undefined;
  let enclosureUrl: string | undefined;
  let mainImage: { url: string; width: number } | undefined;
  let fields: Record<string, string> | undefined;

  function addText(text: string) {
    const field = stack.at(-1);
    if (fields && field && stack.at(-2) === "item")
      fields[field] = (fields[field] ?? "") + text;
  }

  parser.on("opentag", (tag) => {
    stack.push(tag.local);
    if (tag.local === "item" && stack.at(-2) === "channel") {
      fields = {};
      categories.clear();
      thumbnailUrl = undefined;
      enclosureUrl = undefined;
      mainImage = undefined;
    }
    if (!fields) return;
    const url = tag.attributes.url?.value?.trim();
    if (!url) return;
    const media = tag.uri === "http://search.yahoo.com/mrss/";
    const isImage = tag.attributes.type?.value.startsWith("image/");
    if (media && tag.local === "thumbnail")
      thumbnailUrl ??= imageUrl(source, url, source.feedUrl);
    if (
      (media &&
        tag.local === "content" &&
        (isImage ||
          tag.attributes.medium?.value === "image" ||
          /\.(?:jpe?g|png|webp|gif)(?:[?#]|$)/i.test(url))) ||
      (tag.local === "enclosure" && isImage)
    ) {
      const candidate = imageUrl(source, url, source.feedUrl);
      if (candidate) {
        enclosureUrl ??= candidate;
        const width = Number(tag.attributes.width?.value) || 0;
        if (!mainImage || width > mainImage.width)
          mainImage = { url: candidate, width };
      }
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
    const credit = [credits.source, credits.creator, credits.author]
      .filter(Boolean)
      .join(" ");
    if (
      (source.categories &&
        !source.categories.some((tag) => categories.has(tag))) ||
      !title?.trim() ||
      !Number.isFinite(time) ||
      /共同通信|Kyodo News/i.test(credit)
    )
      return;
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      return;
    }
    if (!allowsArticle(source, url)) return;
    url.hash = "";
    const content = credits.encoded?.trim() || credits.description?.trim();
    const fallbackImage =
      !thumbnailUrl && !enclosureUrl
        ? embeddedImage(source, content, url)
        : undefined;
    const item: Headline = {
      id: `${source.id}:${url.href}`,
      league: source.league,
      language: source.language,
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
      );
  });
  parser.write(xml).close();
  return items;
}
