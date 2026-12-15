import { appendFileSync } from "node:fs";
import declaration from "../workers-builds.json" with { type: "json" };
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

const stop = (reason) => ({ code: 2, message: `STOP: ${reason}` });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const validId = (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);

// Both list endpoints have no page parameter. Reject evidence of truncation.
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

async function get(path, account, token, request, stage) {
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/${path}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    },
  );
  if (response.status !== 200) {
    const reason =
      response.status === 401
        ? "HTTP 401"
        : response.status === 403
          ? "HTTP 403"
          : "HTTP other";
    return stop(`${stage} ${reason}`);
  }
  const body = await response.json();
  if (
    body?.success !== true ||
    !Array.isArray(body.errors) ||
    body.errors.length !== 0 ||
    !Array.isArray(body.result) ||
    !complete(body.result_info, body.result.length)
  )
    return stop(`${stage} incomplete`);
  return body.result;
}

// Mask the independently verified identity before Actions renders step env.
// The workflow must also require an explicit matching Environment variable.
export async function verifyWorker(env, request = fetch) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (!validId(account) || typeof token !== "string" || !/^\S+$/.test(token))
    return;
  const rows = await get("workers/scripts", account, token, request, "workers");
  if (Array.isArray(rows)) return workerTag(rows);
}

export async function inspect(
  env,
  request = fetch,
  config = declaration,
  onVerified,
) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_WORKER_TAG: supplied = "",
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (
    config?.repository !== "ttokutake/basketball-news" ||
    config.expected !== null ||
    Object.keys(config).length !== 2 ||
    !validId(account) ||
    (supplied !== "" && !validId(supplied)) ||
    typeof token !== "string" ||
    !/^\S+$/.test(token)
  )
    return stop("input");
  let stage = supplied ? "builds" : "workers";
  try {
    let tag = supplied;
    if (!tag) {
      const workers = await get(
        "workers/scripts",
        account,
        token,
        request,
        stage,
      );
      if (!Array.isArray(workers)) return workers;
      tag = workerTag(workers);
      if (!tag) return stop("workers target");
    }
    stage = "builds";
    const triggers = await get(
      `builds/workers/${tag}/triggers`,
      account,
      token,
      request,
      stage,
    );
    if (!Array.isArray(triggers)) return triggers;
    if (triggers.length !== 1 || !triggers[0]) return stop("builds target");
    const [row] = triggers;
    const repo = row.repo_connection;
    if (
      row.deleted_on != null ||
      row.external_script_id !== tag ||
      (row.trigger_name !== undefined &&
        (typeof row.trigger_name !== "string" || !row.trigger_name.trim())) ||
      (row.trigger_uuid !== undefined &&
        (typeof row.trigger_uuid !== "string" ||
          !uuid.test(row.trigger_uuid))) ||
      repo?.provider_type !== "github" ||
      repo.deleted_on != null ||
      repo.provider_account_name !== "ttokutake" ||
      repo.repo_name !== "basketball-news"
    )
      return stop("builds target");
    if (!Object.entries(fields).every(([key, type]) => valid(row[key], type)))
      return stop("builds incomplete");
    if (onVerified) {
      const expected = Object.fromEntries(
        Object.keys(fields).map((key) => [key, row[key]]),
      );
      onVerified({ tag, expected });
    }
    return {
      code: 0,
      message: "GET verified: one target, 8 field types; values not compared",
    };
  } catch (error) {
    const reason =
      error?.name === "TimeoutError"
        ? "timeout"
        : error instanceof SyntaxError
          ? "incomplete"
          : "network";
    return stop(`${stage} ${reason}`);
  }
}
if (import.meta.main && process.argv[2] === "--mask-worker") {
  try {
    if (process.env.GITHUB_ACTIONS !== "true" || !process.env.GITHUB_ENV)
      throw new Error();
    const tag = await verifyWorker(process.env);
    if (!tag) throw new Error();
    console.log(`::add-mask::${tag}`);
    appendFileSync(process.env.GITHUB_ENV, `VERIFIED_TAG=${tag}\n`);
  } catch {
    console.error("STOP: Worker identity check failed");
    process.exitCode = 2;
  }
} else if (import.meta.main) {
  const result =
    process.argv.length === 2 ? await inspect(process.env) : stop("input");
  console.log(result.message);
  process.exitCode = result.code;
}
