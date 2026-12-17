import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { declaredPrevious } from "./application-history.mjs";
import { appIntent } from "./application-intent.mjs";
import {
  workerDurationPayload,
  workerPreserveDraft,
} from "./application-payload.mjs";
import { auditDeclared } from "./audit.mjs";
import { seconds } from "./policy-intent.mjs";
import {
  backup,
  checked,
  policyDurationReadiness,
  restoreBody,
} from "./preserve.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hex = (s, n) =>
  typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);
const repo = "ttokutake/basketball-news";
const host = "basketball-news.tadatoshi-tokutake.workers.dev";
const encode = (value) =>
  Array.isArray(value)
    ? value.map(encode)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, encode(value[k])]),
        )
      : value;
function stamp(value) {
  return createHash("sha256")
    .update(JSON.stringify(encode(value)))
    .digest("hex");
}
function stableApp(app) {
  const next = { ...app };
  delete next.updated_at;
  return next;
}
export function draftReference(account, app, policy, payload, expected) {
  const scope = {
    account,
    target: stamp([account, app.id]),
  };
  checked(expected.hostname === host);
  return {
    ...scope,
    full: stamp({ app, policy, payload }),
    stable: stamp({ app: stableApp(app), policy }),
  };
}
export function declaredReference(
  { account, app, policy, original, expected, plan, duration },
  { sha, run, previous },
) {
  return {
    ...draftReference(account, app, policy, original, expected),
    ...trialScope(account, { sha, run, operation: "app-apply" }),
    duration,
    previous,
    plan: stamp(plan),
  };
}
function validPrevious(previous, desired, live) {
  return (
    previous &&
    hex(previous.transition, 40) &&
    hex(previous.previous, 40) &&
    previous.transition !== previous.previous &&
    ["preserve", "24h", "12h"].includes(previous.prior) &&
    previous.prior !== desired &&
    (previous.prior === "preserve" || seconds(previous.prior) === seconds(live))
  );
}
function reference(value) {
  checked(
    value &&
      hex(value.account, 32) &&
      hex(value.target, 64) &&
      hex(value.full, 64) &&
      hex(value.stable, 64),
  );
  return value;
}
function api(ref, token, request, note) {
  return async (path, put) => {
    const response = await request(
      `https://api.cloudflare.com/client/v4/accounts/${ref.account}/access/${path}`,
      {
        method: put === undefined ? "GET" : "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(put === undefined ? {} : { body: JSON.stringify(put) }),
      },
    );
    if (!response.ok) {
      if (put !== undefined) {
        note(`PUT_HTTP_${response.status}`);
        checked(false);
      }
      note(
        response.status === 401
          ? "READ_UNAUTHORIZED"
          : response.status === 403
            ? "READ_FORBIDDEN"
            : "READ_HTTP",
      );
    }
    checked(response.ok);
    const body = await response.json();
    checked(
      body.success === true &&
        Array.isArray(body.errors) &&
        !body.errors.length &&
        body.result,
    );
    return path.startsWith("apps?") ? body : body.result;
  };
}
export async function denied(request) {
  for (const path of ["/", "/api/news"]) {
    const r = await request(`https://${host}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    let location;
    try {
      location = new URL(r.headers.get("location"));
    } catch {
      throw new Error("APP_ACCESS_REDIRECT");
    }
    checked(
      [302, 303, 307, 308].includes(r.status) &&
        location.protocol === "https:" &&
        location.hostname.endsWith(".cloudflareaccess.com") &&
        location.pathname.startsWith("/cdn-cgi/access/login/"),
    );
  }
}
function trialScope(account, trial) {
  checked(
    hex(account, 32) &&
      trial &&
      hex(trial.sha, 40) &&
      typeof trial.run === "string" &&
      /^[1-9]\d{0,19}$/.test(trial.run),
  );
  return {
    repo,
    mode: trial.operation === "app-apply" ? "app-apply" : "app-duration-trial",
    account,
    sha: trial.sha,
    run: trial.run,
  };
}

function stagedTrial(scope, token, sealed, approved, duration) {
  const stage = restoreBody(scope, token, sealed);
  const ref = reference(stage.approved);
  checked(
    ref.account === scope.account &&
      stage.state.app &&
      stage.state.policy &&
      stage.state.payload &&
      ref.target === stamp([scope.account, stage.state.app.id]) &&
      ref.full === stamp(stage.state) &&
      ref.stable ===
        stamp({
          app: stableApp(stage.state.app),
          policy: stage.state.policy,
        }) &&
      (!approved || stamp(ref) === stamp(approved)) &&
      ["12h", "24h"].includes(stage.duration) &&
      (!duration || stage.duration === duration) &&
      Number.isSafeInteger(stage.created) &&
      stage.created <= Date.now() &&
      Date.now() - stage.created <= 30 * 60 * 1000,
  );
  return stage;
}

async function runDurationTrial(
  call,
  appPath,
  policyPath,
  state,
  plan,
  ref,
  verifyAccess,
  note,
  declared,
) {
  const before = seconds(state.app.session_duration);
  const after = seconds(plan.apply.session_duration);
  const verified = async (duration) => {
    const app = await call(appPath);
    const policy = await call(policyPath);
    return (
      seconds(app.session_duration) === duration &&
      stamp({
        app: {
          ...stableApp(app),
          session_duration: state.app.session_duration,
        },
        policy,
      }) === ref.stable
    );
  };
  const putOnce = async (body) => {
    try {
      await call(appPath, body);
    } catch {
      // Even on a rejected PUT, trust only the independent GET. Never retry a PUT.
    }
  };

  note("TRIAL_APPLY");
  await putOnce(plan.apply);
  try {
    if (!(await verified(after)))
      return "STOP: APP_TRIAL_SHORTENING_NOT_VERIFIED";
  } catch {
    return "STOP: APP_TRIAL_READBACK_UNAVAILABLE";
  }
  // Restore only when the fresh GET proves the exact scoped and shortened
  // state, not a concurrent, unrelated edit. Leave the sealed backup intact
  // if the observed state is ambiguous or a runner is interrupted.
  note("TRIAL_SHORTENED_READBACK");
  if (declared) return "MATCH: APP_DECLARED_DURATION_APPLIED";
  await putOnce(plan.restore);
  try {
    if (!(await verified(before)))
      return "STOP: APP_TRIAL_RESTORE_NOT_VERIFIED";
  } catch {
    return "STOP: APP_TRIAL_RESTORE_READBACK_UNAVAILABLE";
  }
  note("TRIAL_RESTORED_READBACK");
  try {
    await verifyAccess();
  } catch {
    return "STOP: APP_TRIAL_ACCESS_POSTCHECK_FAILED";
  }
  return "MATCH: APP_TRIAL_SHORTENED_AND_RESTORED";
}

export async function appProbe(
  approved,
  token,
  { request = fetch, confirmMain, save, sealed, trial, note = () => {} } = {},
) {
  note("REFERENCE");
  const ref = reference(approved);
  checked(typeof token === "string" && /^\S+$/.test(token));
  let phase = "INVENTORY";
  let rejection;
  const call = api(ref, token, request, (code) => {
    if (code.startsWith("PUT_HTTP_")) rejection = code;
    else note(`${phase}_${code}`);
  });
  note(phase);
  const inventory = await call("apps?page=1&per_page=50");
  const items = inventory.result;
  checked(
    Array.isArray(items) &&
      items.length <= 50 &&
      inventory.result_info?.page === 1 &&
      inventory.result_info.total_pages === 1 &&
      inventory.result_info.total_count === items.length &&
      items.every((app) => typeof app?.id === "string" && uuid.test(app.id)) &&
      new Set(items.map((app) => app.id.toLowerCase())).size === items.length,
  );
  note("TARGET");
  const candidates = items.filter(
    (app) => stamp([ref.account, app.id]) === ref.target,
  );
  checked(candidates.length === 1);
  const [listed] = candidates;
  const destination = listed.destinations?.[0];
  checked(
    listed.destinations?.length === 1 &&
      destination?.type === "worker" &&
      hex(destination.worker_id, 32) &&
      !items.some(
        (other) =>
          other.id !== listed.id &&
          other.destinations?.some?.(
            (d) => d?.worker_id === destination.worker_id,
          ),
      ),
  );
  const appPath = `apps/${listed.id}`;
  phase = "APPLICATION";
  note(phase);
  const app = await call(appPath);
  const link = app.policies?.[0];
  checked(typeof link?.id === "string" && uuid.test(link.id));
  const policyPath = `policies/${link.id}`;
  phase = "POLICY";
  note(phase);
  const policy = await call(policyPath);
  const expected = {
    hostname: host,
    path: "/",
    application_id: listed.id,
    policy_id: link.id,
    worker_id: destination.worker_id,
    google_idp_id: app.allowed_idps?.[0],
    session_duration: app.session_duration,
    precedence: link.precedence,
    app_name: app.name,
    auto_redirect: app.auto_redirect_to_identity,
  };
  note("STATE");
  const payload = workerPreserveDraft(
    listed,
    app,
    expected,
    ref.account,
    policy,
  );
  const state = { app, policy, payload };
  checked(payload && stamp(state) === ref.full);
  const scope = trial === undefined ? ref : trialScope(ref.account, trial);
  const trialPlan =
    trial === undefined
      ? undefined
      : workerDurationPayload(
          trial.duration,
          listed,
          app,
          expected,
          ref.account,
          policy,
        );
  checked(trial === undefined || trialPlan);
  const declared = trial?.operation === "app-apply";
  checked(declared === (ref.mode === "app-apply"));
  if (declared)
    checked(
      validPrevious(ref.previous, trial.duration, state.app.session_duration) &&
        ref.repo === repo &&
        ref.sha === scope.sha &&
        ref.run === scope.run &&
        ref.duration === trial.duration &&
        ref.plan === stamp(trialPlan),
    );
  note("MAIN");
  await confirmMain();
  note("ACCESS_REDIRECT");
  await denied(request);
  if (sealed === undefined) {
    note("BACKUP");
    await save(
      backup(
        scope,
        token,
        trialPlan
          ? {
              approved: ref,
              state,
              duration: trial.duration,
              created: Date.now(),
            }
          : state,
      ),
    );
    return "MATCH: APP_BACKUP_SEALED";
  }
  note("RESTORE_CHECK");
  const before = trialPlan
    ? stagedTrial(scope, token, sealed, ref, trial.duration).state
    : restoreBody(scope, token, sealed);
  checked(stamp(before) === ref.full);
  note("MAIN");
  await confirmMain();
  if (trialPlan)
    return runDurationTrial(
      call,
      appPath,
      policyPath,
      state,
      trialPlan,
      ref,
      () => denied(request),
      note,
      declared,
    );
  let accepted = false;
  try {
    const result = await call(appPath, payload);
    accepted = result.id === listed.id;
  } catch {
    // No retry: a transport failure can occur after the API committed.
  }
  const [observed, protection] = await Promise.allSettled([
    (async () => {
      const after = await call(appPath);
      const afterPolicy = await call(policyPath);
      return (
        stamp({ app: stableApp(after), policy: afterPolicy }) === ref.stable
      );
    })(),
    denied(request),
  ]);
  if (protection.status !== "fulfilled")
    return "STOP: APP_ACCESS_POSTCHECK_FAILED";
  if (observed.status !== "fulfilled" || !observed.value)
    return "STOP: APP_STATE_POSTCHECK_FAILED";
  if (accepted) return "MATCH: APP_ONE_PUT_PRESERVED";
  return rejection
    ? `STOP: APP_${rejection}_STATE_MATCHED`
    : "STOP: APP_PUT_UNCONFIRMED_STATE_MATCHED";
}

export async function recoverAppDuration(
  account,
  source,
  token,
  sealed,
  { request = fetch, confirmMain, note = () => {} } = {},
) {
  checked(typeof token === "string" && /^\S+$/.test(token));
  const scope = trialScope(account, source);
  const stage = stagedTrial(scope, token, sealed);
  const { app, policy, payload } = stage.state;
  checked(
    uuid.test(app.id) &&
      uuid.test(policy.id) &&
      payload.session_duration === app.session_duration,
  );
  const call = api(stage.approved, token, request, note);
  const appPath = `apps/${app.id}`;
  const policyPath = `policies/${policy.id}`;
  const read = async () => {
    const observedApp = await call(appPath);
    const observedPolicy = await call(policyPath);
    checked(
      stamp({
        app: {
          ...stableApp(observedApp),
          session_duration: app.session_duration,
        },
        policy: observedPolicy,
      }) === stage.approved.stable,
    );
    return seconds(observedApp.session_duration);
  };
  const before = seconds(app.session_duration);
  const shortened = seconds(stage.duration);
  const declared = scope.mode === "app-apply";
  checked(declared === (stage.approved.mode === "app-apply"));
  if (declared)
    checked(
      stage.approved.repo === repo &&
        stage.approved.sha === scope.sha &&
        stage.approved.run === scope.run &&
        stage.approved.duration === stage.duration &&
        validPrevious(
          stage.approved.previous,
          stage.duration,
          app.session_duration,
        ),
    );
  checked(before !== null && shortened !== null && shortened < before);
  await confirmMain();
  const observed = await read();
  if (observed === before)
    return declared
      ? "MATCH: APP_DECLARED_ALREADY_RESTORED"
      : "MATCH: APP_TRIAL_ALREADY_RESTORED";
  checked(observed === shortened);
  await confirmMain();
  try {
    await call(appPath, payload);
  } catch {
    // Only read back after an ambiguous response; do not send a second PUT.
  }
  if ((await read()) !== before) return "STOP: APP_TRIAL_RESTORE_NOT_VERIFIED";
  await denied(request);
  return declared
    ? "MATCH: APP_DECLARED_DURATION_RESTORED"
    : "MATCH: APP_TRIAL_RECOVERED_AND_VERIFIED";
}

export async function verifyTrialSource(
  sourceRun,
  sha,
  token,
  request = fetch,
  operation,
) {
  checked(/^[1-9]\d{0,19}$/.test(sourceRun) && hex(sha, 40) && token);
  const read = async (path) => {
    const r = await request(
      `https://api.github.com/repos/${repo}/actions/runs/${sourceRun}${path}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": "access-app-trial-recovery",
        },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      },
    );
    checked(r.ok);
    return r.json();
  };
  const run = await read("");
  checked(
    String(run.id) === sourceRun &&
      run.status === "completed" &&
      ["success", "failure", "cancelled", "timed_out"].includes(
        run.conclusion,
      ) &&
      run.run_attempt === 1 &&
      run.path === ".github/workflows/access-read.yml" &&
      run.event === "workflow_dispatch" &&
      run.head_sha === sha &&
      run.head_branch === "main" &&
      run.actor?.id === 8026028 &&
      run.triggering_actor?.id === 8026028 &&
      run.repository?.id === 1488747351 &&
      run.head_repository?.id === 1488747351,
  );
  const a = await read("/artifacts");
  checked(
    a.total_count === 1 &&
      a.artifacts?.length === 1 &&
      a.artifacts[0].name ===
        (operation === "app-apply"
          ? "access-app-declared-original"
          : "access-app-trial-original") &&
      a.artifacts[0].expired === false &&
      Number.isSafeInteger(a.artifacts[0].size_in_bytes) &&
      a.artifacts[0].size_in_bytes > 0 &&
      a.artifacts[0].size_in_bytes < 12288,
  );
}

async function cli(env, note) {
  const command = process.argv[2];
  const rehearsal = command === "--rehearse";
  const operation =
    env.APP_MODE === "app-apply" || env.APP_MODE === "app-rollback"
      ? "app-apply"
      : undefined;
  const readIntent = async () =>
    appIntent(
      await readFile(new URL("./application.json", import.meta.url), "utf8"),
    );
  note("CONTEXT");
  const sha = env.GITHUB_SHA;
  checked(
    hex(sha, 40) &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_REPOSITORY === repo &&
      env.GITHUB_REPOSITORY_ID === "1488747351" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.GITHUB_ACTOR === "ttokutake" &&
      env.GITHUB_ACTOR_ID === "8026028" &&
      env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR &&
      (rehearsal
        ? env.GITHUB_EVENT_NAME === "push"
        : env.GITHUB_EVENT_NAME === "workflow_dispatch") &&
      env.REVIEWED_SHA === sha,
  );
  const confirmMain = async () => {
    const r = await fetch(
      `https://api.github.com/repos/${repo}/branches/main`,
      {
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          "User-Agent": "access-app-probe",
        },
      },
    );
    checked(r.ok && (await r.json()).commit?.sha === sha);
  };
  if (command === "--preflight" || rehearsal) {
    note("MAIN");
    await confirmMain();
    const desired = await readIntent();
    if (rehearsal && desired !== "preserve")
      return "MATCH: APP_DECLARATION_COMPARED";
    if (operation && desired === "preserve")
      return "MATCH: APP_DECLARATION_NO_CHANGE";
    const previous = operation ? declaredPrevious(sha, desired) : undefined;
    let approved;
    let policyReadiness;
    note("READ_PRECHECK");
    const result = await auditDeclared(
      { ...env, ACCESS_MODE: "app-plan" },
      fetch,
      readFile,
      undefined,
      (value) => {
        approved = draftReference(
          value.account,
          value.app,
          value.policy,
          value.payload,
          value.expected,
        );
        if (rehearsal) {
          policyReadiness = policyDurationReadiness(
            { account: value.account, policy: value.policy.id },
            value.policy,
            env.CLOUDFLARE_ACCESS_READ_TOKEN,
          );
        }
      },
      operation
        ? (value) => {
            approved = declaredReference(value, {
              sha,
              run: env.GITHUB_RUN_ID,
              previous,
            });
          }
        : undefined,
      previous?.prior,
    );
    if (operation && result === "PLAN: APP_IN_SYNC")
      return "MATCH: APP_DECLARATION_NO_CHANGE";
    if (
      !approved ||
      (operation &&
        (result !== "PLAN: APP_SHORTEN_ONLY" ||
          approved.mode !== operation ||
          approved.duration !== desired))
    )
      return result.startsWith("STOP:") ? result : "STOP: APP_DRAFT_UNPROVEN";
    if (rehearsal) {
      await appProbe(approved, env.CLOUDFLARE_ACCESS_READ_TOKEN, {
        request: (url, options) => {
          checked((options.method ?? "GET") === "GET");
          return fetch(url, options);
        },
        confirmMain,
        save: async (capsule) => capsule.fill(0),
        note,
      });
      console.log(`POLICY DURATION PREFLIGHT: ${policyReadiness}`);
      return "MATCH: APP_READ_REHEARSAL";
    }
    await writeFile(
      env.GITHUB_OUTPUT,
      `approved=${JSON.stringify(approved)}\n`,
      { flag: "a" },
    );
    return "MATCH: APP_PREFLIGHT_READY";
  }
  if (command === "--check-trial-source" || command === "--recover-trial") {
    checked(env.SOURCE_RUN !== env.GITHUB_RUN_ID);
    await confirmMain();
    await verifyTrialSource(
      env.SOURCE_RUN,
      sha,
      env.GH_TOKEN,
      fetch,
      operation,
    );
    if (command === "--check-trial-source")
      return "MATCH: APP_TRIAL_SOURCE_REVIEWED";
    if (!env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN)
      return "STOP: APP_WRITE_TOKEN_MISSING";
    const sealed = await readFile(
      join(
        env.RUNNER_TEMP,
        "access-app-trial-source",
        "access-app-rollback.sealed",
      ),
    );
    return recoverAppDuration(
      env.ACCESS_ACCOUNT_ID,
      { sha, run: env.SOURCE_RUN, operation },
      env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN,
      sealed,
      { confirmMain, note },
    );
  }
  checked(command === "--stage" || command === "--put");
  if (!env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN)
    return "STOP: APP_WRITE_TOKEN_MISSING";
  const duration = operation ? await readIntent() : env.APP_TRIAL_DURATION;
  if (operation)
    checked(env.APP_MODE === "app-apply" && duration !== "preserve");
  const trial = duration
    ? { sha, run: env.GITHUB_RUN_ID, duration, operation }
    : undefined;
  const path = join(env.RUNNER_TEMP, "access-app-rollback.sealed");
  return appProbe(
    JSON.parse(env.APP_APPROVED),
    env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN,
    {
      confirmMain,
      note,
      trial,
      save: (capsule) => writeFile(path, capsule, { flag: "wx", mode: 0o600 }),
      sealed: command === "--put" ? await readFile(path) : undefined,
    },
  );
}

if (import.meta.main) {
  let phase = "SETUP";
  try {
    const result = await cli(process.env, (name) => {
      phase = name;
    });
    console.log(result);
    process.exitCode = result.startsWith("MATCH:") ? 0 : 1;
  } catch {
    console.log(`STOP: APP_PROBE_${phase}`);
    process.exitCode = 1;
  }
}
