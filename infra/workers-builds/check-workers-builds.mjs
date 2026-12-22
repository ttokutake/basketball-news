import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fields, valid } from "./inspect-workers-builds.mjs";
import declaration from "./workers-builds.json" with { type: "json" };

function complete(page, count) {
  if (page === undefined) return true;
  if (!page || typeof page !== "object" || Array.isArray(page)) return false;
  return (
    (page.page === undefined || page.page === 1) &&
    (page.total_pages === undefined || page.total_pages === 1) &&
    (page.count === undefined || page.count === count) &&
    (page.total_count === undefined || page.total_count === count) &&
    (page.total_pages === 1 ||
      page.total_count === count ||
      (Number.isInteger(page.per_page) && page.per_page > count))
  );
}

export function pushBaseline(env, cwd) {
  const before = env.BUILDS_BEFORE_SHA;
  const after = env.GITHUB_SHA;
  if (
    ![before, after].every(
      (sha) =>
        typeof sha === "string" &&
        /^[0-9a-f]{40}$/.test(sha) &&
        !/^0+$/.test(sha),
    ) ||
    before === after
  )
    throw new Error();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (git("rev-parse", "HEAD").trim() !== after) throw new Error();
  git("merge-base", "--is-ancestor", before, after);
  const path = "infra/workers-builds/workers-builds.json";
  return JSON.parse(git("show", `${before}:${path}`));
}

const withPreviews = { ...fields, previews_enabled: "boolean" };

export function validDeclaration(config, schema = fields) {
  return (
    config?.repository === "ttokutake/basketball-news" &&
    Object.keys(config).length === 2 &&
    (config.expected === null ||
      (!!config.expected &&
        Object.keys(config.expected).length === Object.keys(schema).length &&
        Object.entries(schema).every(([key, type]) =>
          valid(config.expected[key], type),
        )))
  );
}

const unknown = (reason) => ({
  code: 2,
  message: `indeterminate: ${reason}`,
});
const httpError = (status) =>
  unknown(
    Number.isInteger(status) && status >= 100 && status <= 599
      ? `HTTP ${status}`
      : "invalid response",
  );

async function readPreviews(request, workerUrl, options, tag, repository) {
  const response = await request(workerUrl, options);
  if (response.status !== 200) return httpError(response.status);
  const { success, result, errors } = await response.json();
  if (
    success !== true ||
    (errors !== undefined && (!Array.isArray(errors) || errors.length))
  )
    return unknown("invalid Worker settings response");
  const repo = result?.git_repository;
  if (typeof result?.previews_enabled !== "boolean")
    return unknown("missing or invalid previews_enabled");
  if (
    (result.script_tag !== undefined && result.script_tag !== tag) ||
    repo?.provider_type !== "github" ||
    `${repo.provider_account_name}/${repo.repo_name}` !== repository
  )
    return unknown("Worker build repository or tag mismatch");
  return result.previews_enabled;
}

export async function check(
  env,
  request = fetch,
  apply = false,
  loadBaseline = pushBaseline,
  config = declaration,
  proposal,
) {
  if (!validDeclaration(config) || !config.expected)
    return unknown("missing or invalid declaration");
  const enrolling =
    !apply &&
    validDeclaration(proposal, withPreviews) &&
    isDeepStrictEqual(proposal.expected, {
      ...config.expected,
      previews_enabled: false,
    });
  if (
    !enrolling &&
    proposal !== undefined &&
    (apply || !validDeclaration(proposal) || !proposal.expected)
  )
    return unknown("invalid proposal");
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_WORKER_TAG: tag,
    CLOUDFLARE_API_TOKEN: token,
  } = env;
  if (
    ![account, tag].every(
      (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id),
    ) ||
    !token
  )
    return unknown("invalid input");
  if (
    apply &&
    (env.BUILDS_EVENT_NAME !== "push" ||
      env.BUILDS_REF_PROTECTED !== "true" ||
      env.BUILDS_JOB !== "apply" ||
      env.BUILDS_WORKFLOW_REF !==
        "ttokutake/basketball-news/.github/workflows/builds-apply.yml@refs/heads/main" ||
      env.BUILDS_REF !== "refs/heads/main")
  )
    return unknown("untrusted apply context");
  try {
    const baseline = apply ? loadBaseline(env) : null;
    if (apply && (!validDeclaration(baseline) || !baseline.expected))
      return unknown("invalid baseline");
    const workerUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/builds/workers/${tag}`;
    const getOptions = () => ({
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    const response = await request(`${workerUrl}/triggers`, getOptions());
    if (response.status !== 200) return httpError(response.status);
    const { success, result, result_info } = await response.json();
    if (
      success !== true ||
      !Array.isArray(result) ||
      !complete(result_info, result.length)
    )
      return unknown("invalid response or configuration");
    const matches = result.filter((row) => {
      const repo = row.repo_connection;
      return (
        row.deleted_on == null &&
        row.external_script_id === tag &&
        row.trigger_name === tag &&
        repo?.provider_type === "github" &&
        `${repo.provider_account_name}/${repo.repo_name}` === config.repository
      );
    });
    if (matches.length !== 1) return unknown("target mismatch");
    const drift = [];
    for (const [field, type] of Object.entries(fields)) {
      const expected = config.expected[field];
      const actual = matches[0][field];
      if (!valid(expected, type) || !valid(actual, type))
        return unknown("invalid response or configuration");
      if (
        !isDeepStrictEqual(expected, actual) &&
        (proposal === undefined ||
          !isDeepStrictEqual(proposal.expected[field], actual))
      ) {
        if (apply && !isDeepStrictEqual(baseline.expected[field], actual))
          return unknown("unexpected drift");
        drift.push(field);
      }
    }
    if (enrolling) {
      const enabled = await readPreviews(
        request,
        workerUrl,
        getOptions(),
        tag,
        config.repository,
      );
      if (typeof enabled !== "boolean") return enabled;
      if (enabled || drift.length)
        return unknown("initial registration must match live settings");
      return {
        code: 0,
        message: "live/main: match; live/PR: match; previews_enabled=false",
      };
    }
    if (apply && drift.length) {
      const id = matches[0].trigger_uuid;
      if (
        typeof id !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
      )
        return unknown("invalid response or configuration");
      const patch = Object.fromEntries(
        drift.map((field) => [field, config.expected[field]]),
      );
      const updated = await request(
        `https://api.cloudflare.com/client/v4/accounts/${account}/builds/triggers/${id}`,
        {
          method: "PATCH",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(patch),
        },
      );
      if (updated.status !== 200) return httpError(updated.status);
      if ((await updated.json()).success !== true)
        return unknown("invalid response or configuration");
      const verified = await check(env, request, false, loadBaseline, config);
      if (verified.code === 0)
        verified.message = `applied: ${drift.join(", ")}; ${verified.message}`;
      return verified;
    }
    return drift.length
      ? { code: 1, message: `drift: ${drift.join(", ")}` }
      : {
          code: 0,
          message:
            proposal === undefined
              ? "match: 8 fields"
              : "no undeclared drift: 8 fields",
        };
  } catch (error) {
    if (error?.name === "TimeoutError") return unknown("timeout");
    if (error instanceof SyntaxError) return unknown("invalid JSON");
    return unknown("request or response error");
  }
}

async function cli(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--apply"))
    return check(process.env, fetch, args[0] === "--apply");
  if (args.length === 1 && args[0] === "--plan") {
    try {
      const baseline = pushBaseline(process.env);
      if (!validDeclaration(baseline)) throw new Error();
      const result = await check(process.env);
      if (result.code === 1 && !baseline.expected) throw new Error();
      return result;
    } catch {
      return { code: 2, message: "indeterminate: invalid baseline" };
    }
  }
  if (args.length === 2 && args[0] === "--proposal") {
    try {
      const proposal = JSON.parse(readFileSync(args[1], "utf8"));
      return check(process.env, fetch, false, undefined, declaration, proposal);
    } catch {
      return { code: 2, message: "indeterminate: proposal unreadable" };
    }
  }
  return { code: 2, message: "invalid arguments" };
}

if (import.meta.main) {
  const { code, message } = await cli(process.argv.slice(2));
  console.log(message);
  process.exitCode = code;
}
