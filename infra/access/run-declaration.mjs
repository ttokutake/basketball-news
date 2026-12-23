import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { accessDeclaration, planAccess } from "./reconcile.mjs";

const path = "infra/access/access.json";
const expectedRepo = "ttokutake/basketball-news";
const env = process.env;
const hex = (v, n) =>
  typeof v === "string" && v.length === n && /^[a-f0-9]+$/.test(v);
const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const assert = (condition) => {
  if (!condition) throw new Error("Invalid reconciliation context");
};

export function parseDeclaration(text) {
  assert(text.length <= 1024);
  const parsed = JSON.parse(text);
  const { google_idp_selector: selector, ...desired } = parsed;
  assert(hex(selector, 64));
  const raw = `${JSON.stringify(desired, null, 2)}\n`;
  accessDeclaration(raw);
  assert(
    `${JSON.stringify(parsed, null, 2)}\n` === text.replaceAll("\r\n", "\n"),
  );
  return { raw, selector };
}

async function main() {
  const mode = process.argv[2];
  assert(
    env.GITHUB_REPOSITORY === expectedRepo &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      hex(env.GITHUB_SHA, 40) &&
      git("rev-parse", "HEAD").trim() === env.GITHUB_SHA,
  );
  assert(
    mode === "pr" &&
      env.GITHUB_EVENT_NAME === "workflow_run" &&
      process.argv.length === 4,
  );
  const before = parseDeclaration(readFileSync(path, "utf8"));
  const head = parseDeclaration(readFileSync(process.argv[3], "utf8"));
  assert(before.selector === head.selector);
  const result = await planAccess(
    { ...env, ACCESS_GOOGLE_IDP_SELECTOR: before.selector },
    before.raw,
    head.raw,
  );
  return result.status;
}

if (import.meta.main) {
  try {
    const result = await main();
    console.log(result);
    process.exitCode = result.startsWith("STOP:") ? 1 : 0;
  } catch {
    console.error("STOP: ACCESS_RECONCILE_CONTEXT");
    process.exitCode = 1;
  }
}
