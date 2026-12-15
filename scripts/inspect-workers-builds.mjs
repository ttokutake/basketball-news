import { appendFileSync } from "node:fs";
export const fields = {
  branch_includes: "patterns",
  branch_excludes: "patterns",
  path_includes: "patterns",
  path_excludes: "patterns",
  root_directory: "string",
  build_caching_enabled: "boolean",
  build_command: "string",
  deploy_command: "string",
};

export function valid(value, type) {
  return type === "patterns"
    ? Array.isArray(value) && value.every((item) => typeof item === "string")
    : typeof value === type;
}

const validId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);

// The Workers list has no page parameter. Reject evidence of truncation.
function complete(info, size) {
  if (info === undefined) return true;
  return (
    info !== null &&
    typeof info === "object" &&
    !Array.isArray(info) &&
    (info.page === undefined || info.page === 1) &&
    (info.count === undefined || info.count === size) &&
    (info.total_count === undefined || info.total_count === size) &&
    (info.total_pages === undefined || info.total_pages === 1) &&
    (info.per_page === undefined ||
      (Number.isSafeInteger(info.per_page) &&
        info.per_page > 0 &&
        info.per_page >= size)) &&
    (info.total_count === size ||
      info.total_pages === 1 ||
      info.per_page > size)
  );
}

function workerTag(rows) {
  let tag;
  const seen = new Set();
  for (const row of rows) {
    if (
      typeof row?.id !== "string" ||
      !row.id.trim() ||
      !validId(row.tag) ||
      seen.has(row.tag)
    )
      return;
    seen.add(row.tag);
    if (row.id !== "basketball-news") continue;
    if (tag) return;
    tag = row.tag;
  }
  return tag;
}

// Discover a unique production Worker identity independently of runner inputs.
export async function verifyWorker(env, request = fetch) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (!validId(account) || typeof token !== "string" || !/^\S+$/.test(token))
    return;
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    },
  );
  if (response.status !== 200) return;
  const body = await response.json();
  if (
    body?.success !== true ||
    !Array.isArray(body.errors) ||
    body.errors.length !== 0 ||
    !Array.isArray(body.result) ||
    !complete(body.result_info, body.result.length)
  )
    return;
  return workerTag(body.result);
}

export async function workerIdentity(mode, env, request = fetch) {
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_ENV) return;
  const masked = mode === "--mask-worker";
  if (
    !masked &&
    (mode !== "--verify-plan-worker" ||
      env.GITHUB_REPOSITORY !== "ttokutake/basketball-news" ||
      env.GITHUB_REF !== "refs/heads/main" ||
      env.GITHUB_REF_PROTECTED !== "true" ||
      env.GITHUB_JOB !== "plan" ||
      !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME))
  )
    return;
  const tag = await verifyWorker(env, request);
  if (!tag || (!masked && tag !== env.CLOUDFLARE_WORKER_TAG)) return;
  return { tag, masked };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const result = await workerIdentity(process.argv[2], process.env);
    if (!result) throw new Error();
    // Drift retains masking; only the verified non-secret plan tag can be
    // passed to downstream jobs, because Actions drops masked job outputs.
    if (result.masked) console.log(`::add-mask::${result.tag}`);
    appendFileSync(process.env.GITHUB_ENV, `VERIFIED_TAG=${result.tag}\n`);
  } catch {
    console.error("STOP: Worker identity check failed");
    process.exitCode = 2;
  }
}
