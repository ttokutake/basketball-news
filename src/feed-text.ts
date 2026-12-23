// Only plain text leaves this function. Render through React text nodes,
// never interpret the extracted text as markup or follow embedded links.
export function feedText(raw: string | undefined, limit: number) {
  if (!raw) return "";
  let hidden = "";
  const parts: string[] = [];
  // Bound scanning even when a publisher supplies a very long article.
  for (const [token] of raw.slice(0, 32768).matchAll(/<[^>]*>?|[^<]+/g)) {
    if (!token.startsWith("<")) {
      if (!hidden) parts.push(token);
      continue;
    }
    const tag = token.match(/^<(\/?)([a-z0-9-]+)/i);
    if (!tag) continue;
    const name = tag[2].toLowerCase();
    if (hidden) {
      if (tag[1] && name === hidden) hidden = "";
    } else if (
      !tag[1] &&
      !token.endsWith("/>") &&
      /^(script|style|template|iframe|noscript|svg|object|video|audio|form|math)$/.test(
        name,
      )
    ) {
      hidden = name;
    } else if (/^(p|div|br|h[1-6]|li|blockquote)$/.test(name)) parts.push("\n");
  }
  const text = parts
    .join("")
    .replace(
      /&(amp|quot|apos|nbsp|lt|gt|#\d{1,7}|#x[\da-f]{1,6});/gi,
      (_, key: string) => {
        const entity = key.toLowerCase();
        if (entity.startsWith("#")) {
          const n = entity.startsWith("#x")
            ? Number.parseInt(entity.slice(2), 16)
            : Number(entity.slice(1));
          return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
        }
        return (
          {
            amp: "&",
            quot: '"',
            apos: "'",
            nbsp: " ",
            lt: "<",
            gt: ">",
          } as Record<string, string>
        )[entity];
      },
    )
    .split("\n")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return text.length > limit
    ? `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`
    : text;
}
