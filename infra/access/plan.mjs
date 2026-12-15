import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { audit } from "./audit.mjs";
import { recipientKey, schemaReceipt, sealReceipt } from "./schema-receipt.mjs";
import { verified } from "./worker.mjs";

const policyPath = "infra/access/policy.json";
const repo = "ttokutake/basketball-news";
const repoId = 1488747351;
const owner = 8026028;
const allowed = new Map([
  ["preserve", null],
  ["24h", 24],
  ["12h", 12],
]);

function check(condition) {
  if (!condition) throw new Error();
}

// The public declaration cannot select a different account, app, worker, IdP
// or policy. Reject duplicate keys, invisible overrides and unrecognised fields.
export function intent(raw) {
  check(typeof raw === "string" && raw.length < 512);
  const duration = JSON.parse(raw).session_duration;
  check(allowed.has(duration));
  const model = {
    policy: "reviewed-single-worker",
    decision: "allow",
    include: "owner-only",
    require: "reviewed-google-idp",
    exclude: [],
    session_duration: duration,
  };
  check(raw.replaceAll("\r\n", "\n") === `${JSON.stringify(model, null, 2)}\n`);
  return duration;
}

function checkedOwnerMain(env, event) {
  check(
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.GITHUB_REPOSITORY === repo &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_ACTOR_ID === String(owner) &&
      env.GITHUB_ACTOR === "ttokutake" &&
      env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR &&
      event.repository.id === repoId &&
      event.repository.default_branch === "main",
  );
}

export function diagnosticRecipient(env, event) {
  checkedOwnerMain(env, event);
  const key = event.inputs?.recipient ?? "";
  const revision = event.inputs?.revision ?? "";
  if (!key && !revision) return null;
  check(
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      revision === env.GITHUB_SHA,
  );
  recipientKey(key);
  return key;
}

export async function select(env, event, base, request = fetch) {
  const sha = env.GITHUB_SHA;
  diagnosticRecipient(env, event);
  check(env.GH_TOKEN);
  async function get(path) {
    const response = await request(
      `https://api.github.com/repos/${repo}/${path}`,
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
      },
    );
    check(response.status === 200);
    return response.json();
  }
  const current = intent(base);
  check((await get("commits/main")).sha === sha);
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch") return current;
  const run = event.workflow_run;
  check(
    env.GITHUB_EVENT_NAME === "workflow_run" &&
      run.event === "pull_request" &&
      run.path === ".github/workflows/ci.yml" &&
      run.run_attempt === 1 &&
      run.conclusion === "success" &&
      run.actor.id === owner &&
      run.head_repository.id === repoId &&
      /^[a-f0-9]{40}$/.test(run.head_sha) &&
      run.pull_requests.length === 1,
  );
  const n = run.pull_requests[0].number;
  check(Number.isSafeInteger(n) && n > 0);
  const pr = await get(`pulls/${n}`);
  check(
    pr.state === "open" &&
      pr.number === n &&
      pr.user.id === owner &&
      pr.head.repo.id === repoId &&
      pr.head.sha === run.head_sha &&
      pr.base.repo.id === repoId &&
      pr.base.ref === "main" &&
      pr.base.sha === sha,
  );
  const file = await get(`contents/${policyPath}?ref=${run.head_sha}`);
  check(
    file.type === "file" &&
      file.path === policyPath &&
      file.encoding === "base64" &&
      typeof file.content === "string" &&
      file.content.length < 850,
  );
  const bytes = Buffer.from(file.content, "base64");
  check(
    file.size === bytes.length &&
      bytes.toString("base64") === file.content.replaceAll("\n", ""),
  );
  const proposed = intent(bytes.toString("utf8"));
  return proposed === current ? "skip" : proposed;
}

// Only support an explicit policy lifetime, not application inheritance. Reject
// unfamiliar units/formats rather than guessing how to shorten a session.
function seconds(value) {
  if (typeof value !== "string") return null;
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,5})m)?(?:(\d{1,7})s)?$/.exec(value);
  if (!match) return null;
  const n =
    Number(match[1] || 0) * 3600 +
    Number(match[2] || 0) * 60 +
    Number(match[3] || 0);
  return n > 0 && n <= 744 * 3600 ? n : null;
}

const known = new Set([
  "id",
  "name",
  "app_count",
  "reusable",
  "created_at",
  "updated_at",
  "include",
  "exclude",
  "require",
  "decision",
  "session_duration",
  "approval_required",
  "isolation_required",
  "purpose_justification_required",
  "approval_groups",
  "purpose_justification_prompt",
  "mfa_config",
  "connection_rules",
]);

// Use the two missing fields documented by the GET schema as fixed diagnostic
// categories. Both still block a plan. Do not log API keys or payload values.
function classifyAccount(value, account) {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value))
    return "UNRECOGNIZED_SHAPE";
  return value === account ? "MATCH" : "DIFFERENT";
}

function unknownFieldCodes(policy, account) {
  const names = Object.keys(policy).filter((key) => !known.has(key));
  if (!names.length) return [];
  const codes = ["UNKNOWN_FIELDS"];
  let other = names.length;
  if (names.includes("account_id")) {
    other--;
    codes.push(`OWNER_ACCOUNT_${classifyAccount(policy.account_id, account)}`);
  }
  if (names.includes("policy_resolution_account_id")) {
    other--;
    const value = policy.policy_resolution_account_id;
    const result =
      value === null || value === ""
        ? "EMPTY"
        : classifyAccount(value, account);
    codes.push(`POLICY_RESOLUTION_ACCOUNT_${result}`);
  }
  if (other) codes.push(`OTHER_TOP_LEVEL_FIELDS_${other}`);
  return codes;
}

function compare(policy, bindings, current, proposed, account) {
  const live = seconds(policy.session_duration);
  const issues = [];
  if (!live) issues.push("SESSION_UNPROVEN");
  if ("mfa_config" in policy) issues.push("MFA_PRESENT");
  issues.push(...unknownFieldCodes(policy, account));
  if (
    "connection_rules" in policy ||
    ("approval_groups" in policy && !equal(policy.approval_groups, [])) ||
    ("purpose_justification_prompt" in policy &&
      policy.purpose_justification_prompt !== "")
  )
    issues.push("OTHER_CONTROLS");
  if (
    bindings.some((binding) =>
      [
        "session_duration",
        "mfa_config",
        "connection_rules",
        "approval_groups",
        "purpose_justification_prompt",
      ].some((k) => k in binding && !equal(binding[k], policy[k])),
    )
  )
    issues.push("BINDING_MISMATCH");
  if (issues.length) return `STOP: ${issues.join(" ")}`;
  if (current !== "preserve" && live !== allowed.get(current) * 3600)
    return "STOP: BASE_DRIFT";
  if (proposed === current) return "PLAN: NO_CHANGE";
  if (proposed === "preserve") return "STOP: REMOVE_CONTROL";
  const next = allowed.get(proposed) * 3600;
  if (next > live) return "STOP: WIDENING";
  return next === live ? "PLAN: PIN_ONLY" : "PLAN: SHORTEN_ONLY";
}

export async function plan(env, base, proposed, request = fetch, capture) {
  try {
    const current = intent(base);
    check(
      allowed.has(proposed) &&
        env.ACCESS_MODE === "compare" &&
        verified(env, JSON.parse(env.ACCESS_EXPECTED_JSON)),
    );
    return await audit(env, request, (policy, bindings) => {
      const result = compare(
        policy,
        bindings,
        current,
        proposed,
        env.ACCESS_ACCOUNT_ID,
      );
      if (capture && /^STOP:.*(?:UNKNOWN_FIELDS|OTHER_CONTROLS)/.test(result))
        capture(
          schemaReceipt(policy, known, [
            env.ACCESS_ACCOUNT_ID,
            env.ACCESS_OWNER_EMAIL,
            env.CLOUDFLARE_ACCESS_READ_TOKEN,
          ]),
        );
      return result;
    });
  } catch {
    return "STOP: PLAN_INPUT";
  }
}

export async function diagnose(env, event, base, request = fetch) {
  const key = diagnosticRecipient(env, event);
  check(key);
  let report;
  const current = intent(base);
  await plan(env, base, current, request, (value) => {
    report = value;
  });
  check(report);
  return sealReceipt(key, env.GITHUB_SHA, env.GITHUB_RUN_ID, report);
}

if (import.meta.main) {
  try {
    const env = process.env;
    const base = readFileSync(policyPath, "utf8");
    if (process.argv[2] === "--check") {
      intent(base);
    } else if (process.argv[2] === "--seal-schema") {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
      const sealed = await diagnose(env, event, base);
      writeFileSync(join(env.RUNNER_TEMP, "access-schema.sealed"), sealed, {
        flag: "wx",
        mode: 0o600,
      });
      console.log("SEALED: schema diagnostic only; no write");
    } else if (process.argv[2] === "--plan") {
      const result = await plan(env, base, env.PROPOSAL);
      console.log(result);
      if (!result.startsWith("PLAN:")) process.exitCode = 1;
    } else {
      check(["--select", "--recheck"].includes(process.argv[2]));
      const proposal = await select(
        env,
        JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
        base,
      );
      if (process.argv[2] === "--select")
        appendFileSync(env.GITHUB_OUTPUT, `proposal=${proposal}\n`);
      else check(proposal === env.PROPOSAL);
    }
  } catch {
    console.error("STOP: PLAN_PREREQUISITE");
    process.exitCode = 1;
  }
}
