import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  accessDeclaration,
  applyAccess,
  planAccess,
  stageAccess,
} from "./reconcile.mjs";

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

function pushPair() {
  assert(
    env.GITHUB_EVENT_NAME === "push" &&
      hex(env.ACCESS_BEFORE_SHA, 40) &&
      !/^0+$/.test(env.ACCESS_BEFORE_SHA),
  );
  git("merge-base", "--is-ancestor", env.ACCESS_BEFORE_SHA, env.GITHUB_SHA);
  const head = parseDeclaration(readFileSync(path, "utf8"));
  const prior = git("ls-tree", env.ACCESS_BEFORE_SHA, "--", path).trim();
  return {
    before: prior
      ? parseDeclaration(git("show", `${env.ACCESS_BEFORE_SHA}:${path}`))
      : head,
    head,
  };
}

async function confirmMain() {
  const response = await fetch(
    `https://api.github.com/repos/${expectedRepo}/git/ref/heads/main`,
    {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    },
  );
  assert(response.ok && (await response.json()).object?.sha === env.GITHUB_SHA);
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
  let patch;
  if (mode === "pr") {
    assert(
      env.GITHUB_EVENT_NAME === "workflow_run" && process.argv.length === 4,
    );
    patch = {
      before: parseDeclaration(readFileSync(path, "utf8")),
      head: parseDeclaration(readFileSync(process.argv[3], "utf8")),
    };
  } else {
    assert(
      ["plan", "stage", "apply"].includes(mode) && process.argv.length === 3,
    );
    patch = pushPair();
  }
  const { before, head } = patch;
  assert(before.selector === head.selector);
  const cf = {
    ...env,
    GITHUB_BEFORE: env.ACCESS_BEFORE_SHA,
    ACCESS_GOOGLE_IDP_SELECTOR: head.selector,
  };
  if (mode === "pr" || mode === "plan") {
    const result = await planAccess(cf, before.raw, head.raw);
    if (result.status.startsWith("STOP:")) return result.status;
    if (mode === "plan") {
      assert(!result.reference || hex(result.reference, 64));
      writeFileSync(
        env.GITHUB_OUTPUT,
        `reference=${result.reference || ""}\n`,
        {
          flag: "a",
        },
      );
    }
    return result.status;
  }
  assert(hex(env.REFERENCE, 64));
  const capsulePath = join(env.RUNNER_TEMP, "access-reconcile.sealed");
  if (mode === "stage") {
    await confirmMain();
    const capsule = await stageAccess(cf, before.raw, head.raw, {
      reference: env.REFERENCE,
    });
    writeFileSync(capsulePath, capsule, { flag: "wx", mode: 0o600 });
    return "MATCH: ACCESS_BACKUP_SEALED";
  }
  return applyAccess(cf, before.raw, head.raw, {
    reference: env.REFERENCE,
    capsule: readFileSync(capsulePath),
    confirmMain,
  });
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
