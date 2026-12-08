import type { Article } from "./news";

export function decodeArticle(
  value: Article & { rssContent?: string },
): Article {
  if (!value.rssContent) return value;
  const template = document.createElement("template");
  template.innerHTML = value.rssContent;
  const content = template.content;
  for (const hidden of content.querySelectorAll(
    "script, style, template, iframe, noscript, svg",
  ))
    hidden.remove();
  for (const block of content.querySelectorAll(
    "p, div, h1, h2, h3, h4, li, blockquote, br",
  )) {
    block.before("\n");
    block.after("\n");
  }
  const paragraphs = (content.textContent ?? "")
    .split(/\n\s*\n|\n/)
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return {
    paragraphs,
    fromRss: true,
    author: value.author,
    image: value.image,
  };
}
