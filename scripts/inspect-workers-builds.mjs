import declaration from "../workers-builds.json" with { type: "json" };
export const fields = {
  branch_includes: "patterns",
  branch_excludes: "patterns",
  path_includes: "patterns",
  path_excludes: "patterns",
  root_directory: "string",
  build_caching_enabled: "boolean",
  build_command: "string",
  deploy_command: "string",
};

export function valid(value, type) {
  return type === "patterns"
    ? Array.isArray(value) && value.every((item) => typeof item === "string")
    : typeof value === type;
}

const failed = { code: 2, message: "STOP: initial read unverified" };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function inspect(env, request = fetch, config = declaration) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_WORKER_TAG: tag,
    CLOUDFLARE_BUILDS_READ_TOKEN: token,
  } = env;
  if (
    config?.repository !== "ttokutake/basketball-news" ||
    config.expected !== null ||
    Object.keys(config).length !== 2 ||
    ![account, tag].every(
      (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id),
    ) ||
    typeof token !== "string" ||
    !/^\S+$/.test(token)
  )
    return { code: 2, message: "STOP: initial read not run" };
  try {
    const response = await request(
      `https://api.cloudflare.com/client/v4/accounts/${account}/builds/workers/${tag}/triggers`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      },
    );
    if (response.status !== 200) return failed;
    const {
      success,
      errors,
      result,
      result_info: info,
    } = await response.json();
    if (
      success !== true ||
      !Array.isArray(errors) ||
      errors.length !== 0 ||
      !Array.isArray(result) ||
      result.length !== 1 ||
      info?.page !== 1 ||
      info.total_pages !== 1 ||
      info.count !== 1 ||
      info.total_count !== 1
    )
      return failed;
    const [row] = result;
    const repo = row.repo_connection;
    if (
      row.deleted_on != null ||
      row.external_script_id !== tag ||
      row.trigger_name !== tag ||
      typeof row.trigger_uuid !== "string" ||
      !uuid.test(row.trigger_uuid) ||
      repo?.provider_type !== "github" ||
      repo.deleted_on != null ||
      repo.provider_account_name !== "ttokutake" ||
      repo.repo_name !== "basketball-news" ||
      !Object.entries(fields).every(([key, type]) => valid(row[key], type))
    )
      return failed;
    return {
      code: 0,
      message: "GET verified: one target, 8 field types; values not compared",
    };
  } catch {
    return failed;
  }
}
if (import.meta.main) {
  const result =
    process.argv.length === 2 ? await inspect(process.env) : failed;
  console.log(result.message);
  process.exitCode = result.code;
}
