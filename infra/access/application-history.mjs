import { execFileSync } from "node:child_process";
import { appIntent } from "./application-intent.mjs";

const path = "infra/access/application.json";
const revision = /^[a-f0-9]{40}$/;

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 4096,
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

// Use the first parent of the last declaration change on the exact reviewed
// revision, even when code-only commits followed it. Never accept a live value
// as history. A shallow or ambiguous checkout stops before write preparation.
export function declaredPrevious(head, desired, readGit = git) {
  if (!revision.test(head) || readGit(["rev-parse", "HEAD"]).trim() !== head)
    throw Error();
  const transition = readGit([
    "log",
    "-1",
    "--first-parent",
    "--format=%H",
    head,
    "--",
    path,
  ]).trim();
  if (!revision.test(transition)) throw Error();
  const previous = readGit(["rev-parse", `${transition}^1`]).trim();
  if (!revision.test(previous) || transition === previous) throw Error();
  const prior = appIntent(readGit(["show", `${previous}:${path}`]));
  if (
    appIntent(readGit(["show", `${transition}:${path}`])) !== desired ||
    appIntent(readGit(["show", `${head}:${path}`])) !== desired ||
    prior === desired
  )
    throw Error();
  return { transition, previous, prior };
}
