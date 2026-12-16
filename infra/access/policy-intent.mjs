const allowed = new Map([
  ["preserve", null],
  ["24h", 24],
  ["12h", 12],
]);

export const declaredHours = (duration) => allowed.get(duration);

function check(condition) {
  if (!condition) throw new Error();
}

// The public declaration cannot select a different account, app, worker, IdP
// or policy. Reject duplicate keys, invisible overrides and unrecognised fields.
export function intent(raw) {
  check(typeof raw === "string" && raw.length < 512);
  const duration = JSON.parse(raw).session_duration;
  check(allowed.has(duration));
  const model = {
    policy: "reviewed-single-worker",
    decision: "allow",
    include: "owner-only",
    require: "reviewed-google-idp",
    exclude: [],
    session_duration: duration,
  };
  check(raw.replaceAll("\r\n", "\n") === `${JSON.stringify(model, null, 2)}\n`);
  return duration;
}

// Only support an explicit policy lifetime, not application inheritance. Reject
// unfamiliar units/formats rather than guessing how to shorten a session.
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
