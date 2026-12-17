import { readFile } from "node:fs/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { appDurationPlan, appIntent } from "./application-intent.mjs";
import {
  applicationPayload,
  applicationSnapshot,
  workerDurationPayload,
  workerPreserveDraft,
} from "./application-payload.mjs";
import template from "./expected.example.json" with { type: "json" };
import { intent, seconds } from "./policy-intent.mjs";
import { verified } from "./worker.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hostname =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const one = (values) =>
  Array.isArray(values) && values.length === 1 ? values[0] : undefined;
const text = (value, re) => typeof value === "string" && re.test(value);

function validScope(e) {
  return (
    text(e.app_name, /^\S.{0,254}$/) &&
    text(e.hostname, hostname) &&
    text(e.path, /^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/)
  );
}

function valid(e) {
  return (
    e &&
    equal(Object.keys(e).sort(), Object.keys(template).sort()) &&
    [e.application_id, e.policy_id, e.google_idp_id].every((v) =>
      text(v, uuid),
    ) &&
    text(e.policy_name, /^\S.{0,254}$/) &&
    validScope(e) &&
    (e.worker_id === null ||
      (text(e.worker_id, /^[a-zA-Z0-9_-]{1,128}$/) && e.path === "/")) &&
    typeof e.auto_redirect === "boolean" &&
    Number.isSafeInteger(e.precedence) &&
    e.precedence >= 0 &&
    text(e.session_duration, /^(?:\d+(?:ms|s|m|h))+$/)
  );
}

function target(app, e, env) {
  const d = one(app.destinations);
  const uri = e.hostname + (e.path === "/" ? "" : e.path);
  if (app.domain !== undefined && app.domain !== uri) return false;
  if (
    app.self_hosted_domains !== undefined &&
    !equal(app.self_hosted_domains, [uri])
  )
    return false;
  if (e.worker_id === null) return equal(d, { type: "public", uri });
  // A worker binding alone doesn't establish the public hostname.
  return (
    (app.domain === uri ||
      equal(app.self_hosted_domains, [uri]) ||
      (app.domain === undefined &&
        app.self_hosted_domains === undefined &&
        verified(env, e))) &&
    (equal(d, { type: "worker", worker_id: e.worker_id }) ||
      equal(d, { type: "worker", worker_id: e.worker_id, uri }))
  );
}

function unrelated(app, e) {
  // Unknown routes, wildcard matches and other Worker bindings need manual review.
  if (
    app.type !== "self_hosted" ||
    !Array.isArray(app.destinations) ||
    !app.destinations.length ||
    !Array.isArray(app.policies) ||
    !app.policies.every(
      (p) =>
        text(p?.id, uuid) && p.id.toLowerCase() !== e.policy_id.toLowerCase(),
    )
  )
    return false;
  const separate = (uri) =>
    typeof uri === "string" &&
    hostname.test(uri.split("/")[0]) &&
    uri.split("/")[0] !== e.hostname;
  return (
    app.destinations.every((d) => d?.type === "public" && separate(d.uri)) &&
    (app.domain === undefined || separate(app.domain)) &&
    (app.self_hosted_domains === undefined ||
      app.self_hosted_domains.every(separate))
  );
}

function invalidPolicyShape(e) {
  if (!text(e.google_idp_id, uuid)) return "POLICY_IDP";
  if (
    typeof e.auto_redirect !== "boolean" ||
    !text(e.session_duration, /^(?:\d+(?:ms|s|m|h))+$/)
  )
    return "POLICY_SESSION";
  if (!Number.isSafeInteger(e.precedence) || e.precedence < 0)
    return "POLICY_BINDING";
  return "POLICY_SHAPE";
}

function filterShape(policy, key) {
  if (!Object.hasOwn(policy, key)) return "MISSING";
  const value = policy[key];
  if (value === null) return "NULL";
  if (!Array.isArray(value)) return "TYPE";
  return value.length === 0 && equal(value, []) ? "EMPTY" : "NONEMPTY";
}

function mismatch(
  app,
  policy,
  e,
  email,
  env,
  desiredAppDuration,
  acceptedIncludes,
) {
  const binding = one(app.policies);
  if (
    app.id !== e.application_id ||
    app.name !== e.app_name ||
    app.type !== "self_hosted" ||
    !target(app, e, env)
  )
    return "POLICY_APP";
  if (!equal(app.allowed_idps, [e.google_idp_id])) return "POLICY_IDP";
  if (
    app.auto_redirect_to_identity !== e.auto_redirect ||
    (desiredAppDuration === "preserve"
      ? app.session_duration !== e.session_duration
      : seconds(app.session_duration) !== seconds(desiredAppDuration))
  )
    return "POLICY_SESSION";
  if (
    (app.options_preflight_bypass !== undefined &&
      app.options_preflight_bypass !== false) ||
    ![binding, policy].every((p) =>
      [
        "approval_required",
        "isolation_required",
        "purpose_justification_required",
      ].every((key) => p?.[key] === undefined || p[key] === false),
    )
  )
    return "POLICY_OPTIONS";
  if (
    binding?.id !== e.policy_id ||
    binding.precedence !== e.precedence ||
    policy.id !== e.policy_id ||
    policy.name !== e.policy_name
  )
    return "POLICY_BINDING";
  if (policy.decision !== "allow") return "POLICY_DECISION";
  if (policy.reusable !== true || policy.app_count !== 1) return "POLICY_REUSE";
  if (
    acceptedIncludes
      ? !acceptedIncludes(policy.include)
      : !equal(policy.include, [{ email: { email } }])
  )
    return "POLICY_INCLUDE";
  const requireShape = equal(policy.require, [
    { login_method: { id: e.google_idp_id } },
  ])
    ? "MATCH"
    : filterShape(policy, "require");
  const excludeShape = filterShape(policy, "exclude");
  if (requireShape !== "MATCH" || excludeShape !== "EMPTY")
    return `POLICY_FILTERS_REQUIRE_${requireShape}_EXCLUDE_${excludeShape}`;
  if (
    ![
      "decision",
      "name",
      "include",
      "require",
      "exclude",
      "reusable",
      "app_count",
    ].every((k) => !(k in binding) || equal(binding[k], policy[k]))
  )
    return "POLICY_BINDING_FIELDS";
  return null;
}

export async function audit(
  env,
  request = fetch,
  review,
  desiredPolicyDuration = "preserve",
  {
    appDuration = "preserve",
    planApp = false,
    recordAppShape,
    recordAppPreserve,
    recordAppChange,
    priorAppDuration = "preserve",
    discoveredWorker,
  } = {},
) {
  let stage = "INPUT";
  const stop = (legacy) =>
    env?.ACCESS_MODE === "scope" ? `STOP: ${stage}` : legacy;
  function checkedTarget(app, e) {
    if (target(app, e, env)) return true;
    if (
      e.worker_id !== null &&
      app.domain === undefined &&
      app.self_hosted_domains === undefined
    )
      stage = "WORKER_HOST";
    return false;
  }
  try {
    const {
      ACCESS_ACCOUNT_ID: account,
      ACCESS_OWNER_EMAIL: email,
      CLOUDFLARE_ACCESS_READ_TOKEN: token,
    } = env;
    const mode = env.ACCESS_MODE ?? "compare";
    if (mode !== "compare" && mode !== "scope") return stop("STOP: inputs");
    const initial = mode === "scope";
    const discovering = !initial && discoveredWorker !== undefined;
    const input = discovering
      ? discoveredWorker
      : JSON.parse(initial ? env.ACCESS_SCOPE_JSON : env.ACCESS_EXPECTED_JSON);
    const ready = initial
      ? equal(Object.keys(input).sort(), ["app_name", "hostname", "path"]) &&
        validScope(input)
      : discovering
        ? input.path === "/" &&
          text(input.hostname, hostname) &&
          text(input.worker_id, /^[a-f0-9]{32}$/) &&
          typeof input.confirmGoogleIdp === "function" &&
          typeof input.auto_redirect === "boolean" &&
          Number.isSafeInteger(input.precedence) &&
          input.precedence >= 0 &&
          verified(env, input)
        : valid(input);
    if (
      env.ACCESS_REVIEWED !== "true" ||
      !ready ||
      !text(account, /^[a-f0-9]{32}$/) ||
      !text(token, /^\S+$/) ||
      !text(email, /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/)
    )
      return stop("STOP: inputs");
    async function get(path) {
      stage = "API";
      const response = await request(
        `https://api.cloudflare.com/client/v4/accounts/${account}/access/${path}`,
        {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (response.status !== 200) throw new Error();
      const body = await response.json();
      if (body.success !== true || !equal(body.errors, []) || !body.result)
        throw new Error();
      return body;
    }
    const { result: apps, result_info: info } = await get(
      "apps?page=1&per_page=50",
    );
    stage = "INVENTORY";
    if (
      !Array.isArray(apps) ||
      info?.page !== 1 ||
      info.total_pages !== 1 ||
      info.count !== apps.length ||
      info.total_count !== apps.length ||
      !apps.every((a) => text(a?.id, uuid)) ||
      new Set(apps.map((a) => a.id.toLowerCase())).size !== apps.length ||
      (info.per_page !== undefined &&
        (!Number.isSafeInteger(info.per_page) ||
          info.per_page < apps.length)) ||
      apps.length > 50
    )
      return stop("STOP: scope");
    stage = "TARGET";
    const listed = one(
      apps.filter((a) =>
        initial
          ? a.name === input.app_name
          : discovering
            ? a.destinations?.some?.(
                (d) => d?.type === "worker" && d.worker_id === input.worker_id,
              )
            : a.id === input.application_id,
      ),
    );
    if (!listed) return stop("STOP: scope");
    // Discover only within the explicitly chosen app. These fields are not a baseline.
    const e = initial
      ? {
          ...input,
          application_id: listed.id,
          policy_id: one(listed.policies)?.id,
          google_idp_id: one(listed.allowed_idps),
          worker_id: one(listed.destinations)?.worker_id ?? null,
          auto_redirect: listed.auto_redirect_to_identity,
          precedence: one(listed.policies)?.precedence,
          session_duration: listed.session_duration,
        }
      : discovering
        ? {
            hostname: input.hostname,
            path: input.path,
            worker_id: input.worker_id,
            precedence: input.precedence,
            auto_redirect: input.auto_redirect,
            google_idp_id: one(listed.allowed_idps),
            app_name: listed.name,
            application_id: listed.id,
            policy_id: one(listed.policies)?.id,
            session_duration: listed.session_duration,
          }
        : input;
    if (
      (discovering &&
        (!text(e.google_idp_id, uuid) ||
          !input.confirmGoogleIdp(e.google_idp_id))) ||
      !text(e.policy_id, uuid) ||
      !checkedTarget(listed, e) ||
      !apps.every((a) => a.id === e.application_id || unrelated(a, e))
    )
      return stop("STOP: scope");
    const { result: app } = await get(`apps/${e.application_id}`);
    stage = "TARGET";
    if (
      app.id !== e.application_id ||
      one(app.policies)?.id !== e.policy_id ||
      !checkedTarget(app, e)
    )
      return stop("STOP: scope");
    const { result: policy } = await get(`policies/${e.policy_id}`);
    stage = "POLICY_CHECK";
    if (initial || discovering) e.policy_name = policy.name;
    // A plan may accept an intentional duration diff, but the list and
    // detail must agree about the current app lifetime before planning.
    const compareDuration = initial
      ? "preserve"
      : planApp && appDuration !== "preserve"
        ? app.session_duration
        : appDuration;
    if (
      !initial &&
      appDuration !== "preserve" &&
      seconds(compareDuration) === null
    )
      return "STOP: APP_SESSION_UNPROVEN";
    const reason = !valid(e)
      ? invalidPolicyShape(e)
      : (mismatch(
          app,
          policy,
          e,
          email,
          env,
          compareDuration,
          discoveredWorker?.acceptedIncludes,
        ) ??
        mismatch(
          listed,
          policy,
          e,
          email,
          env,
          compareDuration,
          discoveredWorker?.acceptedIncludes,
        ));
    if (reason) {
      stage = reason;
      return stop("STOP: drift or incomplete fields");
    }
    if (
      !initial &&
      desiredPolicyDuration !== "preserve" &&
      (seconds(desiredPolicyDuration) === null ||
        seconds(policy.session_duration) !== seconds(desiredPolicyDuration))
    )
      return "STOP: policy session duration drift";
    const domainlessWorker =
      !Object.hasOwn(app, "domain") && !Object.hasOwn(listed, "domain");
    if (!initial && planApp && domainlessWorker && appDuration !== "preserve") {
      const result = appDurationPlan(appDuration, app.session_duration);
      if (result.startsWith("STOP:")) return result;
      let shape = "WORKER_PRECONDITION_FAILED";
      const report = (reason) => {
        shape = reason;
      };
      const priorMatches =
        priorAppDuration === "preserve" ||
        (["12h", "24h"].includes(priorAppDuration) &&
          seconds(app.session_duration) === seconds(priorAppDuration));
      if (result === "PLAN: APP_SHORTEN_ONLY" && !priorMatches)
        return "STOP: APP_PRIOR_DECLARATION_DRIFT";
      const previous =
        priorAppDuration === "preserve"
          ? e
          : { ...e, session_duration: app.session_duration };
      const verifiedDraft =
        result === "PLAN: APP_SHORTEN_ONLY"
          ? workerDurationPayload(
              appDuration,
              listed,
              app,
              previous,
              account,
              policy,
              report,
            )
          : workerPreserveDraft(
              listed,
              app,
              { ...e, session_duration: app.session_duration },
              account,
              policy,
              report,
            );
      if (!verifiedDraft) return `STOP: APP_PAYLOAD_UNPROVEN_${shape}`;
      if (recordAppChange && result === "PLAN: APP_SHORTEN_ONLY") {
        const original = workerPreserveDraft(
          listed,
          app,
          { ...e, session_duration: app.session_duration },
          account,
          policy,
        );
        if (!original) return "STOP: APP_RESTORE_PAYLOAD_UNPROVEN";
        recordAppChange({
          account,
          app,
          policy,
          expected: e,
          original,
          plan: verifiedDraft,
          duration: appDuration,
        });
      }
      return result;
    }
    const workerMode =
      !initial &&
      (planApp || recordAppShape) &&
      appDuration === "preserve" &&
      domainlessWorker;
    if (workerMode) {
      let shape = "WORKER_PRECONDITION_FAILED";
      const draft = workerPreserveDraft(
        listed,
        app,
        e,
        account,
        policy,
        (reason) => {
          shape = reason;
        },
      );
      if (planApp) {
        if (!draft) return `STOP: APP_PAYLOAD_UNPROVEN_${shape}`;
        recordAppPreserve?.({
          account,
          app,
          policy,
          payload: draft,
          expected: e,
        });
        return "PLAN: APP_WORKER_PRESERVE_DRAFT_ONLY";
      }
      recordAppShape(draft ? "WORKER_DRAFT_READY" : shape);
    }
    if (!initial && planApp) {
      const result = appDurationPlan(appDuration, app.session_duration);
      if (result.startsWith("STOP:")) return result;
      if (seconds(app.session_duration) === null)
        return "STOP: APP_SESSION_UNPROVEN";
      let reasonCode = "UNKNOWN";
      const report = (code) => {
        reasonCode = code;
      };
      const payload =
        result === "PLAN: APP_SHORTEN_ONLY"
          ? applicationPayload(appDuration, listed, app, e, account, report)
          : applicationSnapshot(listed, app, e, account, report);
      if (!payload) return `STOP: APP_PAYLOAD_UNPROVEN_${reasonCode}`;
      return appDuration === "preserve" ? "PLAN: APP_PAYLOAD_READY" : result;
    }
    if (!initial && recordAppShape && !workerMode) {
      let shape = "PROJECTABLE";
      applicationSnapshot(listed, app, e, account, (reason) => {
        shape = reason;
      });
      recordAppShape(shape);
    }
    if (!initial && review)
      return review(policy, [one(listed.policies), one(app.policies)], {
        account,
        expected: e,
        listed,
        app,
      });
    return initial
      ? "SCOPE OK: 1 app, 1 IdP reference, 1 policy, 1 email; baseline not compared"
      : "MATCH: checked fields only";
  } catch {
    return stop("STOP: invalid input or API failure");
  }
}

// Load the same reviewed, versioned desired policy as the apply plan. Apply
// preflight separately checks live state so it can plan against a real diff.
export async function auditDeclared(
  env,
  request = fetch,
  read = readFile,
  recordAppShape,
  recordAppPreserve,
  recordAppChange,
  priorAppDuration,
) {
  if (env.ACCESS_MODE === "scope") return audit(env, request);
  let desired;
  let desiredApp;
  try {
    desired = intent(
      await read(new URL("./policy.json", import.meta.url), "utf8"),
    );
  } catch {
    return "STOP: invalid policy declaration";
  }
  try {
    desiredApp = appIntent(
      await read(new URL("./application.json", import.meta.url), "utf8"),
    );
  } catch {
    return "STOP: invalid application declaration";
  }
  const planApp = env.ACCESS_MODE === "app-plan";
  return audit(
    planApp ? { ...env, ACCESS_MODE: "compare" } : env,
    request,
    undefined,
    desired,
    {
      appDuration: desiredApp,
      planApp,
      recordAppShape,
      recordAppPreserve,
      recordAppChange,
      priorAppDuration,
    },
  );
}

if (import.meta.main) {
  const automatic = ["schedule", "push"].includes(
    process.env.GITHUB_EVENT_NAME,
  );
  const result = await auditDeclared(
    process.env,
    fetch,
    readFile,
    automatic ? (shape) => console.log(`APP PREFLIGHT: ${shape}`) : undefined,
  );
  const ok = ["MATCH:", "SCOPE OK:", "PLAN:"].some((prefix) =>
    result.startsWith(prefix),
  );
  console.log(result);
  process.exitCode = ok ? 0 : 1;
}
