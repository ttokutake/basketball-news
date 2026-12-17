import { migrationDeclaration } from "./reconcile.mjs";

try {
  if (process.env.GITHUB_EVENT_NAME !== "push") throw new Error("not a push");
  const { declaration, selector } = await migrationDeclaration(process.env);
  console.log(`MIGRATION_DECLARATION_JSON=${JSON.stringify(declaration)}`);
  console.log(`MIGRATION_GOOGLE_SELECTOR=${selector}`);
} catch {
  console.error("STOP: ACCESS_MIGRATION_READ");
  process.exitCode = 1;
}
