import type { SaxesTagNS } from "saxes";

export type FeedImage = { url: string; thumbnail: boolean; width: number };

function imageUrl(value: string, base: string) {
  if (!value || value.length > 2048 || /[\\\p{Cc}]/u.test(value)) return;
  try {
    const url = new URL(value, base);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.href.length <= 2048
    ) {
      url.hash = "";
      return url;
    }
  } catch {
    // An invalid image must not hide its article.
  }
}

// The caller also restricts the origin to the publisher or an approved CDN.
export function mediaImage(tag: SaxesTagNS, base: string) {
  const a = tag.attributes;
  const media = tag.uri === "http://search.yahoo.com/mrss/";
  const atom = tag.uri === "http://www.w3.org/2005/Atom";
  const thumbnail = media && tag.local === "thumbnail";
  const enclosure =
    (!tag.uri && tag.local === "enclosure") ||
    (atom && tag.local === "link" && a.rel?.value === "enclosure");
  const content = media && tag.local === "content";
  if (!thumbnail && !enclosure && !content) return;
  const raw = (atom ? a.href : a.url)?.value.trim();
  if (!raw) return;
  const type = a.type?.value.trim().toLowerCase();
  if (type && !type.startsWith("image/")) return;
  if (a.medium && a.medium.value !== "image") return;
  if (
    !thumbnail &&
    !type &&
    !a.medium &&
    !/\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(raw)
  )
    return;
  const width = Number(a.width?.value) || 0;
  if ((width && width < 32) || Number(a.height?.value) < 32) return;
  const url = imageUrl(raw, base);
  if (url) return { url: url.href, thumbnail, width };
}

// Inspect only quoted image attributes, without creating a DOM from feed HTML.
export function embeddedImage(
  origins: readonly string[],
  html: string | undefined,
  base: string,
) {
  if (!html || !origins.length) return;
  for (const [tag] of html.matchAll(/<img\b[^<>]{1,4096}>/gi)) {
    const width = tag.match(/\swidth\s*=\s*["']?(\d+)/i)?.[1];
    const height = tag.match(/\sheight\s*=\s*["']?(\d+)/i)?.[1];
    if ((width && Number(width) < 32) || (height && Number(height) < 32))
      continue;
    const src = tag.match(/\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    if (!src) continue;
    const url = imageUrl(
      (src[1] ?? src[2]).replaceAll("&amp;", "&").trim(),
      base,
    );
    if (url && origins.includes(url.origin)) return url.href;
  }
}
