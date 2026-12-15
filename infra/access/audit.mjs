import { isDeepStrictEqual as equal } from "node:util";
import template from "./expected.example.json" with { type: "json" };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hostname =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const one = (values) =>
  Array.isArray(values) && values.length === 1 ? values[0] : undefined;
const text = (value, re) => typeof value === "string" && re.test(value);

function valid(e) {
  return (
    e &&
    equal(Object.keys(e).sort(), Object.keys(template).sort()) &&
    [e.application_id, e.policy_id, e.google_idp_id].every((v) =>
      text(v, uuid),
    ) &&
    [e.app_name, e.policy_name].every((v) => text(v, /^\S.{0,254}$/)) &&
    text(e.hostname, hostname) &&
    text(e.path, /^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/) &&
    (e.worker_id === null ||
      (text(e.worker_id, /^[a-zA-Z0-9_-]{1,128}$/) && e.path === "/")) &&
    typeof e.auto_redirect === "boolean" &&
    Number.isSafeInteger(e.precedence) &&
    e.precedence >= 0 &&
    text(e.session_duration, /^(?:\d+(?:ms|s|m|h))+$/)
  );
}

function target(app, e) {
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
    (app.domain === uri || equal(app.self_hosted_domains, [uri])) &&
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

function matches(app, policy, e, email) {
  const binding = one(app.policies);
  return (
    app.id === e.application_id &&
    app.name === e.app_name &&
    app.type === "self_hosted" &&
    target(app, e) &&
    equal(app.allowed_idps, [e.google_idp_id]) &&
    app.auto_redirect_to_identity === e.auto_redirect &&
    app.session_duration === e.session_duration &&
    (app.options_preflight_bypass === undefined ||
      app.options_preflight_bypass === false) &&
    [binding, policy].every((p) =>
      [
        "approval_required",
        "isolation_required",
        "purpose_justification_required",
      ].every((key) => p?.[key] === undefined || p[key] === false),
    ) &&
    binding?.id === e.policy_id &&
    binding.precedence === e.precedence &&
    policy.id === e.policy_id &&
    policy.name === e.policy_name &&
    policy.decision === "allow" &&
    policy.reusable === true &&
    policy.app_count === 1 &&
    equal(policy.include, [{ email: { email } }]) &&
    equal(policy.require, []) &&
    equal(policy.exclude, []) &&
    [
      "decision",
      "name",
      "include",
      "require",
      "exclude",
      "reusable",
      "app_count",
    ].every((k) => !(k in binding) || equal(binding[k], policy[k]))
  );
}

export async function audit(env, request = fetch) {
  try {
    const {
      ACCESS_ACCOUNT_ID: account,
      ACCESS_OWNER_EMAIL: email,
      CLOUDFLARE_ACCESS_READ_TOKEN: token,
    } = env;
    const e = JSON.parse(env.ACCESS_EXPECTED_JSON);
    if (
      env.ACCESS_REVIEWED !== "true" ||
      !valid(e) ||
      !text(account, /^[a-f0-9]{32}$/) ||
      !text(token, /^\S+$/) ||
      !text(email, /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/)
    )
      return "STOP: inputs";
    async function get(path) {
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
    if (
      !Array.isArray(apps) ||
      info?.page !== 1 ||
      info.total_pages !== 1 ||
      info.count !== apps.length ||
      info.total_count !== apps.length ||
      !apps.every((a) => text(a?.id, uuid)) ||
      new Set(apps.map((a) => a.id.toLowerCase())).size !== apps.length ||
      !apps.some((a) => a.id === e.application_id) ||
      !apps.every((a) => a.id === e.application_id || unrelated(a, e))
    )
      return "STOP: scope";
    const { result: app } = await get(`apps/${e.application_id}`);
    const { result: policy } = await get(`policies/${e.policy_id}`);
    const listed = apps.find((a) => a.id === e.application_id);
    if (!matches(app, policy, e, email) || !matches(listed, policy, e, email))
      return "STOP: drift or incomplete fields";
    return "MATCH: checked fields only";
  } catch {
    return "STOP: invalid input or API failure";
  }
}

if (import.meta.main) {
  const result = await audit(process.env);
  console.log(result);
  process.exitCode = result.startsWith("MATCH:") ? 0 : 1;
}
