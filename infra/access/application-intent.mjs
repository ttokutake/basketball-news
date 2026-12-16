import { seconds } from "./policy-intent.mjs";

export function appIntent(raw) {
  if (typeof raw !== "string" || raw.length > 128) throw new Error();
  const duration = JSON.parse(raw).session_duration;
  if (
    !["preserve", "24h", "12h"].includes(duration) ||
    raw.replaceAll("\r\n", "\n") !==
      `${JSON.stringify({ session_duration: duration }, null, 2)}\n`
  )
    throw new Error();
  return duration;
}

export function appDurationPlan(duration, live) {
  if (duration === "preserve") return "PLAN: APP_NO_CHANGE";
  const current = seconds(live);
  const next = seconds(duration);
  if (current === null || next === null) return "STOP: APP_SESSION_UNPROVEN";
  if (next > current) return "STOP: APP_SESSION_WIDENING";
  return next === current ? "PLAN: APP_IN_SYNC" : "PLAN: APP_SHORTEN_ONLY";
}
