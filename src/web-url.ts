// URL normalizes alternate IPv4 spellings before the DNS-name check.
export function webUrl(input: string, base?: string, maxUrlLength = 1024) {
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
