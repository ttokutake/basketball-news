import { isDeepStrictEqual as equal } from "node:util";
import { checked } from "./preserve.mjs";

const alias = /^[a-z][a-z0-9-]{0,31}$/;
const email = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export function validMembers(names) {
  return (
    Array.isArray(names) &&
    names.length >= 1 &&
    names.length <= 8 &&
    names.every((n) => typeof n === "string" && alias.test(n)) &&
    names.includes("owner") &&
    equal(names, [...new Set(names)].sort())
  );
}

export function policyMembers(env) {
  const extra = JSON.parse(env.ACCESS_ALLOWED_EMAILS_JSON || "{}");
  checked(extra && typeof extra === "object" && !Array.isArray(extra));
  const entries = Object.entries(extra);
  checked(entries.length <= 7 && !Object.hasOwn(extra, "owner"));
  entries.push(["owner", env.ACCESS_OWNER_EMAIL]);
  checked(
    entries.every(
      ([name, address]) =>
        alias.test(name) &&
        typeof address === "string" &&
        address.length <= 254 &&
        email.test(address),
    ),
  );
  const byName = new Map(
    entries.map(([name, address]) => [name, address.toLowerCase()]),
  );
  const byEmail = new Map(
    [...byName].map(([name, address]) => [address, name]),
  );
  checked(byName.size === byEmail.size);
  return {
    read(rules) {
      if (!Array.isArray(rules)) return null;
      const names = [];
      for (const rule of rules) {
        const address = rule?.email?.email;
        if (
          !rule?.email ||
          Object.keys(rule).length !== 1 ||
          Object.keys(rule.email).length !== 1 ||
          typeof address !== "string" ||
          !email.test(address)
        )
          return null;
        const name = byEmail.get(address.toLowerCase());
        if (!name) return null;
        names.push(name);
      }
      names.sort();
      return validMembers(names) ? names : null;
    },
    write(names) {
      checked(validMembers(names) && names.every((name) => byName.has(name)));
      return names.map((name) => ({ email: { email: byName.get(name) } }));
    },
  };
}
