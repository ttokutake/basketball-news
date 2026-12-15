import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

const schemaName = /^[a-z][a-z_0-9]{0,47}$/;
const types = new Set([
  "array",
  "boolean",
  "null",
  "number",
  "object",
  "string",
]);
const shapeTypes = new Set([
  ...types,
  "absent",
  "empty-array",
  "empty-object",
  "empty-string",
]);
const shapeKeys = [
  "connection_rules",
  "approval_groups",
  "purpose_justification_prompt",
];
const blockSize = 2048;

function check(ok) {
  if (!ok) throw new Error();
}

export function recipientKey(recipient) {
  check(
    typeof recipient === "string" && /^[A-Za-z0-9_-]{500,800}$/.test(recipient),
  );
  const key = createPublicKey({
    key: Buffer.from(recipient, "base64url"),
    type: "spki",
    format: "der",
  });
  check(
    key.asymmetricKeyType === "rsa" &&
      key.asymmetricKeyDetails.modulusLength === 3072 &&
      key.asymmetricKeyDetails.publicExponent === 65537n &&
      key.export({ type: "spki", format: "der" }).toString("base64url") ===
        recipient,
  );
  return key;
}

function type(value) {
  return value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value;
}

function shape(policy, key) {
  if (!Object.hasOwn(policy, key)) return "absent";
  const value = policy[key];
  const kind = type(value);
  if ((kind === "array" || kind === "string") && value.length === 0)
    return `empty-${kind}`;
  if (kind === "object" && Object.keys(value).length === 0)
    return "empty-object";
  return kind;
}

export function schemaReceipt(policy, knownFields, restrictedStrings) {
  const unknownNames = Object.keys(policy).filter(
    (key) => !knownFields.has(key),
  );
  check(unknownNames.length <= 12);
  return {
    unknown: unknownNames.map((key) => [
      schemaName.test(key) &&
      !restrictedStrings.some((s) => s && key.includes(s))
        ? key
        : "REDACTED",
      type(policy[key]),
    ]),
    controls: shapeKeys.map((key) => [key, shape(policy, key)]),
  };
}

function validate(report) {
  check(
    report &&
      equal(Object.keys(report).sort(), ["controls", "unknown"]) &&
      Array.isArray(report.unknown) &&
      report.unknown.length <= 12 &&
      report.unknown.every(
        (e) =>
          Array.isArray(e) &&
          e.length === 2 &&
          typeof e[0] === "string" &&
          (e[0] === "REDACTED" || schemaName.test(e[0])) &&
          types.has(e[1]),
      ) &&
      Array.isArray(report.controls) &&
      report.controls.length === shapeKeys.length &&
      report.controls.every(
        (e, i) =>
          Array.isArray(e) &&
          e.length === 2 &&
          e[0] === shapeKeys[i] &&
          shapeTypes.has(e[1]),
      ),
  );
}

function context(sha, id) {
  check(
    typeof sha === "string" &&
      /^[a-f0-9]{40}$/.test(sha) &&
      typeof id === "string" &&
      /^[1-9]\d{0,19}$/.test(id),
  );
  return Buffer.from(
    JSON.stringify([
      "ttokutake/basketball-news",
      ".github/workflows/access-plan.yml",
      "schema-receipt",
      sha,
      id,
      1,
    ]),
  );
}

export function sealReceipt(recipient, sha, id, report) {
  const key = recipientKey(recipient);
  validate(report);
  const payload = Buffer.from(JSON.stringify(report), "utf8");
  check(payload.length <= blockSize - 2);
  const block = Buffer.alloc(blockSize);
  block.writeUInt16BE(payload.length);
  payload.copy(block, 2);
  const secret = randomBytes(32);
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", secret, nonce);
    cipher.setAAD(context(sha, id));
    const wrapped = publicEncrypt({ key, oaepHash: "sha256" }, secret);
    return Buffer.concat([
      wrapped,
      nonce,
      cipher.update(block),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  } finally {
    secret.fill(0);
    payload.fill(0);
    block.fill(0);
  }
}

export function openReceipt(key, sha, id, receipt) {
  check(
    Buffer.isBuffer(receipt) && receipt.length === 384 + 12 + blockSize + 16,
  );
  const secret = privateDecrypt(
    { key, oaepHash: "sha256" },
    receipt.subarray(0, 384),
  );
  try {
    const cipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      receipt.subarray(384, 396),
    );
    cipher.setAAD(context(sha, id));
    cipher.setAuthTag(receipt.subarray(-16));
    const block = Buffer.concat([
      cipher.update(receipt.subarray(396, -16)),
      cipher.final(),
    ]);
    try {
      const length = block.readUInt16BE();
      check(length > 0 && length <= blockSize - 2);
      const report = JSON.parse(block.subarray(2, 2 + length).toString("utf8"));
      validate(report);
      return report;
    } finally {
      block.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}
