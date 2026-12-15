import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

export function checked(ok) {
  if (!ok) throw new Error("STOP");
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const accountId = /^[a-f0-9]{32}$/;
const digestId = /^[a-f0-9]{64}$/;
const own = (obj, key) => Object.hasOwn(obj, key);
const record = (v) => !!v && Object.getPrototypeOf(v) === Object.prototype;
export function preserveIntent(env, event) {
  const i = event.inputs ?? {};
  const mode = i.operation || "plan";
  if (mode === "plan") {
    checked(!i.revision && !i.account && !i.policy && !i.approved_plan);
    return null;
  }
  checked(
    (mode === "inspect-production" || mode === "preserve-production") &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REPOSITORY === "ttokutake/basketball-news" &&
      event.repository.id === 1488747351 &&
      event.repository.default_branch === "main" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.GITHUB_ACTOR === "ttokutake" &&
      env.GITHUB_ACTOR_ID === "8026028" &&
      env.GITHUB_TRIGGERING_ACTOR === "ttokutake" &&
      typeof i.revision === "string" &&
      i.revision === env.GITHUB_SHA &&
      /^[a-f0-9]{40}$/.test(i.revision) &&
      typeof i.account === "string" &&
      accountId.test(i.account) &&
      typeof i.policy === "string" &&
      uuid.test(i.policy) &&
      /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID),
  );
  checked(
    mode === "inspect-production"
      ? !i.approved_plan
      : typeof i.approved_plan === "string" && digestId.test(i.approved_plan),
  );
  return {
    mode,
    scope: {
      account: i.account,
      policy: i.policy,
      sha: i.revision,
      run: env.GITHUB_RUN_ID,
    },
    approved: i.approved_plan,
  };
}

const sort = (value) =>
  Array.isArray(value)
    ? value.map(sort)
    : record(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, sort(value[k])]),
        )
      : value;

function stamp(scope, value) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "ttokutake/basketball-news/access-preserve/v1",
        { account: scope.account, policy: scope.policy, sha: scope.sha },
        sort(value),
      ]),
    )
    .digest("hex");
}

export function documentedConnectionRules(rules) {
  if (!record(rules) || Object.keys(rules).some((key) => key !== "rdp"))
    return false;
  if (!own(rules, "rdp")) return true;
  const { rdp } = rules;
  return (
    record(rdp) &&
    Object.entries(rdp).every(
      ([key, formats]) =>
        [
          "allowed_clipboard_local_to_remote_formats",
          "allowed_clipboard_remote_to_local_formats",
        ].includes(key) &&
        Array.isArray(formats) &&
        formats.length <= 2 &&
        new Set(formats).size === formats.length &&
        Array.from(formats).every(
          (format) => format === "text" || format === "file",
        ),
    )
  );
}

const flags = [
  "approval_required",
  "isolation_required",
  "purpose_justification_required",
];
const writable = [
  "name",
  "decision",
  "include",
  "exclude",
  "require",
  "session_duration",
  "connection_rules",
  "approval_groups",
  "purpose_justification_prompt",
  ...flags,
];
const known = new Set([
  ...writable,
  "id",
  "uid",
  "app_count",
  "reusable",
  "created_at",
  "updated_at",
]);
const oneRule = (value, key, field, pattern) =>
  Array.isArray(value) &&
  value.length === 1 &&
  record(value[0]) &&
  Object.keys(value[0]).length === 1 &&
  record(value[0][key]) &&
  Object.keys(value[0][key]).length === 1 &&
  typeof value[0][key][field] === "string" &&
  pattern.test(value[0][key][field]);

function inspect(scope, policy) {
  checked(
    record(policy) &&
      Object.keys(policy).every((k) => known.has(k)) &&
      policy.id === scope.policy &&
      (!own(policy, "uid") || policy.uid === policy.id) &&
      policy.reusable === true &&
      policy.app_count === 1 &&
      typeof policy.name === "string" &&
      /^\S.{0,254}$/.test(policy.name) &&
      policy.decision === "allow" &&
      oneRule(
        policy.include,
        "email",
        "email",
        /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
      ) &&
      oneRule(policy.require, "login_method", "id", uuid) &&
      equal(policy.exclude, []) &&
      typeof policy.session_duration === "string" &&
      /^(?=[0-9hms]*[1-9])(?:\d{1,7}(?:ms|s|m|h))+$/.test(
        policy.session_duration,
      ) &&
      flags.every((k) => !own(policy, k) || policy[k] === false) &&
      (!own(policy, "approval_groups") || equal(policy.approval_groups, [])) &&
      (!own(policy, "purpose_justification_prompt") ||
        policy.purpose_justification_prompt === "") &&
      (!own(policy, "connection_rules") ||
        documentedConnectionRules(policy.connection_rules)) &&
      ["created_at", "updated_at"].every(
        (k) =>
          !own(policy, k) ||
          (typeof policy[k] === "string" &&
            Number.isFinite(Date.parse(policy[k]))),
      ),
  );
  const body = Object.fromEntries(
    writable.filter((k) => own(policy, k)).map((k) => [k, policy[k]]),
  );
  const { updated_at: _, ...stable } = policy;
  return { body, full: stamp(scope, policy), stable: stamp(scope, stable) };
}

async function current(scope, token, request, body) {
  checked(typeof token === "string" && /^\S{24,512}$/.test(token));
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${scope.account}/access/policies/${scope.policy}`,
    {
      method: body === undefined ? "GET" : "PUT",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  checked(response.status === 200);
  const envelope = await response.json();
  checked(
    envelope.success === true &&
      equal(envelope.errors, []) &&
      record(envelope.result),
  );
  return envelope.result;
}

export function fingerprint(scope, policy) {
  return inspect(scope, policy);
}

const capsuleSize = 8192;
function wrapKey(scope, token, nonce) {
  return Buffer.from(
    hkdfSync(
      "sha256",
      token,
      nonce,
      JSON.stringify(["access-rollback/v1", scope]),
      32,
    ),
  );
}

export function backup(scope, token, body) {
  const input = Buffer.from(JSON.stringify(body));
  checked(input.length <= capsuleSize - 2);
  const nonce = randomBytes(12);
  const key = wrapKey(scope, token, nonce);
  const block = Buffer.alloc(capsuleSize);
  block.writeUInt16BE(input.length);
  input.copy(block, 2);
  try {
    const aes = createCipheriv("aes-256-gcm", key, nonce);
    return Buffer.concat([
      nonce,
      aes.update(block),
      aes.final(),
      aes.getAuthTag(),
    ]);
  } finally {
    key.fill(0);
    block.fill(0);
    input.fill(0);
  }
}

export function restoreBody(scope, token, capsule) {
  checked(Buffer.isBuffer(capsule) && capsule.length === capsuleSize + 28);
  const nonce = capsule.subarray(0, 12);
  const key = wrapKey(scope, token, nonce);
  try {
    const aes = createDecipheriv("aes-256-gcm", key, nonce);
    aes.setAuthTag(capsule.subarray(-16));
    const block = Buffer.concat([
      aes.update(capsule.subarray(12, -16)),
      aes.final(),
    ]);
    try {
      const length = block.readUInt16BE();
      checked(length > 0 && length <= capsuleSize - 2);
      return JSON.parse(block.subarray(2, 2 + length).toString("utf8"));
    } finally {
      block.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export async function stageBackup(scope, token, full, request = fetch) {
  checked(digestId.test(full));
  const live = inspect(scope, await current(scope, token, request));
  checked(live.full === full);
  return backup(scope, token, live.body);
}

export async function preserve(
  scope,
  token,
  full,
  capsule,
  confirmMain,
  request = fetch,
) {
  let putAttempted = false;
  try {
    checked(digestId.test(full));
    const before = inspect(scope, await current(scope, token, request));
    const scheduled = restoreBody(scope, token, capsule);
    checked(before.full === full && equal(before.body, scheduled));
    await confirmMain();
    // Every guard above is read-only; the approved endpoint is never retried.
    putAttempted = true;
    let accepted = false;
    try {
      const result = await current(scope, token, request, before.body);
      accepted = inspect(scope, result).stable === before.stable;
    } catch {
      // The server might have accepted it. Only GET below, never resend.
    }
    const after = inspect(scope, await current(scope, token, request));
    if (after.stable !== before.stable) return "STOP: POST_WRITE_DRIFT";
    return accepted
      ? "MATCH: ONE_PUT_PRESERVED"
      : "STOP: WRITE_STATUS_UNCERTAIN_VALUES_MATCH";
  } catch {
    return putAttempted
      ? "STOP: WRITE_RESULT_UNCONFIRMED"
      : "STOP: NO_WRITE_PREFLIGHT";
  }
}
