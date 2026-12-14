import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fields = {
  account_id: /^[a-f0-9]{32}$/,
  application_id: uuid,
  policy_id: uuid,
  google_idp_id: uuid,
  app_name: /^.{1,255}$/,
  policy_name: /^.{1,255}$/,
  worker_id: /^[a-zA-Z0-9_-]{1,128}$/,
  email: /^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/,
  session_duration: /^(?:\d+(?:ms|s|m|h))+$/,
};

export function audit(input, token, run = spawnSync) {
  const { confirmed_dedicated_worker_and_policy, ...existing } = input;
  if (
    !token ||
    confirmed_dedicated_worker_and_policy !== true ||
    Object.keys(existing).length !== Object.keys(fields).length + 2 ||
    !Object.entries(fields).every(
      ([k, re]) => typeof existing[k] === "string" && re.test(existing[k]),
    ) ||
    typeof existing.auto_redirect !== "boolean" ||
    !Number.isSafeInteger(existing.precedence) ||
    existing.precedence < 0
  )
    return false;
  const cwd = mkdtempSync("/tmp/access-plan-");
  try {
    for (const [src, dest] of [
      ["access.tf.example", "main.tf"],
      [".terraform.lock.hcl", ".terraform.lock.hcl"],
    ])
      copyFileSync(new URL(src, import.meta.url), join(cwd, dest));
    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      TMPDIR: cwd,
      CHECKPOINT_DISABLE: "1",
      TF_IN_AUTOMATION: "true",
    };
    const options = {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    };
    if (
      run("terraform", ["init", "-input=false", "-lockfile=readonly"], options)
        .status !== 0
    )
      return false;
    const result = run("terraform", ["plan", "-input=false", "-json"], {
      ...options,
      env: {
        ...env,
        CLOUDFLARE_API_TOKEN: token,
        TF_VAR_existing: JSON.stringify(existing),
      },
    });
    if (result.status !== 0) return false;
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const summaries = events.filter((event) => event.type === "change_summary");
    const c = summaries[0]?.changes;
    return (
      !events.some((event) => event.type === "diagnostic") &&
      summaries.length === 1 &&
      c?.operation === "plan" &&
      c.import === 2 &&
      c.add === 0 &&
      c.change === 0 &&
      c.remove === 0 &&
      c.action_invocation === 0
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  let ok = false;
  try {
    if (process.argv.length === 2)
      ok = audit(
        JSON.parse(readFileSync(0, "utf8")),
        process.env.CLOUDFLARE_API_TOKEN,
      );
  } catch {
    ok = false;
  }
  console.log(
    ok
      ? "2 imports planned, 0 add, 0 change, 0 destroy"
      : "STOP: unverified configuration or drift",
  );
  process.exitCode = ok ? 0 : 1;
}
