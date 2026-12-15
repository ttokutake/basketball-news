import {
  createCipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "./inspect-workers-builds.mjs";

export const repo = "ttokutake/basketball-news";
export const workflow = ".github/workflows/builds-private-read.yml";
export const context = (sha, id) =>
  Buffer.from(
    JSON.stringify([repo, workflow, "basketball-news", sha, String(id), 1]),
  );

export async function seal(env, request = fetch, config) {
  const {
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: id,
    RECIPIENT: recipient,
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^[1-9]\d*$/.test(id) ||
    !recipient ||
    recipient.length > 800
  )
    throw new Error();
  const key = createPublicKey({
    key: Buffer.from(recipient, "base64url"),
    type: "spki",
    format: "der",
  });
  if (
    key.asymmetricKeyType !== "rsa" ||
    key.asymmetricKeyDetails.modulusLength !== 3072 ||
    key.asymmetricKeyDetails.publicExponent !== 65537n ||
    key.export({ type: "spki", format: "der" }).toString("base64url") !==
      recipient
  )
    throw new Error();
  let selected;
  const result = await inspect(
    {
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_BUILDS_READ_TOKEN: token,
    },
    request,
    config,
    (value) => {
      selected = value;
    },
  );
  if (result.code !== 0 || !selected) throw new Error();
  const payload = JSON.stringify(selected);
  if (payload.includes(token) || Buffer.byteLength(payload) > 65536)
    throw new Error();
  const secret = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, nonce);
  cipher.setAAD(context(sha, id));
  const wrapped = publicEncrypt({ key, oaepHash: "sha256" }, secret);
  return Buffer.concat([
    wrapped,
    nonce,
    cipher.update(payload, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

if (import.meta.main) {
  try {
    const sealed = await seal(process.env);
    writeFileSync(join(process.env.RUNNER_TEMP, "builds.sealed"), sealed, {
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    console.error("STOP: no verified export");
    process.exitCode = 1;
  }
}
