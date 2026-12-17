import {
  appendFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { appIntent } from "./application-intent.mjs";
import { audit } from "./audit.mjs";
import { declaredHours, intent, seconds } from "./policy-intent.mjs";
import {
  documentedConnectionRules,
  fingerprint,
  checked as guard,
  preserve,
  preserveIntent,
  recoverShortening,
  shorten,
  shorteningFingerprint,
  stageBackup,
  stageShortening,
} from "./preserve.mjs";
import { verified } from "./worker.mjs";

const policyPath = "infra/access/policy.json";
const restoredTrialPath = new URL(
  "./policy-restored-trial.json",
  import.meta.url,
);
const repo = "ttokutake/basketball-news";
const repoId = 1488747351;
const owner = 8026028;
function check(condition) {
  if (!condition) throw new Error();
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

function bindingMismatch(policy, bindings) {
  return bindings.some((binding) =>
    [
      "session_duration",
      "mfa_config",
      "connection_rules",
      "approval_groups",
      "purpose_justification_prompt",
    ].some((k) => k in binding && !equal(binding[k], policy[k])),
  );
}

function validRestoredTrial(record) {
  return (
    record &&
    equal(Object.keys(record).sort(), ["pin", "revision", "stable"]) &&
    ["24h", "12h"].includes(record.pin) &&
    typeof record.revision === "string" &&
    /^[a-f0-9]{40}$/.test(record.revision) &&
    typeof record.stable === "string" &&
    /^[a-f0-9]{64}$/.test(record.stable)
  );
}

function compare(policy, bindings, current, proposed, account, restoredTrial) {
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
  const hasConnectionRules = Object.hasOwn(policy, "connection_rules");
  const knownConnectionRules =
    hasConnectionRules && documentedConnectionRules(policy.connection_rules);
  if (
    (hasConnectionRules && !knownConnectionRules) ||
    ("approval_groups" in policy && !equal(policy.approval_groups, [])) ||
    ("purpose_justification_prompt" in policy &&
      policy.purpose_justification_prompt !== "")
  )
    issues.push("OTHER_CONTROLS");
  if (hasConnectionRules && !knownConnectionRules)
    issues.push("CONNECTION_RULES_SCHEMA_UNSUPPORTED");
  if (bindingMismatch(policy, bindings)) issues.push("BINDING_MISMATCH");
  if (issues.length) return `STOP: ${issues.join(" ")}`;
  // Permit only shapes that the actual writer can preserve verbatim.
  try {
    const recovering =
      restoredTrial && proposed === "preserve" && current !== "preserve";
    const { stable } = fingerprint(
      {
        account,
        policy: policy.id,
        sha: recovering ? restoredTrial.revision : undefined,
      },
      policy,
    );
    // Removing a temporary pin is not permission to change the live policy.
    // Compare the current reviewed policy to the exact, independently read-back
    // state after restoration. The proof comes only from protected main.
    if (recovering) {
      return restoredTrial.pin === current &&
        live > declaredHours(current) * 3600 &&
        stable === restoredTrial.stable
        ? "PLAN: CLEAR_RESTORED_TRIAL"
        : "STOP: RESTORED_TRIAL_MISMATCH";
    }
  } catch {
    return "STOP: POLICY_PRESERVATION_UNPROVEN";
  }
  if (current !== "preserve" && live !== declaredHours(current) * 3600)
    return "STOP: BASE_DRIFT";
  if (proposed === current) return "PLAN: NO_CHANGE";
  if (proposed === "preserve") return "STOP: REMOVE_CONTROL";
  const next = declaredHours(proposed) * 3600;
  if (next > live) return "STOP: WIDENING";
  return next === live ? "PLAN: PIN_ONLY" : "PLAN: SHORTEN_ONLY";
}

// Policy operations must see the app duration the same way as daily audit,
// but intentionally do not require the proposed policy duration to be live.
export function auditForPolicy(env, request, review, appDuration) {
  return audit(env, request, review, "preserve", { appDuration });
}

export async function plan(
  env,
  base,
  proposed,
  request = fetch,
  appDuration = "preserve",
  restoredTrial,
) {
  try {
    const current = intent(base);
    check(
      declaredHours(proposed) !== undefined &&
        (restoredTrial === undefined || validRestoredTrial(restoredTrial)) &&
        env.ACCESS_MODE === "compare" &&
        verified(env, JSON.parse(env.ACCESS_EXPECTED_JSON)),
    );
    return await auditForPolicy(
      env,
      request,
      (policy, bindings) =>
        compare(
          policy,
          bindings,
          current,
          proposed,
          env.ACCESS_ACCOUNT_ID,
          restoredTrial,
        ),
      appDuration,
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

async function checkedSnapshot(
  env,
  event,
  base,
  post,
  appDuration,
  request = fetch,
) {
  const operation = preserveIntent(env, event);
  const duration = intent(base);
  const shortening =
    operation?.mode.endsWith("shortening") ||
    operation?.mode === "shorten-production" ||
    operation?.mode === "restore-approved-shortening";
  guard(
    operation &&
      (shortening ? duration !== "preserve" : duration === "preserve") &&
      env.ACCESS_MODE === "compare",
  );
  const expected = JSON.parse(env.ACCESS_EXPECTED_JSON);
  guard(
    verified(env, expected) &&
      operation.scope.account === env.ACCESS_ACCOUNT_ID &&
      operation.scope.policy === expected.policy_id,
  );
  let proof;
  let planned;
  await auditForPolicy(
    env,
    request,
    (policy, bindings) => {
      guard(
        !bindings.some(
          (binding) =>
            Object.hasOwn(binding, "uid") && binding.uid !== policy.id,
        ) && !bindingMismatch(policy, bindings),
      );
      proof = fingerprint(operation.scope, policy);
      if (
        shortening &&
        !post &&
        operation.mode !== "restore-approved-shortening"
      )
        planned = shorteningFingerprint(operation.scope, policy, duration);
      return "MATCH: read fingerprint only";
    },
    appDuration,
  );
  guard(
    proof &&
      (!shortening ||
        post ||
        planned ||
        operation.mode === "restore-approved-shortening"),
  );
  await denyUnauthenticated(expected.hostname, request);
  return {
    full: planned?.full ?? proof.full,
    stable: planned?.after ?? proof.stable,
    postFull: proof.full,
  };
}

export async function checkRecoverySource(env, op, request = fetch) {
  guard(
    op.mode === "restore-approved-shortening" &&
      env.GH_TOKEN &&
      op.source.run !== op.scope.run &&
      /^[1-9]\d{0,19}$/.test(op.source.run),
  );
  async function get(path) {
    const r = await request(
      `https://api.github.com/repos/${repo}/actions/${path}`,
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
      },
    );
    guard(r.status === 200);
    return r.json();
  }
  const run = await get(`runs/${op.source.run}`);
  guard(
    String(run.id) === op.source.run &&
      run.status === "completed" &&
      ["success", "failure"].includes(run.conclusion) &&
      run.event === "workflow_dispatch" &&
      run.run_attempt === 1 &&
      run.path === ".github/workflows/access-plan.yml" &&
      run.head_branch === "main" &&
      run.head_sha === op.scope.sha &&
      run.actor?.id === owner &&
      run.triggering_actor?.id === owner &&
      run.repository?.id === repoId &&
      run.head_repository?.id === repoId,
  );
  const a = await get(`runs/${op.source.run}/artifacts`);
  guard(
    a.total_count === 1 &&
      a.artifacts?.length === 1 &&
      a.artifacts[0].name === "access-rollback-sealed" &&
      a.artifacts[0].expired === false &&
      Number.isSafeInteger(a.artifacts[0].size_in_bytes) &&
      a.artifacts[0].size_in_bytes > 0 &&
      a.artifacts[0].size_in_bytes < 12288,
  );
}

async function preserveCli(command, env, event, base, appDuration) {
  const duration = intent(base);
  const confirmMain = async () => {
    guard((await select(env, event, base)) === duration);
  };
  const operation = preserveIntent(env, event);
  guard(operation);
  const { mode } = operation;
  const restore = mode === "restore-approved-shortening";
  const apply =
    mode === "preserve-production" || mode === "shorten-production" || restore;
  guard(
    mode.endsWith("shortening") || mode === "shorten-production" || restore
      ? duration !== "preserve"
      : duration === "preserve",
  );
  const path = join(env.RUNNER_TEMP, "access-rollback.sealed");
  if (command === "--preserve-preflight" || command === "--preserve-post") {
    if (command === "--preserve-preflight") await confirmMain();
    const proof = await checkedSnapshot(
      env,
      event,
      base,
      command === "--preserve-post",
      appDuration,
    );
    if (command === "--preserve-post") {
      guard(apply && proof.stable === env.STABLE_EXPECTED);
      console.log("MATCH: READ BACK AND UNAUTHENTICATED DENIAL");
      if (mode === "shorten-production")
        console.log(`RECOVERY REFERENCE: ${proof.postFull}`);
    } else {
      if (apply) guard(proof.full === operation.approved);
      appendFileSync(
        env.GITHUB_OUTPUT,
        `full=${proof.full}\nstable=${proof.stable}\n`,
      );
      console.log(
        !apply ? `READ ONLY: ${proof.full}` : "MATCH: AUTHORIZED READ PLAN",
      );
    }
    return;
  }
  guard(apply && operation.approved === env.FULL_EXPECTED);
  if (command === "--check-recovery-source") {
    guard(restore);
    await confirmMain();
    await checkRecoverySource(env, operation);
    appendFileSync(env.GITHUB_OUTPUT, `source=${operation.source.run}\n`);
    return;
  }
  if (command === "--one-restore") {
    guard(restore);
    await checkRecoverySource(env, operation);
    const token = env.CLOUDFLARE_ACCESS_WRITE_TOKEN;
    const file = join(
      env.RUNNER_TEMP,
      "access-restore-source",
      "access-rollback.sealed",
    );
    guard(lstatSync(file).isFile() && lstatSync(file).size === 8220);
    let restored;
    const result = await recoverShortening(
      { ...operation.scope, run: operation.source.run },
      token,
      operation.approved,
      readFileSync(file),
      confirmMain,
      fetch,
      Date.now(),
      (stable) => {
        restored = stable;
      },
    );
    if (restored) appendFileSync(env.GITHUB_OUTPUT, `stable=${restored}\n`);
    console.log(result);
    if (!result.startsWith("MATCH:")) process.exitCode = 1;
    return;
  }
  guard(!restore);
  if (command === "--stage-backup") {
    await confirmMain();
    const token = env.CLOUDFLARE_ACCESS_WRITE_TOKEN;
    const sealed =
      mode === "shorten-production"
        ? await stageShortening(
            operation.scope,
            token,
            env.FULL_EXPECTED,
            duration,
          )
        : await stageBackup(
            operation.scope,
            env.CLOUDFLARE_ACCESS_WRITE_TOKEN,
            env.FULL_EXPECTED,
          );
    writeFileSync(path, sealed, { flag: "wx", mode: 0o600 });
    console.log("READY: ENCRYPTED RESTORE BODY");
  } else {
    guard(command === "--one-put");
    const token = env.CLOUDFLARE_ACCESS_WRITE_TOKEN;
    const sealed = readFileSync(path);
    const result =
      mode === "shorten-production"
        ? await shorten(
            operation.scope,
            token,
            env.FULL_EXPECTED,
            sealed,
            confirmMain,
            duration,
          )
        : await preserve(
            operation.scope,
            token,
            env.FULL_EXPECTED,
            sealed,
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
    const appDuration = appIntent(
      readFileSync(new URL("./application.json", import.meta.url), "utf8"),
    );
    if (process.argv[2] === "--check") {
      intent(base);
    } else if (
      [
        "--preserve-preflight",
        "--preserve-post",
        "--stage-backup",
        "--one-put",
        "--check-recovery-source",
        "--one-restore",
      ].includes(process.argv[2])
    ) {
      await preserveCli(
        process.argv[2],
        env,
        JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
        base,
        appDuration,
      );
    } else if (process.argv[2] === "--plan") {
      const restoredTrial = existsSync(restoredTrialPath)
        ? JSON.parse(readFileSync(restoredTrialPath, "utf8"))
        : undefined;
      const result = await plan(
        env,
        base,
        env.PROPOSAL,
        fetch,
        appDuration,
        restoredTrial,
      );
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
