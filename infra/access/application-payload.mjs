import { isDeepStrictEqual as equal } from "node:util";
import { appDurationPlan } from "./application-intent.mjs";
import { seconds } from "./policy-intent.mjs";
import { documentedConnectionRules } from "./preserve.mjs";

// Only documented self-hosted request fields with a scalar/array shape we
// can preserve. Do not guess whether an unknown response field is writable.
const booleans = new Set([
  "allow_authenticate_via_warp",
  "allow_iframe",
  "app_launcher_visible",
  "eager_redirect_cookie_setting",
  "enable_binding_cookie",
  "http_only_cookie_attribute",
  "options_preflight_bypass",
  "path_cookie_attribute",
  "service_auth_401_redirect",
  "skip_interstitial",
  "use_clientless_isolation_app_launcher_url",
]);
const strings = new Set([
  "custom_deny_message",
  "custom_deny_url",
  "custom_non_identity_deny_url",
  "logo_url",
  "read_service_tokens_from_header",
  "same_site_cookie_attribute",
]);
const core = new Set([
  "id",
  "uid",
  "aud",
  "created_at",
  "updated_at",
  "type",
  "name",
  "domain",
  "self_hosted_domains",
  "destinations",
  "allowed_idps",
  "auto_redirect_to_identity",
  "policies",
  "session_duration",
]);
const linkFields = new Set([
  "id",
  "precedence",
  "account_id",
  "decision",
  "name",
  "include",
  "require",
  "exclude",
  "reusable",
  "app_count",
  "isolation_required",
  "approval_required",
  "purpose_justification_required",
]);

// The embedded policy is a read projection. Only known transport metadata
// can be dropped; unknown authorization settings cannot be treated as noise.
function readTimestamp(value) {
  if (typeof value !== "string") return false;
  const parts =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!parts) return false;
  const local = new Date(`${parts[1]}Z`);
  return (
    Number.isFinite(local.valueOf()) &&
    local.toISOString().slice(0, 19) === parts[1]
  );
}

function workerLinkIssues(link, policy, account) {
  const issues = new Set();
  for (const key of Object.keys(link).sort()) {
    if (linkFields.has(key)) continue;
    if (key === "created_at" || key === "updated_at") {
      if (!readTimestamp(link[key])) issues.add("POLICY_LINK_TIMESTAMP");
    } else if (key === "uid") {
      if (link.uid !== link.id) issues.add("POLICY_LINK_UID");
    } else if (key === "session_duration" || key === "connection_rules") {
      const label = key === "session_duration" ? "DURATION" : "RDP";
      if (key === "connection_rules" && !documentedConnectionRules(link[key])) {
        issues.add("POLICY_LINK_RDP_SHAPE");
      } else if (!Object.hasOwn(policy, key)) {
        issues.add(`POLICY_LINK_${label}_REFERENCE_MISSING`);
      } else if (!equal(link[key], policy[key])) {
        issues.add(`POLICY_LINK_${label}_DIFFERENT`);
      }
    } else if (key === "policy_resolution_account_id") {
      let relation = "OTHER";
      if (link[key] === account) relation = "SAME";
      if (link[key] === null || link[key] === "") relation = "EMPTY";
      issues.add(`POLICY_LINK_RESOLUTION_ACCOUNT_${relation}`);
    } else if (
      [
        "approval_groups",
        "mfa_config",
        "purpose_justification_prompt",
      ].includes(key)
    ) {
      issues.add("POLICY_LINK_EXTRA_CONTROLS");
    } else {
      issues.add("POLICY_LINK_UNKNOWN_FIELD");
    }
  }
  return issues;
}

// Called only after audit has verified both observations and their single
// reusable policy. The payload is never logged by the read-only workflow.
function project(app, expected, account, reject, workerPolicy) {
  const uri = expected.hostname;
  const worker = { type: "worker", worker_id: expected.worker_id };
  const link = app.policies?.[0];
  if (
    expected.worker_id === null ||
    expected.path !== "/" ||
    app.id !== expected.application_id ||
    app.name !== expected.app_name ||
    app.type !== "self_hosted" ||
    (app.self_hosted_domains !== undefined &&
      !equal(app.self_hosted_domains, [uri])) ||
    (!equal(app.destinations, [worker]) &&
      !equal(app.destinations, [{ ...worker, uri }])) ||
    !equal(app.allowed_idps, [expected.google_idp_id]) ||
    app.auto_redirect_to_identity !== expected.auto_redirect
  )
    return reject("TARGET");
  if (app.uid !== undefined && app.uid !== app.id) return reject("UID");
  if (
    app.policies?.length !== 1 ||
    link?.id !== expected.policy_id ||
    link.precedence !== expected.precedence
  )
    return reject("POLICY_LINK");
  const issues = [];
  if (link.account_id !== undefined && link.account_id !== account)
    issues.push("POLICY_LINK_ACCOUNT");
  if (workerPolicy) {
    issues.push(...workerLinkIssues(link, workerPolicy, account));
  } else if (
    issues.length ||
    !Object.keys(link).every((key) => linkFields.has(key))
  ) {
    return reject("POLICY_LINK");
  }

  const body = {
    type: app.type,
    name: app.name,
    destinations: [worker],
    allowed_idps: [expected.google_idp_id],
    auto_redirect_to_identity: app.auto_redirect_to_identity,
    policies: [
      {
        id: link.id,
        precedence: link.precedence,
        ...(link.account_id === undefined
          ? {}
          : { account_id: link.account_id }),
      },
    ],
    session_duration: app.session_duration,
  };
  for (const [key, value] of Object.entries(app)) {
    if (core.has(key)) continue;
    if (
      (booleans.has(key) && typeof value === "boolean") ||
      (strings.has(key) && typeof value === "string") ||
      ((key === "custom_pages" || key === "tags") &&
        Array.isArray(value) &&
        value.every((page) => typeof page === "string"))
    ) {
      body[key] = structuredClone(value);
      continue;
    }
    if (!issues.includes("APP_FIELD")) issues.push("APP_FIELD");
  }
  return issues.length ? reject(issues.join("_")) : body;
}

// Domain and Worker identity are independent in the read API. Classify
// discrepancies without logging a value or trying to invent a PUT domain.
function domainShape(app, hostname) {
  if (!Object.hasOwn(app, "domain")) return "ABSENT";
  const { domain } = app;
  if (domain === hostname) return "EXACT";
  return "OTHER";
}

// The no-write preflight uses the actual current value, even when no new
// lifetime is configured. A valid snapshot is not authorization to send it.
function projectSnapshot(listed, app, expected, account, report, workerPolicy) {
  function reject(reason) {
    report(reason);
    return null;
  }
  if (seconds(app.session_duration) === null) return reject("DURATION");
  let detailShape = "OK";
  let listShape = "OK";
  const before = project(
    app,
    expected,
    account,
    (code) => {
      detailShape = code;
      return null;
    },
    workerPolicy,
  );
  const inventory = project(
    listed,
    expected,
    account,
    (code) => {
      listShape = code;
      return null;
    },
    workerPolicy,
  );
  const detailDomain = domainShape(app, expected.hostname);
  const listDomain = domainShape(listed, expected.hostname);
  if (detailDomain !== "EXACT" || listDomain !== "EXACT") {
    const agreement =
      before && inventory
        ? equal(before, inventory)
          ? "SAME"
          : "DIFFERENT"
        : "UNPROVEN";
    if (
      workerPolicy &&
      detailDomain === "ABSENT" &&
      listDomain === "ABSENT" &&
      agreement === "SAME"
    )
      return before;
    return reject(
      `DETAIL_DOMAIN_${detailDomain}_LIST_DOMAIN_${listDomain}_DETAIL_${detailShape}_LIST_${listShape}_REST_${agreement}`,
    );
  }
  if (!before) return reject(`DETAIL_${detailShape}`);
  if (!inventory) return reject(`LIST_${listShape}`);
  return equal(before, inventory)
    ? { ...before, domain: app.domain }
    : reject("LIST_DETAIL_DISAGREE");
}

export function applicationSnapshot(
  listed,
  app,
  expected,
  account,
  report = () => {},
) {
  return projectSnapshot(listed, app, expected, account, report);
}

export function applicationPayload(
  desired,
  listed,
  app,
  expected,
  account,
  report,
) {
  if (
    appDurationPlan(desired, app.session_duration) !== "PLAN: APP_SHORTEN_ONLY"
  )
    return null;
  const before = applicationSnapshot(listed, app, expected, account, report);
  if (!before) return null;
  return {
    apply: { ...structuredClone(before), session_duration: desired },
    restore: before,
  };
}

// Read-only preparation for a same-value Worker-app probe. This path
// never accepts a desired duration or manufactures a domain.
export function workerPreserveDraft(
  listed,
  app,
  expected,
  account,
  policy,
  report = () => {},
) {
  if (
    domainShape(app, expected.hostname) !== "ABSENT" ||
    domainShape(listed, expected.hostname) !== "ABSENT" ||
    app.session_duration !== expected.session_duration ||
    listed.session_duration !== expected.session_duration ||
    seconds(app.session_duration) === null ||
    policy?.id !== expected.policy_id ||
    policy.reusable !== true ||
    policy.app_count !== 1 ||
    policy.decision !== "allow"
  ) {
    report("WORKER_PRECONDITION_FAILED");
    return null;
  }
  return projectSnapshot(listed, app, expected, account, report, policy);
}

/** Project a duration-only change using the verified Worker API body. */
export function workerDurationPayload(
  desired,
  listed,
  app,
  expected,
  account,
  policy,
  report,
) {
  if (
    appDurationPlan(desired, app.session_duration) !== "PLAN: APP_SHORTEN_ONLY"
  )
    return null;
  const before = workerPreserveDraft(
    listed,
    app,
    expected,
    account,
    policy,
    report,
  );
  if (!before) return null;
  return {
    apply: { ...structuredClone(before), session_duration: desired },
    restore: before,
  };
}
