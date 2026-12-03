/**
 * External test tools an operator declares in `.portolan/config.json` under `qa.tools`:
 * pytest, vitest, Playwright, Schemathesis, anything that can write JUnit. The agent runs
 * one by name and never supplies a command line, so it cannot widen what may run.
 *
 *   "tools": {
 *     "pytest": { "command": ["uv", "run", "pytest", "-q", "--junitxml={report}"], "cwd": "backend" },
 *     "schemathesis": {
 *       "command": ["st", "run", "{spec}", "--url", "{base_url}", "--include-method", "GET",
 *                   "--header", "Authorization: Bearer {env:QA_API_TOKEN}"],
 *       "env": ["QA_API_TOKEN"], "report": "exit"
 *     }
 *   }
 *
 * Placeholders in `command`: `{report}` (where the tool writes JUnit), `{root}`, `{spec}`
 * (the OpenAPI file from `qa api init`), `{base_url}` (the named environment's URL) and
 * `{env:QA_NAME}` (the value of a QA_* variable, never shown in output).
 */
export type QaTool = {
  command: string[];
  /** Relative to the project root; may not leave it. */
  cwd: string;
  /** `junit`: parse the report and refuse a run with no tests. `exit`: the exit code only. */
  report: "junit" | "exit";
  /** The tool can change data in its target. It then runs only on an environment with writes on. */
  writes: boolean;
  /** Environment variable names passed through, beyond a short safe set. */
  env: string[];
  timeoutMs: number;
  description?: string;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KEYS = new Set(["command", "cwd", "report", "writes", "env", "timeoutMs", "description"]);
/** `{word}` and `{env:NAME}` are placeholders; other braces (a JS body, a jq filter) are literal. */
const PLACEHOLDER = /\{([a-z_]+|env:[^{}]*)\}/g;
const KNOWN = new Set(["report", "root", "spec", "base_url"]);
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const QA_VAR = /^QA_[A-Za-z0-9_]+$/;

export function parseTools(raw: unknown, source = "qa config"): Record<string, QaTool> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${source}: "tools" must be an object`);
  }

  const result: Record<string, QaTool> = {};
  for (const [name, value] of Object.entries(raw)) {
    const at = `${source}: tools.${name}`;
    if (!NAME.test(name)) throw new Error(`${at} is not a valid tool name`);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${at} must be an object`);
    }
    const entry = value as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!KEYS.has(key)) throw new Error(`${at}: unknown key "${key}"`);
    }

    const command = entry.command;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.some((item) => typeof item !== "string" || item.length === 0)
    ) {
      throw new Error(`${at}.command must be a non-empty array of strings (no shell)`);
    }
    for (const part of command as string[]) {
      for (const match of part.matchAll(PLACEHOLDER)) {
        const key = match[1] as string;
        const secret = key.startsWith("env:") ? key.slice(4) : undefined;
        if (secret !== undefined ? !QA_VAR.test(secret) : !KNOWN.has(key)) {
          throw new Error(
            `${at}.command: {${key}} is not a placeholder (use report, root, spec, base_url or env:QA_NAME)`,
          );
        }
      }
    }

    const cwd = entry.cwd ?? ".";
    if (
      typeof cwd !== "string" ||
      cwd.startsWith("/") ||
      /^[A-Za-z]:/.test(cwd) ||
      cwd.split(/[\\/]/).includes("..")
    ) {
      throw new Error(`${at}.cwd must be a folder inside the project`);
    }

    const report = entry.report ?? "junit";
    if (report !== "junit" && report !== "exit") {
      throw new Error(`${at}.report must be "junit" or "exit"`);
    }
    if (report === "junit" && !(command as string[]).some((part) => part.includes("{report}"))) {
      throw new Error(
        `${at}.command must contain {report} (where the tool writes JUnit), or set report to "exit"`,
      );
    }

    if (entry.writes !== undefined && typeof entry.writes !== "boolean") {
      throw new Error(`${at}.writes must be true or false`);
    }

    const env = entry.env ?? [];
    if (
      !Array.isArray(env) ||
      env.some((item) => typeof item !== "string" || !ENV_NAME.test(item))
    ) {
      throw new Error(`${at}.env must be a list of variable names`);
    }

    const timeout = entry.timeoutMs ?? 300_000;
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1_000 ||
      timeout > 3_600_000
    ) {
      throw new Error(`${at}.timeoutMs must be between 1000 and 3600000`);
    }

    if (entry.description !== undefined && typeof entry.description !== "string") {
      throw new Error(`${at}.description must be a string`);
    }

    result[name] = {
      command: command as string[],
      cwd,
      report,
      writes: entry.writes === true,
      env: env as string[],
      timeoutMs: timeout,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
    };
  }
  return result;
}
