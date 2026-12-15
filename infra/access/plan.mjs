import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { audit } from "./audit.mjs";
import {
  documentedConnectionRules,
  fingerprint,
  checked as guard,
  preserve,
  preserveIntent,
  stageBackup,
} from "./preserve.mjs";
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

export async function select(env, event, base, request = fetch) {
  const sha = env.GITHUB_SHA;
  check(
    /^[a-f0-9]{40}$/.test(sha) &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.GITHUB_REPOSITORY === repo &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_ACTOR_ID === String(owner) &&
      env.GITHUB_ACTOR === "ttokutake" &&
      env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR &&
      event.repository.id === repoId &&
      event.repository.default_branch === "main" &&
      env.GH_TOKEN,
  );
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
  preserveIntent(env, event);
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
  // 'uid' is checked separately against the already-validated canonical ID.
  const names = Object.keys(policy).filter(
    (key) => key !== "uid" && !known.has(key),
  );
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
  // The audit has already matched policy.id to the reviewed expected ID,
  // including both app bindings. A response UID must not redirect the target.
  if (
    [policy, ...bindings].some(
      (entry) => Object.hasOwn(entry, "uid") && entry.uid !== policy.id,
    )
  )
    issues.push("POLICY_UID_MISMATCH");
  issues.push(...unknownFieldCodes(policy, account));
  if (
    "connection_rules" in policy ||
    ("approval_groups" in policy && !equal(policy.approval_groups, [])) ||
    ("purpose_justification_prompt" in policy &&
      policy.purpose_justification_prompt !== "")
  )
    issues.push("OTHER_CONTROLS");
  if (Object.hasOwn(policy, "connection_rules"))
    issues.push(
      documentedConnectionRules(policy.connection_rules)
        ? "CONNECTION_RULES_SCHEMA_MATCH"
        : "CONNECTION_RULES_SCHEMA_UNSUPPORTED",
    );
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

export async function plan(env, base, proposed, request = fetch) {
  try {
    const current = intent(base);
    check(
      allowed.has(proposed) &&
        env.ACCESS_MODE === "compare" &&
        verified(env, JSON.parse(env.ACCESS_EXPECTED_JSON)),
    );
    return await audit(env, request, (policy, bindings) =>
      compare(policy, bindings, current, proposed, env.ACCESS_ACCOUNT_ID),
    );
  } catch {
    return "STOP: PLAN_INPUT";
  }
}

async function denyUnauthenticated(host, request = fetch) {
  guard(
    typeof host === "string" &&
      /^basketball-news\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(
        host,
      ),
  );
  for (const path of ["/", "/api/news"]) {
    const response = await request(`https://${host}${path}`, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    guard([302, 303, 307, 308].includes(response.status));
    const location = new URL(response.headers.get("Location"));
    guard(
      location.protocol === "https:" &&
        !location.port &&
        !location.username &&
        !location.password &&
        /^[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/.test(location.hostname) &&
        location.pathname.startsWith("/cdn-cgi/access/login/"),
    );
  }
}

async function checkedSnapshot(env, event, base, request = fetch) {
  const operation = preserveIntent(env, event);
  guard(
    operation && intent(base) === "preserve" && env.ACCESS_MODE === "compare",
  );
  const expected = JSON.parse(env.ACCESS_EXPECTED_JSON);
  guard(
    verified(env, expected) &&
      operation.scope.account === env.ACCESS_ACCOUNT_ID &&
      operation.scope.policy === expected.policy_id,
  );
  let proof;
  await audit(env, request, (policy, bindings) => {
    guard(
      !bindings.some(
        (binding) => Object.hasOwn(binding, "uid") && binding.uid !== policy.id,
      ),
    );
    proof = fingerprint(operation.scope, policy);
    return "MATCH: read fingerprint only";
  });
  guard(proof);
  await denyUnauthenticated(expected.hostname, request);
  return { operation, proof };
}

async function preserveCli(command, env, event, base) {
  const confirmMain = async () => {
    guard((await select(env, event, base)) === "preserve");
  };
  const operation = preserveIntent(env, event);
  guard(operation);
  const path = join(env.RUNNER_TEMP, "access-rollback.sealed");
  if (command === "--preserve-preflight" || command === "--preserve-post") {
    if (command === "--preserve-preflight") await confirmMain();
    const { proof } = await checkedSnapshot(env, event, base);
    if (command === "--preserve-post") {
      guard(
        operation.mode === "preserve-production" &&
          proof.stable === env.STABLE_EXPECTED,
      );
      console.log("MATCH: READ BACK AND UNAUTHENTICATED DENIAL");
    } else {
      if (operation.mode === "preserve-production")
        guard(proof.full === operation.approved);
      appendFileSync(
        env.GITHUB_OUTPUT,
        `full=${proof.full}\nstable=${proof.stable}\n`,
      );
      console.log(
        operation.mode === "inspect-production"
          ? `READ ONLY: ${proof.full}`
          : "MATCH: AUTHORIZED READ PLAN",
      );
    }
    return;
  }
  guard(
    operation.mode === "preserve-production" &&
      operation.approved === env.FULL_EXPECTED,
  );
  if (command === "--stage-backup") {
    await confirmMain();
    const sealed = await stageBackup(
      operation.scope,
      env.CLOUDFLARE_ACCESS_WRITE_TOKEN,
      env.FULL_EXPECTED,
    );
    writeFileSync(path, sealed, { flag: "wx", mode: 0o600 });
    console.log("READY: ENCRYPTED RESTORE BODY");
  } else {
    guard(command === "--one-put");
    const result = await preserve(
      operation.scope,
      env.CLOUDFLARE_ACCESS_WRITE_TOKEN,
      env.FULL_EXPECTED,
      readFileSync(path),
      confirmMain,
    );
    console.log(result);
    if (!result.startsWith("MATCH:")) process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    const env = process.env;
    const base = readFileSync(policyPath, "utf8");
    if (process.argv[2] === "--check") {
      intent(base);
    } else if (
      [
        "--preserve-preflight",
        "--preserve-post",
        "--stage-backup",
        "--one-put",
      ].includes(process.argv[2])
    ) {
      await preserveCli(
        process.argv[2],
        env,
        JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
        base,
      );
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
