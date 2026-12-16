import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { workerPreserveDraft } from "./application-payload.mjs";
import { auditDeclared } from "./audit.mjs";
import { backup, checked, restoreBody } from "./preserve.mjs";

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
    app: app.id,
    policy: policy.id,
    worker: expected.worker_id,
    google: expected.google_idp_id,
    duration: expected.session_duration,
    precedence: expected.precedence,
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
      hex(value.worker, 32) &&
      [value.app, value.policy, value.google].every(
        (id) => typeof id === "string" && uuid.test(id),
      ) &&
      hex(value.full, 64) &&
      hex(value.stable, 64) &&
      typeof value.duration === "string" &&
      Number.isSafeInteger(value.precedence) &&
      value.precedence >= 0,
  );
  return value;
}
function api(ref, token, request) {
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
    checked(response.ok);
    const body = await response.json();
    checked(
      body.success === true &&
        Array.isArray(body.errors) &&
        !body.errors.length &&
        body.result,
    );
    return body.result;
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
export async function appProbe(
  approved,
  token,
  { request = fetch, confirmMain, save, sealed } = {},
) {
  const ref = reference(approved);
  checked(typeof token === "string" && /^\S+$/.test(token));
  const call = api(ref, token, request);
  const appPath = `apps/${ref.app}`;
  const policyPath = `policies/${ref.policy}`;
  const app = await call(appPath);
  const policy = await call(policyPath);
  const expected = {
    hostname: host,
    path: "/",
    application_id: ref.app,
    policy_id: ref.policy,
    worker_id: ref.worker,
    google_idp_id: ref.google,
    session_duration: ref.duration,
    precedence: ref.precedence,
    app_name: app.name,
    auto_redirect: app.auto_redirect_to_identity,
  };
  const payload = workerPreserveDraft(app, app, expected, ref.account, policy);
  checked(payload && stamp({ app, policy, payload }) === ref.full);
  await confirmMain();
  await denied(request);
  if (sealed === undefined) {
    await save(backup(ref, token, { app, policy, payload }));
    return "MATCH: APP_BACKUP_SEALED";
  }
  const before = restoreBody(ref, token, sealed);
  checked(stamp(before) === ref.full);
  await confirmMain();
  let accepted = false;
  try {
    const result = await call(appPath, payload);
    accepted = result.id === ref.app;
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
  return accepted
    ? "MATCH: APP_ONE_PUT_PRESERVED"
    : "STOP: APP_PUT_UNCONFIRMED_STATE_MATCHED";
}

async function cli(env) {
  const command = process.argv[2];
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
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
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
  if (command === "--preflight") {
    await confirmMain();
    let approved;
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
      },
    );
    if (!approved)
      return result.startsWith("STOP:") ? result : "STOP: APP_DRAFT_UNPROVEN";
    await writeFile(
      env.GITHUB_OUTPUT,
      `approved=${JSON.stringify(approved)}\n`,
      { flag: "a" },
    );
    return "MATCH: APP_PREFLIGHT_READY";
  }
  checked(command === "--stage" || command === "--put");
  if (!env.CLOUDFLARE_ACCESS_WRITE_TOKEN)
    return "STOP: APP_WRITE_TOKEN_MISSING";
  const path = join(env.RUNNER_TEMP, "access-app-rollback.sealed");
  return appProbe(
    JSON.parse(env.APP_APPROVED),
    env.CLOUDFLARE_ACCESS_WRITE_TOKEN,
    {
      confirmMain,
      save: (capsule) => writeFile(path, capsule, { flag: "wx", mode: 0o600 }),
      sealed: command === "--put" ? await readFile(path) : undefined,
    },
  );
}

if (import.meta.main) {
  try {
    const result = await cli(process.env);
    console.log(result);
    process.exitCode = result.startsWith("MATCH:") ? 0 : 1;
  } catch {
    console.log("STOP: APP_PROBE_CHECK_FAILED");
    process.exitCode = 1;
  }
}
