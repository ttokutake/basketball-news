import { isDeepStrictEqual as equal } from "node:util";
import { checked } from "./preserve.mjs";

const email = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export function validMembers(names) {
  return equal(names, ["owner", "partner"]);
}

export function policyMembers(env) {
  // Retain the existing read environment's pair format for the handoff.
  const entries = JSON.parse(env.ACCESS_ALLOWED_EMAILS_JSON);
  checked(
    Array.isArray(entries) &&
      entries.length === 1 &&
      Array.isArray(entries[0]) &&
      entries[0].length === 2 &&
      entries[0][0] === "partner",
  );
  const addresses = [env.ACCESS_OWNER_EMAIL, entries[0][1]];
  checked(
    addresses.every(
      (address) =>
        typeof address === "string" &&
        address.length <= 254 &&
        email.test(address),
    ) && addresses[0].toLowerCase() !== addresses[1].toLowerCase(),
  );
  const byEmail = new Map([
    [addresses[0], "owner"],
    [addresses[1], "partner"],
  ]);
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
        const name = byEmail.get(address);
        if (!name) return null;
        names.push(name);
      }
      names.sort();
      return validMembers(names) ? names : null;
    },
  };
}
