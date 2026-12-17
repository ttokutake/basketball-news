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
    checked(
      !i.revision &&
        !i.account &&
        !i.policy &&
        !i.approved_plan &&
        !i.source_run,
    );
    return null;
  }
  checked(
    [
      "inspect-production",
      "preserve-production",
      "inspect-shortening",
      "shorten-production",
      "restore-approved-shortening",
    ].includes(mode) &&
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
    mode === "inspect-production" || mode === "inspect-shortening"
      ? !i.approved_plan
      : typeof i.approved_plan === "string" && digestId.test(i.approved_plan),
  );
  const restore = mode === "restore-approved-shortening";
  checked(
    restore
      ? typeof i.source_run === "string" && /^[1-9]\d{0,19}$/.test(i.source_run)
      : !i.source_run,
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
    ...(restore ? { source: { run: i.source_run } } : {}),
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

function inspect(scope, policy, includes) {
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
      (includes
        ? equal(includes, policy.include) &&
          includes.length >= 1 &&
          includes.length <= 8 &&
          includes.every((rule) =>
            oneRule(
              [rule],
              "email",
              "email",
              /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
            ),
          )
        : oneRule(
            policy.include,
            "email",
            "email",
            /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
          )) &&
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

export function fingerprint(scope, policy, includes) {
  return inspect(scope, policy, includes);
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

// The only new mutation controlled by the declaration is session_duration.
// Reject inherited, ambiguous, out-of-range and equal or longer lifetimes.
function sessionMilliseconds(value) {
  const m =
    /^(?:(\d{1,3})h)?(?:(\d{1,5})m)?(?:(\d{1,7})s)?(?:(\d{1,9})ms)?$/.exec(
      value,
    );
  checked(m && m[0] === value);
  const [, hours, minutes, seconds, ms] = m;
  const total =
    3600000 * Number(hours || 0) +
    60000 * Number(minutes || 0) +
    1000 * Number(seconds || 0) +
    Number(ms || 0);
  checked(total > 0 && total <= 744 * 3600000);
  return total;
}

export function shorteningFingerprint(scope, policy, duration) {
  checked(duration === "24h" || duration === "12h");
  const before = inspect(scope, policy);
  const live = sessionMilliseconds(policy.session_duration);
  const next = sessionMilliseconds(duration);
  // A plan with no remaining change is just a read, not a PUT.
  checked(next < live);
  const outcome = inspect(scope, { ...policy, session_duration: duration });
  return {
    body: outcome.body,
    original: before.body,
    before: before.stable,
    after: outcome.stable,
    full: stamp(scope, [
      "shorten-only/v1",
      duration,
      before.full,
      outcome.stable,
    ]),
  };
}

function sealShortening(scope, token, plan) {
  return backup(scope, token, {
    version: "shorten-only/v1",
    full: plan.full,
    original: plan.original,
    before: plan.before,
    after: plan.after,
    issued: Date.now(),
  });
}

// Invoked with an already audited policy from the read-only app rehearsal.
// Never calls the API, emits a fingerprint, or writes a recovery artifact.
export function policyDurationReadiness(scope, policy, token) {
  try {
    inspect(scope, policy);
    const current = sessionMilliseconds(policy.session_duration);
    const choices = ["24h", "12h"].filter(
      (duration) => sessionMilliseconds(duration) < current,
    );
    for (const duration of choices) {
      const plan = shorteningFingerprint(scope, policy, duration);
      const capsule = sealShortening(scope, token, plan);
      try {
        const restored = shortenedBackup(scope, token, capsule);
        checked(
          restored.full === plan.full &&
            restored.before === plan.before &&
            restored.after === plan.after &&
            equal(restored.original, plan.original) &&
            equal(
              { ...restored.original, session_duration: duration },
              plan.body,
            ),
        );
      } finally {
        capsule.fill(0);
      }
    }
    return choices.length === 2
      ? "SHORTEN_24H_OR_12H"
      : choices.length === 1
        ? "SHORTEN_12H"
        : "NO_SHORTER_OPTION";
  } catch {
    return "UNPROVEN";
  }
}

export async function stageShortening(
  scope,
  token,
  full,
  duration,
  request = fetch,
) {
  checked(digestId.test(full));
  const plan = shorteningFingerprint(
    scope,
    await current(scope, token, request),
    duration,
  );
  checked(plan.full === full);
  return sealShortening(scope, token, plan);
}

function shortenedBackup(scope, token, capsule, time = Date.now()) {
  const state = restoreBody(scope, token, capsule);
  checked(
    record(state) &&
      equal(Object.keys(state).sort(), [
        "after",
        "before",
        "full",
        "issued",
        "original",
        "version",
      ]) &&
      state.version === "shorten-only/v1" &&
      record(state.original) &&
      [state.full, state.before, state.after].every(
        (x) => typeof x === "string" && digestId.test(x),
      ) &&
      Number.isSafeInteger(state.issued) &&
      Number.isSafeInteger(time) &&
      time >= state.issued &&
      time - state.issued <= 30 * 60000,
  );
  return state;
}

async function sendOnce(scope, token, confirmMain, request, prepare, match) {
  let putAttempted = false;
  try {
    const live = await current(scope, token, request);
    const { body, expected } = prepare(live);
    await confirmMain();
    putAttempted = true;
    let accepted = false;
    try {
      const result = await current(scope, token, request, body);
      accepted = inspect(scope, result).stable === expected;
    } catch {
      // Response failed after writing might have begun. Never resend.
    }
    const after = inspect(scope, await current(scope, token, request));
    if (after.stable !== expected) return "STOP: POST_WRITE_DRIFT";
    return accepted ? match : "STOP: WRITE_STATUS_UNCERTAIN_VALUES_MATCH";
  } catch {
    return putAttempted
      ? "STOP: WRITE_RESULT_UNCONFIRMED"
      : "STOP: NO_WRITE_PREFLIGHT";
  }
}

export async function shorten(
  scope,
  token,
  full,
  capsule,
  confirmMain,
  duration,
  request = fetch,
) {
  return sendOnce(
    scope,
    token,
    confirmMain,
    request,
    (live) => {
      checked(digestId.test(full));
      const planned = shorteningFingerprint(scope, live, duration);
      const stored = shortenedBackup(scope, token, capsule);
      checked(
        planned.full === full &&
          stored.full === full &&
          stored.before === planned.before &&
          stored.after === planned.after &&
          equal(planned.original, stored.original),
      );
      return { body: planned.body, expected: planned.after };
    },
    "MATCH: ONE_PUT_SHORTENED",
  );
}

// A recovery-only invocation must establish an
// independent owner approval and verify the exact original artifact provenance.
export async function recoverShortening(
  scope,
  token,
  approvedAfterFull,
  capsule,
  confirmOwnerRecovery,
  request = fetch,
  time = Date.now(),
  captureStable,
) {
  let expected;
  let expiresAt;
  const result = await sendOnce(
    scope,
    token,
    async () => {
      await confirmOwnerRecovery();
      checked(Date.now() <= expiresAt);
    },
    request,
    (live) => {
      const stored = shortenedBackup(scope, token, capsule, time);
      const present = inspect(scope, live);
      checked(
        present.full === approvedAfterFull && present.stable === stored.after,
      );
      const restored = inspect(scope, {
        ...live,
        session_duration: stored.original.session_duration,
      });
      checked(
        restored.stable === stored.before &&
          equal(restored.body, stored.original),
      );
      expected = stored.before;
      expiresAt = stored.issued + 30 * 60000;
      return { body: restored.body, expected };
    },
    "MATCH: ONE_PUT_RESTORED",
  );
  if (
    expected &&
    (result === "MATCH: ONE_PUT_RESTORED" ||
      result === "STOP: WRITE_STATUS_UNCERTAIN_VALUES_MATCH")
  )
    captureStable?.(expected);
  return result;
}

export async function preserve(
  scope,
  token,
  full,
  capsule,
  confirmMain,
  request = fetch,
) {
  return sendOnce(
    scope,
    token,
    confirmMain,
    request,
    (live) => {
      checked(digestId.test(full));
      const before = inspect(scope, live);
      const scheduled = restoreBody(scope, token, capsule);
      checked(before.full === full && equal(before.body, scheduled));
      return { body: before.body, expected: before.stable };
    },
    "MATCH: ONE_PUT_PRESERVED",
  );
}
