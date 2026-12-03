import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { readApiState } from "../api/project.js";
import type { QaConfig } from "../config.js";
import { QaError } from "../errors.js";
import { redactText } from "../fixtures.js";
import { type JunitResult, junitStatus, parseJunit } from "./junit.js";

/** Variables every tool gets, so `uv`, `node` and `python` can find themselves. Nothing else leaks in. */
const SAFE_ENV = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "USER",
  "SHELL",
  "SystemRoot",
  "PATHEXT",
];
const LOG_TAIL = 4_000;
const CAPTURE = 256 * 1024;

export type ToolRun = {
  id: string;
  tool: string;
  status: "pass" | "fail" | "error";
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  counts?: JunitResult["counts"];
  failures: Array<{ name: string; message?: string }>;
  summary: string;
  log_tail: string;
  evidence_dir: string;
};

export type RunToolOptions = {
  /** A named environment: gives `{base_url}`, and gates a tool that writes. */
  env?: string | undefined;
  environment?: NodeJS.ProcessEnv;
};

/** The tools an agent may run: names, what they do, and whether they can write. */
export function listTools(
  config: QaConfig,
): Array<{ name: string; description?: string; writes: boolean; report: string }> {
  return Object.entries(config.tools).map(([name, tool]) => ({
    name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    writes: tool.writes,
    report: tool.report,
  }));
}

/**
 * Run an operator-declared tool by name and read its result.
 *
 * No shell, a folder inside the project, a short environment allowlist, a timeout, output
 * cut and scrubbed of the secrets it was given. A tool that writes runs only on a named
 * environment that allows writes. A JUnit tool that ran no tests is an error, not a pass.
 */
export async function runTool(
  config: QaConfig,
  name: string,
  options: RunToolOptions = {},
): Promise<ToolRun> {
  const tool = Object.hasOwn(config.tools, name) ? config.tools[name] : undefined;
  if (tool === undefined) {
    throw new QaError("not_found", `no tool "${name}" is declared`, {
      tools: Object.keys(config.tools),
      next: [
        'add it under "qa.tools" in .portolan/config.json (the operator decides what may run)',
      ],
    });
  }

  const source = options.environment ?? process.env;
  const target =
    options.env === undefined
      ? undefined
      : Object.hasOwn(config.environments, options.env)
        ? config.environments[options.env]
        : undefined;
  if (options.env !== undefined && target === undefined) {
    throw new QaError("not_found", `no environment "${options.env}"`, {
      environments: Object.keys(config.environments),
    });
  }
  if (tool.writes && (target === undefined || !target.writes)) {
    throw new QaError(
      "precondition_failed",
      `tool "${name}" can change data, so it runs only on a named environment with writes on`,
      {
        next: [
          "an operator can set writes: true on that environment; never point a writing tool at production",
        ],
      },
    );
  }

  const cwd = resolve(config.root, tool.cwd);
  const inside = relative(config.root, cwd);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new QaError("invalid_request", `tool "${name}" has a folder outside the project`);
  }

  const secrets = new Set<string>();
  const need = (variable: string): string => {
    const value = source[variable];
    if (value === undefined || value.length === 0) {
      throw new QaError("auth_missing", `environment variable ${variable} is not set`, {
        next: ["ask the person to set it; never type or print it"],
      });
    }
    if (value.length >= 4) secrets.add(value);
    return value;
  };

  const id = `tool-${new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const evidence = join(config.runs, "tools", id);
  mkdirSync(evidence, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), "portolan-tool-"));
  const reportPath = join(scratch, "report.xml");

  try {
    const fill = (part: string): string =>
      part.replace(/\{([a-z_]+|env:[^{}]*)\}/g, (_, key: string) => {
        if (key === "report") return reportPath;
        if (key === "root") return config.root;
        if (key === "base_url") {
          if (target === undefined) {
            throw new QaError(
              "invalid_request",
              `tool "${name}" needs an environment: its command uses {base_url}`,
              {
                environments: Object.keys(config.environments),
              },
            );
          }
          return target.baseUrl;
        }
        if (key === "spec") {
          const state = readApiState(config);
          if (state === undefined) {
            throw new QaError("not_found", "no OpenAPI spec is set up", {
              next: ["qa_api_import the spec first"],
            });
          }
          return resolve(config.root, state.spec);
        }
        return need(key.slice(4));
      });

    const [file, ...args] = tool.command.map(fill);
    const env: NodeJS.ProcessEnv = { CI: "1", TERM: "dumb" };
    for (const variable of SAFE_ENV)
      if (source[variable] !== undefined) env[variable] = source[variable];
    for (const variable of tool.env) {
      const value = source[variable];
      if (value !== undefined) {
        env[variable] = value;
        if (variable.startsWith("QA_") && value.length >= 4) secrets.add(value);
      }
    }

    const started = Date.now();
    const outcome = await execute(file as string, args, cwd, env, tool.timeoutMs);
    const duration = Date.now() - started;
    const log = redactText(outcome.output, config.redact, secrets);
    writeFileSync(join(evidence, "log.txt"), log, "utf8");

    let junit: JunitResult | undefined;
    let note = "";
    if (tool.report === "junit") {
      if (existsSync(reportPath)) {
        junit = parseJunit(readFileSync(reportPath, "utf8"));
        writeFileSync(join(evidence, "report.xml"), readFileSync(reportPath, "utf8"), "utf8");
      } else {
        note = "the tool wrote no JUnit report; check the command's report flag";
      }
    }

    let status: ToolRun["status"];
    if (outcome.timedOut) {
      status = "error";
      note = `timed out after ${tool.timeoutMs} ms`;
    } else if (junit !== undefined) {
      status = junitStatus(junit);
      if (status === "pass" && outcome.code !== 0) {
        status = "error";
        note = `the report shows no failure but the tool exited ${outcome.code}`;
      }
      if (status === "error" && junit.counts.failed + junit.counts.errors === 0 && note === "") {
        note = junit.counts.tests === 0 ? "the tool ran no tests" : "every test was skipped";
      }
    } else if (tool.report === "junit") {
      status = "error";
    } else {
      status = outcome.code === 0 ? "pass" : "fail";
    }

    const failures = (junit?.cases ?? [])
      .filter((item) => item.status === "fail" || item.status === "error")
      .slice(0, 20)
      .map((item) => ({
        name: item.classname === undefined ? item.name : `${item.classname}::${item.name}`,
        ...(item.message !== undefined
          ? { message: redactText(item.message, config.redact, secrets) }
          : {}),
      }));

    const summary =
      junit === undefined
        ? `${name}: exit ${outcome.code ?? "none"}${note === "" ? "" : `; ${note}`}`
        : `${name}: ${junit.counts.passed} passed, ${junit.counts.failed + junit.counts.errors} failed, ${junit.counts.skipped} skipped${note === "" ? "" : `; ${note}`}`;

    return {
      id,
      tool: name,
      status,
      exit_code: outcome.code,
      timed_out: outcome.timedOut,
      duration_ms: duration,
      ...(junit !== undefined ? { counts: junit.counts } : {}),
      failures,
      summary,
      log_tail: log.slice(-LOG_TAIL),
      evidence_dir: evidence,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Read a JUnit file a CI job or a person produced. The file must be inside the project. */
export function importJunit(
  config: QaConfig,
  file: string,
): {
  status: "pass" | "fail" | "error";
  counts: JunitResult["counts"];
  failures: ToolRun["failures"];
  summary: string;
} {
  const path = resolve(config.root, file);
  const inside = relative(config.root, path);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new QaError("invalid_request", "a result file must be inside the project");
  }
  if (!existsSync(path)) throw new QaError("not_found", `no file ${file}`);

  const junit = parseJunit(readFileSync(path, "utf8"));
  const status = junitStatus(junit);
  const failures = junit.cases
    .filter((item) => item.status === "fail" || item.status === "error")
    .slice(0, 20)
    .map((item) => ({
      name: item.classname === undefined ? item.name : `${item.classname}::${item.name}`,
      ...(item.message !== undefined ? { message: item.message } : {}),
    }));
  const { counts } = junit;
  return {
    status,
    counts,
    failures,
    summary: `${file}: ${counts.passed} passed, ${counts.failed + counts.errors} failed, ${counts.skipped} skipped${counts.tests === 0 ? "; no tests" : ""}`,
  };
}

function execute(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((done) => {
    let output = "";
    let timedOut = false;
    const child = spawn(file, args, { cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });

    const take = (chunk: Buffer): void => {
      if (output.length < CAPTURE) output += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: null, output: `${output}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output, timedOut });
    });
  });
}
