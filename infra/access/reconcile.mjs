import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { workerPreserveDraft } from "./application-payload.mjs";
import { denied } from "./application-preserve.mjs";
import { audit } from "./audit.mjs";
import { seconds } from "./policy-intent.mjs";
import { policyMembers, validMembers } from "./policy-members.mjs";
import { backup, checked, fingerprint, restoreBody } from "./preserve.mjs";
import { lookup } from "./worker.mjs";

const repo = "ttokutake/basketball-news";
const host = "basketball-news.tadatoshi-tokutake.workers.dev";
const keys = ["app_hours", "policy_hours", "email_aliases"];
const make = (appHours, policyHours, precedence, autoRedirect, members) => ({
  version: 1,
  worker: "basketball-news",
  path: "/",
  admission: members ? "google-email-allowlist" : "owner-google-only",
  precedence,
  auto_redirect: autoRedirect,
  app_hours: appHours,
  policy_hours: policyHours,
  ...(members ? { email_aliases: members } : {}),
});

const isHour = (n) => Number.isInteger(n) && n >= 1 && n <= 744;
function hours(value) {
  const n = seconds(value) / 3600;
  checked(isHour(n));
  return n;
}

export function accessDeclaration(raw) {
  checked(typeof raw === "string" && raw.length < 512);
  const d = JSON.parse(raw);
  const clean = make(
    d.app_hours,
    d.policy_hours,
    d.precedence,
    d.auto_redirect,
    d.email_aliases,
  );
  checked(
    (d.email_aliases === undefined || validMembers(d.email_aliases)) &&
      isHour(d.app_hours) &&
      isHour(d.policy_hours) &&
      typeof d.auto_redirect === "boolean" &&
      Number.isSafeInteger(d.precedence) &&
      d.precedence >= 0 &&
      raw.replaceAll("\r\n", "\n") === `${JSON.stringify(clean, null, 2)}\n`,
  );
  return make(
    d.app_hours,
    d.policy_hours,
    d.precedence,
    d.auto_redirect,
    clean.email_aliases ?? ["owner"],
  );
}

function unowned(d) {
  return make(null, null, d.precedence, d.auto_redirect);
}

export function threeWay(base, desired, live) {
  if (!equal(unowned(base), unowned(desired)))
    return { status: "STOP: AUTHORIZATION_DECLARATION_CHANGED" };
  if (!equal(unowned(base), unowned(live)))
    return { status: "STOP: ACCESS_CONDITION_DRIFT" };
  const value = (state, key) =>
    key === "email_aliases" ? (state[key] ?? ["owner"]) : state[key];
  const matches = (a, b, key) => equal(value(a, key), value(b, key));
  const changed = keys.filter((key) => !matches(base, desired, key));
  if (changed.length > 1) return { status: "STOP: MULTI_TARGET" };
  if (
    keys.some(
      (key) => !matches(live, base, key) && !matches(live, desired, key),
    )
  )
    return { status: "STOP: BASE_DRIFT" };
  const field = changed.find((key) => !matches(live, desired, key));
  return field
    ? {
        status:
          field === "email_aliases"
            ? "PLAN: ALLOWLIST_CHANGE"
            : "PLAN: DURATION_CHANGE",
        field,
      }
    : { status: "MATCH: DECLARED", field: null };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  return value && typeof value === "object"
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, stable(value[key])]),
      )
    : value;
}

function hash(value) {
  return createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}

// Runtime fingerprints are short-lived handoff/verification only. The desired
// values and allowed changes remain in reviewed Git, not in a hidden baseline.
// Pins which previously verified Google integration to use, not desired settings.
export function googleSelector(account, googleIdp) {
  return hash([
    "basketball-news/access/google-selector/v1",
    account,
    googleIdp,
  ]);
}

function omitDuration({ session_duration: _, ...rest }) {
  return rest;
}

async function observe(env, declaration, request, { legacy = false, members }) {
  const account = env.ACCESS_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  const meta =
    legacy && env.WORKER_PROOF
      ? {
          host,
          tag: JSON.parse(env.ACCESS_EXPECTED_JSON).worker_id,
          proof: env.WORKER_PROOF,
        }
      : await lookup(
          {
            ...env,
            CLOUDFLARE_ACCOUNT_ID: account,
            CLOUDFLARE_BUILDS_READ_TOKEN: token,
          },
          request,
        );
  checked(meta.host === host);

  const configured = legacy
    ? undefined
    : {
        hostname: host,
        path: declaration.path,
        worker_id: meta.tag,
        confirmGoogleIdp: (googleIdp) =>
          googleSelector(account, googleIdp) === env.ACCESS_GOOGLE_IDP_SELECTOR,
        precedence: declaration.precedence,
        auto_redirect: declaration.auto_redirect,
        acceptedIncludes: (include) => members.read(include) !== null,
      };
  let result;
  await audit(
    {
      ...env,
      ACCESS_MODE: "compare",
      ACCESS_REVIEWED: "true",
      WORKER_PROOF: meta.proof,
      CLOUDFLARE_ACCESS_READ_TOKEN: token,
    },
    request,
    (policy, _links, { account: verifiedAccount, expected, app, listed }) => {
      checked(
        verifiedAccount === account &&
          expected.worker_id === meta.tag &&
          expected.hostname === host,
      );
      const appBody = workerPreserveDraft(
        listed,
        app,
        expected,
        account,
        policy,
      );
      checked(appBody);
      const scope = { repo, account, app: app.id, policy: policy.id };
      const policyBody = fingerprint(
        { account, policy: policy.id, sha: env.GITHUB_SHA },
        policy,
        members ? policy.include : undefined,
      ).body;
      const actual = make(
        hours(app.session_duration),
        hours(policy.session_duration),
        expected.precedence,
        expected.auto_redirect,
        members?.read(policy.include),
      );
      const { include: _, ...fixedPolicy } = omitDuration(policyBody);
      result = {
        scope,
        actual,
        selector: googleSelector(account, expected.google_idp_id),
        appBody,
        policyBody,
        fixed: hash([scope, omitDuration(appBody), fixedPolicy]),
        // Meaningful even if a write is changed and changed back: compare both
        // timestamps as returned by Cloudflare in the preflight and immediately before PUT.
        before: hash([scope, actual, app, policy, listed]),
      };
      return "MATCH: SNAPSHOT";
    },
    "preserve",
    { discoveredWorker: configured },
  );
  checked(result);
  return result;
}

export async function migrationDeclaration(env, request = fetch) {
  // Use the existing reviewed private baseline exactly once to establish scope.
  // Never emit OAuth/owner/Cloudflare identifiers from this export.
  checked(credentials(env));
  const { actual: declaration, selector } = await observe(
    env,
    undefined,
    request,
    { legacy: true },
  );
  return { declaration, selector };
}

function credentials(env) {
  return (
    env.GITHUB_REPOSITORY === repo &&
    env.GITHUB_REPOSITORY_ID === "1488747351" &&
    env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_REF_PROTECTED === "true" &&
    env.GITHUB_RUN_ATTEMPT === "1" &&
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
    /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID) &&
    /^[a-f0-9]{32}$/.test(env.ACCESS_ACCOUNT_ID) &&
    typeof env.CLOUDFLARE_API_TOKEN === "string" &&
    /^\S{24,512}$/.test(env.CLOUDFLARE_API_TOKEN)
  );
}

function declarations(env, baseRaw, desiredRaw) {
  const base = accessDeclaration(baseRaw);
  const desired = accessDeclaration(desiredRaw);
  return { base, desired, members: policyMembers(env, base, desired) };
}

export async function planAccess(env, baseRaw, desiredRaw, request = fetch) {
  try {
    checked(credentials(env));
    const { base, desired, members } = declarations(env, baseRaw, desiredRaw);
    const live = await observe(env, base, request, { members });
    const plan = threeWay(base, desired, live.actual);
    if (!plan.field) return plan;
    return {
      ...plan,
      reference: planReference(env, base, desired, members, live),
    };
  } catch {
    return { status: "STOP: ACCESS_SCOPE_OR_SCHEMA" };
  }
}

function planReference(env, base, desired, members, live) {
  return hash([
    env.GITHUB_SHA,
    env.GITHUB_BEFORE ?? null,
    base,
    desired,
    members.write(desired.email_aliases),
    live.before,
  ]);
}

function protectedPush(env, reference) {
  checked(
    credentials(env) &&
      env.GITHUB_EVENT_NAME === "push" &&
      /^[a-f0-9]{40}$/.test(env.GITHUB_BEFORE) &&
      env.GITHUB_BEFORE !== env.GITHUB_SHA &&
      typeof reference === "string" &&
      /^[a-f0-9]{64}$/.test(reference),
  );
}

function rollbackScope(env, state) {
  return { ...state.scope, sha: env.GITHUB_SHA, run: env.GITHUB_RUN_ID };
}

function backupState(state, field, reference) {
  return {
    field,
    before: state.actual,
    original: field === "app_hours" ? state.appBody : state.policyBody,
    reference,
  };
}

export async function stageAccess(
  env,
  baseRaw,
  desiredRaw,
  { reference, request = fetch } = {},
) {
  protectedPush(env, reference);
  const { base, desired, members } = declarations(env, baseRaw, desiredRaw);
  const state = await observe(env, base, request, { members });
  const plan = threeWay(base, desired, state.actual);
  checked(
    plan.field &&
      reference === planReference(env, base, desired, members, state),
  );
  await denied(request);
  return backup(
    rollbackScope(env, state),
    env.CLOUDFLARE_API_TOKEN,
    backupState(state, plan.field, reference),
  );
}

export async function applyAccess(
  env,
  baseRaw,
  desiredRaw,
  { reference, confirmMain, capsule, request = fetch } = {},
) {
  let attempted = false;
  try {
    protectedPush(env, reference);
    checked(typeof confirmMain === "function" && Buffer.isBuffer(capsule));
    const { base, desired, members } = declarations(env, baseRaw, desiredRaw);
    const first = await observe(env, base, request, { members });
    const plan = threeWay(base, desired, first.actual);
    if (!plan.field) return plan.status;
    checked(reference === planReference(env, base, desired, members, first));
    await denied(request);
    // The runner uploads the encrypted capsule before invoking this step.
    checked(
      equal(
        restoreBody(
          rollbackScope(env, first),
          env.CLOUDFLARE_API_TOKEN,
          capsule,
        ),
        backupState(first, plan.field, reference),
      ),
    );
    const last = await observe(env, base, request, { members });
    checked(last.before === first.before);
    await confirmMain();
    const app = plan.field === "app_hours";
    const target = app ? last.scope.app : last.scope.policy;
    const body = {
      ...(app ? last.appBody : last.policyBody),
      ...(plan.field === "email_aliases"
        ? { include: members.write(desired.email_aliases) }
        : { session_duration: `${desired[plan.field]}h` }),
    };
    attempted = true;
    let acknowledged = false;
    try {
      const response = await request(
        `https://api.cloudflare.com/client/v4/accounts/${last.scope.account}/access/${app ? "apps" : "policies"}/${target}`,
        {
          method: "PUT",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(15000),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          },
          body: JSON.stringify(body),
        },
      );
      if (response.status === 200) {
        const result = await response.json();
        acknowledged =
          result.success === true &&
          equal(result.errors, []) &&
          result.result?.id === target;
      }
    } catch {
      // The request may already have been committed. Only read from here.
    }
    const observed = await observe(env, desired, request, { members });
    const confirmed =
      equal(observed.actual, desired) && observed.fixed === first.fixed;
    await denied(request);
    if (!confirmed) return "STOP: POST_WRITE_DRIFT";
    return acknowledged
      ? "MATCH: ACCESS_DECLARED_APPLIED"
      : "STOP: WRITE_UNCERTAIN_STATE_MATCHES";
  } catch {
    return attempted
      ? "STOP: ACCESS_WRITE_UNCONFIRMED"
      : "STOP: ACCESS_WRITE_PREFLIGHT";
  }
}
