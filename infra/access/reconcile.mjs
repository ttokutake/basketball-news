import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { audit } from "./audit.mjs";
import { policyMembers, validMembers } from "./policy-members.mjs";
import { checked, checkPolicy, seconds } from "./preserve.mjs";
import { lookup } from "./worker.mjs";

const repo = "ttokutake/basketball-news";
const host = "basketball-news.tadatoshi-tokutake.workers.dev";
const make = (appHours, policyHours, precedence, autoRedirect, members) => ({
  version: 1,
  worker: "basketball-news",
  path: "/",
  admission: "google-email-allowlist",
  precedence,
  auto_redirect: autoRedirect,
  app_hours: appHours,
  policy_hours: policyHours,
  email_aliases: members,
});

const isHour = (n) => Number.isInteger(n) && n >= 1 && n <= 744;
function hours(value) {
  const n = seconds(value) / 3600;
  checked(isHour(n));
  return n;
}

export function accessDeclaration(raw) {
  checked(typeof raw === "string" && raw.length < 512);
  const d = JSON.parse(raw);
  const clean = make(
    d.app_hours,
    d.policy_hours,
    d.precedence,
    d.auto_redirect,
    d.email_aliases,
  );
  checked(
    validMembers(d.email_aliases) &&
      isHour(d.app_hours) &&
      isHour(d.policy_hours) &&
      typeof d.auto_redirect === "boolean" &&
      Number.isSafeInteger(d.precedence) &&
      d.precedence >= 0 &&
      raw.replaceAll("\r\n", "\n") === `${JSON.stringify(clean, null, 2)}\n`,
  );
  return clean;
}

export function googleSelector(account, googleIdp) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "basketball-news/access/google-selector/v1",
        account,
        googleIdp,
      ]),
    )
    .digest("hex");
}

async function observe(env, declaration, request, members) {
  const account = env.ACCESS_ACCOUNT_ID;
  const meta = await lookup(env, request);
  checked(meta.host === host);
  const { policy, expected, app, peer } = await audit(
    { ...env, WORKER_PROOF: meta.proof },
    {
      hostname: host,
      path: declaration.path,
      worker_id: meta.tag,
      confirmGoogleIdp: (googleIdp) =>
        googleSelector(account, googleIdp) === env.ACCESS_GOOGLE_IDP_SELECTOR,
      precedence: declaration.precedence,
      auto_redirect: declaration.auto_redirect,
      acceptedIncludes: (include) => members.read(include) !== null,
    },
    request,
  );
  checked(expected.worker_id === meta.tag && expected.hostname === host);
  checkPolicy(policy, expected.policy_id);
  const actual = make(
    hours(app.session_duration),
    hours(policy.session_duration),
    expected.precedence,
    expected.auto_redirect,
    members.read(policy.include),
  );
  return { actual, peerHost: peer.host };
}

async function denied(request, peerHost) {
  for (const url of [
    `https://${host}/`,
    `https://${host}/api/news`,
    `https://${peerHost}/`,
  ]) {
    const r = await request(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    let location;
    try {
      location = new URL(r.headers.get("location"));
    } catch {
      throw new Error("APP_ACCESS_REDIRECT");
    }
    checked(
      [302, 303, 307, 308].includes(r.status) &&
        location.protocol === "https:" &&
        location.hostname.endsWith(".cloudflareaccess.com") &&
        location.pathname.startsWith("/cdn-cgi/access/login/"),
    );
  }
}

function credentials(env) {
  return (
    env.GITHUB_REPOSITORY === repo &&
    env.GITHUB_REPOSITORY_ID === "1488747351" &&
    env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_REF_PROTECTED === "true" &&
    env.GITHUB_RUN_ATTEMPT === "1" &&
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
    /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID) &&
    /^[a-f0-9]{32}$/.test(env.ACCESS_ACCOUNT_ID) &&
    typeof env.CLOUDFLARE_API_TOKEN === "string" &&
    /^\S{24,512}$/.test(env.CLOUDFLARE_API_TOKEN)
  );
}

export async function planAccess(env, baseRaw, desiredRaw, request = fetch) {
  try {
    checked(credentials(env) && env.GITHUB_EVENT_NAME === "workflow_run");
    const base = accessDeclaration(baseRaw);
    const desired = accessDeclaration(desiredRaw);
    if (!equal(base, desired)) return { status: "STOP: READ_ONLY_DECLARATION" };
    const members = policyMembers(env);
    const live = await observe(env, base, request, members);
    if (!equal(live.actual, base)) return { status: "STOP: BASE_DRIFT" };
    await denied(request, live.peerHost);
    return { status: "MATCH: DECLARED", field: null };
  } catch {
    return { status: "STOP: ACCESS_SCOPE_OR_SCHEMA" };
  }
}
