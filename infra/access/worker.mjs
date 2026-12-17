import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const name = "basketball-news";
const id = (v) => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const minute = () => Math.floor(Date.now() / 60000);

function digest(env, account, worker, host, time) {
  if (
    !id(account) ||
    !id(worker) ||
    !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID) ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
    !/^basketball-news\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(
      host,
    )
  )
    throw new Error();
  return createHash("sha256")
    .update(
      JSON.stringify([
        "ttokutake/basketball-news/access-worker/v1",
        env.GITHUB_RUN_ID,
        env.GITHUB_SHA,
        account,
        worker,
        `https://${host}/`,
        time,
      ]),
    )
    .digest("hex");
}

export function verified(env, e, now = minute()) {
  if (e.path !== "/" || !env.WORKER_PROOF) return false;
  try {
    for (let i = 0; i < 10; i++) {
      if (
        digest(env, env.ACCESS_ACCOUNT_ID, e.worker_id, e.hostname, now - i) ===
        env.WORKER_PROOF
      )
        return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function lookup(env, request = fetch) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (!id(account) || !token || !/^[^\s]+$/.test(token)) throw new Error();
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/${name}`,
    {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (response.status !== 200) throw new Error();
  const { result, success, errors } = await response.json();
  if (
    success !== true ||
    !Array.isArray(errors) ||
    errors.length ||
    result.name !== name ||
    result.subdomain?.enabled !== true
  )
    throw new Error();
  const url = result.subdomain.url;
  const host = new URL(url).hostname;
  if (url !== `https://${host}` && url !== `https://${host}/`)
    throw new Error();
  return {
    tag: result.id,
    host,
    proof: digest(env, account, result.id, host, minute()),
  };
}

if (import.meta.main) {
  try {
    const env = process.env;
    if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_ENV || !env.GITHUB_OUTPUT)
      throw new Error();
    if (process.argv[2] === "--lookup") {
      const { tag, proof } = await lookup(env);
      // Mask before the runner renders the next step's environment (as in Builds).
      console.log(`::add-mask::${tag}`);
      appendFileSync(
        env.GITHUB_ENV,
        `VERIFIED_TAG=${tag}\nPENDING_PROOF=${proof}\n`,
      );
    } else if (
      process.argv[2] === "--confirm" &&
      id(env.VERIFIED_TAG) &&
      env.VERIFIED_TAG === env.REGISTERED_TAG &&
      /^[a-f0-9]{64}$/.test(env.PENDING_PROOF)
    ) {
      appendFileSync(env.GITHUB_OUTPUT, `proof=${env.PENDING_PROOF}\n`);
    } else throw new Error();
  } catch {
    console.error("STOP: WORKER");
    process.exitCode = 1;
  }
}
