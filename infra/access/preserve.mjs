import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

export function checked(ok) {
  if (!ok) throw new Error("STOP");
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const own = (obj, key) => Object.hasOwn(obj, key);
const record = (v) => !!v && Object.getPrototypeOf(v) === Object.prototype;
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

export function policyPayload(policy, policyId) {
  checked(
    record(policy) &&
      Object.keys(policy).every((k) => known.has(k)) &&
      policy.id === policyId &&
      (!own(policy, "uid") || policy.uid === policy.id) &&
      policy.reusable === true &&
      policy.app_count === 2 &&
      typeof policy.name === "string" &&
      /^\S.{0,254}$/.test(policy.name) &&
      policy.decision === "allow" &&
      Array.isArray(policy.include) &&
      policy.include.length >= 1 &&
      policy.include.length <= 8 &&
      policy.include.every((rule) =>
        oneRule(
          [rule],
          "email",
          "email",
          /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
        ),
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
  return Object.fromEntries(
    writable.filter((k) => own(policy, k)).map((k) => [k, policy[k]]),
  );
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

// Accept only explicit, bounded lifetimes from either Access resource.
export function seconds(value) {
  if (typeof value !== "string") return null;
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,5})m)?(?:(\d{1,7})s)?$/.exec(value);
  if (!match) return null;
  const n =
    Number(match[1] || 0) * 3600 +
    Number(match[2] || 0) * 60 +
    Number(match[3] || 0);
  return n > 0 && n <= 744 * 3600 ? n : null;
}
