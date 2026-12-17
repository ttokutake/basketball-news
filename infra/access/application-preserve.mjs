import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
function trialScope(ref, trial) {
  checked(
    trial &&
      hex(trial.sha, 40) &&
      typeof trial.run === "string" &&
      /^[1-9]\d{0,19}$/.test(trial.run) &&
      ["24h", "12h"].includes(trial.duration),
  );
  return {
    ...ref,
    trial: { sha: trial.sha, run: trial.run, duration: trial.duration },
  };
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
  const scope = trial === undefined ? ref : trialScope(ref, trial);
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
  note("MAIN");
  await confirmMain();
  note("ACCESS_REDIRECT");
  await denied(request);
  if (sealed === undefined) {
    note("BACKUP");
    await save(backup(scope, token, state));
    return "MATCH: APP_BACKUP_SEALED";
  }
  note("RESTORE_CHECK");
  const before = restoreBody(scope, token, sealed);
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

async function cli(env, note) {
  const command = process.argv[2];
  const rehearsal = command === "--rehearse";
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
    );
    if (!approved)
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
  checked(command === "--stage" || command === "--put");
  if (!env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN)
    return "STOP: APP_WRITE_TOKEN_MISSING";
  const path = join(env.RUNNER_TEMP, "access-app-rollback.sealed");
  return appProbe(
    JSON.parse(env.APP_APPROVED),
    env.CLOUDFLARE_ACCESS_APP_WRITE_TOKEN,
    {
      confirmMain,
      note,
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
