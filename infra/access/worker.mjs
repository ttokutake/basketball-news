import { createHash } from "node:crypto";

const name = "basketball-news";
export const peerName = "supermarket-flyers";
const id = (v) => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const minute = () => Math.floor(Date.now() / 60000);

function digest(env, account, worker, host, time) {
  if (
    !id(account) ||
    !id(worker) ||
    !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID) ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
    !/^(?:basketball-news|supermarket-flyers)\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(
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

export async function lookup(env, request = fetch, worker = name) {
  if (worker !== name && worker !== peerName) throw new Error();
  const { ACCESS_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
  if (!id(account) || !token || !/^[^\s]+$/.test(token)) throw new Error();
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/${worker}`,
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
    result.name !== worker ||
    result.subdomain?.enabled !== true
  )
    throw new Error();
  const url = result.subdomain.url;
  const host = new URL(url).hostname;
  if (
    !host.startsWith(`${worker}.`) ||
    (url !== `https://${host}` && url !== `https://${host}/`)
  )
    throw new Error();
  return {
    tag: result.id,
    host,
    proof: digest(env, account, result.id, host, minute()),
  };
}
