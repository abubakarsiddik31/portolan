import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { apiCoverage, apiGenerate, apiInit, apiPlan } from "./api/project.js";
import {
  attachCheck,
  caseLookup,
  changeList,
  changeMarkdown,
  changeOperations,
  designForChange,
  importJunit,
  listTools,
  OpSchema,
  runLookup,
  runTool,
  startChange,
  statusChange,
  updateChange,
  verdictChange,
} from "./change/index.js";
import { QaError } from "./errors.js";
import { renderJUnit, renderMarkdown } from "./report.js";
import type { CaseResult } from "./runner.js";
import type { QaService, Selection } from "./service.js";
import { parseCase } from "./spec.js";

const MAX_RESULTS = 50;

/** Environment and profile are chosen by name; the agent never sees a credential. */
const ENVIRONMENT_INPUT = {
  env: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Named environment from qa_environments (dev, qa, prod). Omit for the default base URL.",
    ),
  as: z
    .string()
    .min(1)
    .optional()
    .describe("Profile (account role) within env. Optional when the environment has one profile."),
};

function environmentOf(input: { env?: string | undefined; as?: string | undefined }) {
  return {
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.as !== undefined ? { as: input.as } : {}),
  };
}

export type QaMcpDeps = {
  service?: QaService;
};

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function ok(result: unknown) {
  return text(JSON.stringify({ ok: true, result }));
}

function failure(code: string, message: string, details?: Record<string, unknown>) {
  return text(
    JSON.stringify({
      ok: false,
      error: { code, message, ...(details !== undefined ? { details } : {}) },
    }),
  );
}

function guarded<T>(run: () => Promise<T> | T) {
  return async () => {
    try {
      return ok(await run());
    } catch (error) {
      if (error instanceof QaError) return failure(error.code, error.message, error.details);
      return failure("harness_error", error instanceof Error ? error.message : String(error));
    }
  };
}

/** Generation options shared by the API tools. */
const API_OPTIONS = {
  latency_ms: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Latency ceiling for each generated case, in ms. 0 leaves the check out."),
  max_invalid: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Most invalid-input cases generated per operation."),
  profiles: z
    .tuple([z.string().min(1), z.string().min(1)])
    .optional()
    .describe(
      "Two environment profiles [owner, other] for the authorization checks: the second must not reach what the first made.",
    ),
};

function apiOptionsOf(input: {
  latency_ms?: number | undefined;
  max_invalid?: number | undefined;
  profiles?: [string, string] | undefined;
}) {
  return {
    ...(input.latency_ms !== undefined ? { latencyMs: input.latency_ms } : {}),
    ...(input.max_invalid !== undefined ? { maxInvalid: input.max_invalid } : {}),
    ...(input.profiles !== undefined ? { profiles: input.profiles } : {}),
  };
}

function withoutEvents(result: CaseResult): Omit<CaseResult, "events"> {
  const copy = { ...result };
  delete copy.events;
  return copy;
}

function selectionOf(input: {
  cases?: string[] | undefined;
  suite?: string | undefined;
  tag?: string | undefined;
  changed?: boolean | undefined;
}): Selection {
  return {
    ...(input.cases !== undefined ? { ids: input.cases } : {}),
    ...(input.suite !== undefined ? { suite: input.suite } : {}),
    ...(input.tag !== undefined ? { tags: [input.tag] } : {}),
    ...(input.changed !== undefined ? { changed: input.changed } : {}),
  };
}

/**
 * The QA MCP server. It is separate from the site-map server so a coding
 * agent sees only the QA tools and pays only for them.
 */
export function createQaMcpServer(service: QaService, deps: QaMcpDeps = {}): McpServer {
  const qa = deps.service ?? service;
  const server = new McpServer({ name: "portolan-qa", version: "0.0.1" });

  server.registerTool(
    "qa_list",
    {
      description:
        "List test cases with status, suite, and tags. Capped; filter by suite, tag, or status.",
      inputSchema: {
        suite: z.string().min(1).optional(),
        tag: z.string().min(1).optional(),
        status: z.string().min(1).optional(),
      },
    },
    async ({ suite, tag, status }) =>
      guarded(() =>
        qa.list({
          ...(suite !== undefined ? { suite } : {}),
          ...(tag !== undefined ? { tag } : {}),
          ...(status !== undefined ? { status } : {}),
        }),
      )(),
  );

  server.registerTool(
    "qa_environments",
    {
      description:
        "List the configured environments, their profiles, whether each profile has a saved session, and whether writes are allowed. Never returns a credential or a session. A missing session is fixed by a person running the login command, not by you.",
      inputSchema: {},
    },
    async () => guarded(() => qa.environments())(),
  );

  server.registerTool(
    "qa_plan",
    {
      description:
        "Choose the cases affected by the current git diff. Returns ids, the files that matched, and any cases that are not verified.",
      inputSchema: {
        changed: z.boolean().optional(),
        max: z.number().int().min(1).max(500).optional(),
      },
    },
    async ({ changed, max }) =>
      guarded(() => {
        const selected = qa.select({
          changed: changed ?? true,
          ...(max !== undefined ? { max } : {}),
        });
        return {
          cases: selected.cases.map((item) => item.id),
          unverified: selected.unverified,
          ...(selected.plan !== undefined ? { plan: selected.plan } : {}),
        };
      })(),
  );

  server.registerTool(
    "qa_run",
    {
      description:
        "Run selected cases against the local app. Returns a run id and typed per-case results. Deterministic: no model is called.",
      inputSchema: {
        cases: z.array(z.string().min(1)).optional(),
        suite: z.string().min(1).optional(),
        tag: z.string().min(1).optional(),
        changed: z.boolean().optional(),
        repeat: z.number().int().min(1).max(10).optional(),
        allow_unverified: z.boolean().optional(),
        /** How long a step or check waits before failing; lower it while writing a case. */
        timeout_ms: z.number().int().min(100).max(120_000).optional(),
        ...ENVIRONMENT_INPUT,
      },
    },
    async (input) =>
      guarded(async () => {
        const result = await qa.run(selectionOf(input), {
          ...(input.timeout_ms !== undefined ? { timeoutMs: input.timeout_ms } : {}),
          ...environmentOf(input),
          ...(input.repeat !== undefined ? { repeat: input.repeat } : {}),
          ...(input.allow_unverified !== undefined
            ? { allowUnverified: input.allow_unverified }
            : {}),
          trigger: "mcp",
        });

        return {
          run_id: result.run_id,
          summary: result.summary,
          results: result.results.slice(0, MAX_RESULTS).map(withoutEvents),
          omitted: Math.max(0, result.results.length - MAX_RESULTS),
          // Matched cases that did not run: never silent.
          ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
        };
      })(),
  );

  server.registerTool(
    "qa_status",
    {
      description: "Read a run's status and summary by run id.",
      inputSchema: { run_id: z.string().min(1) },
    },
    async ({ run_id }) =>
      guarded(() => {
        const report = qa.getRun(run_id);
        if (report === undefined) throw new QaError("not_found", `no run "${run_id}"`);
        return {
          run: report.run,
          summary: report.summary,
          cases: report.cases.map((item) => ({
            case_id: item.case_id,
            status: item.status,
            attempt: item.attempt,
            fail_code: item.fail_code,
            fail_reason: item.fail_reason,
          })),
        };
      })(),
  );

  server.registerTool(
    "qa_result",
    {
      description:
        "Read one case result from a run, including expected vs actual and evidence paths.",
      inputSchema: {
        run_id: z.string().min(1),
        case_id: z.string().min(1).optional(),
      },
    },
    async ({ run_id, case_id }) =>
      guarded(() => {
        const report = qa.getRun(run_id);
        if (report === undefined) throw new QaError("not_found", `no run "${run_id}"`);

        const cases =
          case_id === undefined
            ? report.cases
            : report.cases.filter((item) => item.case_id === case_id);

        if (case_id !== undefined && cases.length === 0) {
          throw new QaError("not_found", `run "${run_id}" has no case "${case_id}"`);
        }

        return {
          cases,
          evidence: report.evidence.filter(
            (item) => case_id === undefined || item.case_id === case_id,
          ),
        };
      })(),
  );

  server.registerTool(
    "qa_case_read",
    {
      description: "Read one test case spec and its index status.",
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => guarded(() => qa.caseRead(id))(),
  );

  server.registerTool(
    "qa_case_write",
    {
      description:
        "Validate and write one test case. The case is always written as draft; call qa_verify to promote it.",
      inputSchema: { case: z.record(z.string(), z.unknown()) },
    },
    async ({ case: input }) =>
      guarded(() => {
        const spec = parseCase(input);
        return qa.caseWrite(spec);
      })(),
  );

  server.registerTool(
    "qa_verify",
    {
      description:
        "Replay cases on fresh sessions and promote a case to verified only when every run passes. This is the only path to verified.",
      inputSchema: {
        cases: z.array(z.string().min(1)).optional(),
        suite: z.string().min(1).optional(),
        tag: z.string().min(1).optional(),
        repeat: z.number().int().min(1).max(10).optional(),
        ...ENVIRONMENT_INPUT,
      },
    },
    async (input) =>
      guarded(() =>
        qa.verify(selectionOf(input), {
          ...environmentOf(input),
          ...(input.repeat !== undefined ? { repeat: input.repeat } : {}),
        }),
      )(),
  );

  server.registerTool(
    "qa_coverage",
    {
      description: "List routes covered by cases and the cases covering each route.",
      inputSchema: {},
    },
    async () => guarded(() => qa.coverage())(),
  );

  server.registerTool(
    "qa_report",
    {
      description: "Render a run as JSON, markdown, or JUnit XML.",
      inputSchema: {
        run_id: z.string().min(1),
        format: z.enum(["json", "md", "junit"]).optional(),
      },
    },
    async ({ run_id, format }) =>
      guarded(() => {
        const report = qa.getRun(run_id);
        if (report === undefined) throw new QaError("not_found", `no run "${run_id}"`);

        const results: CaseResult[] = report.cases.map((item) => ({
          case_id: item.case_id,
          status: item.status as CaseResult["status"],
          attempt: item.attempt,
          duration_ms: item.duration_ms ?? 0,
          ...(item.fail_code !== null
            ? { fail_code: item.fail_code as CaseResult["fail_code"] }
            : {}),
          ...(item.fail_reason !== null ? { fail_reason: item.fail_reason } : {}),
          ...(item.fail_step !== null ? { fail_step: item.fail_step } : {}),
          ...(item.evidence_dir !== null ? { evidence_dir: item.evidence_dir } : {}),
        }));

        const mode = format ?? "json";
        if (mode === "json") return report;
        if (mode === "junit") return renderJUnit({ runId: run_id, results });
        return renderMarkdown({ runId: run_id, results, summary: report.summary });
      })(),
  );

  server.registerTool(
    "qa_generate",
    {
      description:
        "Generate a draft case from an agent-authored spec (from_spec) or a recorded trace file (from_trace). Writes the case as draft; qa_verify promotes it.",
      inputSchema: {
        from_trace: z.string().min(1).optional(),
        from_spec: z.record(z.string(), z.unknown()).optional(),
        id: z.string().min(1).optional(),
        suite: z.string().min(1).optional(),
        title: z.string().min(1).optional(),
      },
    },
    async ({ from_trace, from_spec, id, suite, title }) =>
      guarded(() =>
        qa.generate(
          {
            ...(from_trace !== undefined ? { fromTracePath: from_trace } : {}),
            ...(from_spec !== undefined ? { fromSpec: from_spec } : {}),
          },
          {
            ...(id !== undefined ? { id } : {}),
            ...(suite !== undefined ? { suite } : {}),
            ...(title !== undefined ? { title } : {}),
          },
        ),
      )(),
  );

  server.registerTool(
    "qa_repair",
    {
      description:
        "Repair a case that failed on a moved or renamed target: replay to the failure, recover the locator by name similarity, rewrite the case as draft, and confirm with one run.",
      inputSchema: {
        case_id: z.string().min(1),
        from_run: z.string().min(1).optional(),
        ...ENVIRONMENT_INPUT,
      },
    },
    async ({ case_id, from_run, env, as }) =>
      guarded(() =>
        qa.repair({
          ...environmentOf({ env, as }),
          caseId: case_id,
          ...(from_run !== undefined ? { fromRun: from_run } : {}),
        }),
      )(),
  );

  server.registerTool(
    "qa_api_import",
    {
      description:
        "Point the project at an OpenAPI 3.0/3.1 spec (a file in the repo, or a URL, fetched once and saved) so its backend can be tested over HTTP, in any language. Set generate to also write the default suite as draft cases. Returns what could not be covered; that list is the to-do list.",
      inputSchema: {
        spec: z.string().min(1).describe("Path to the spec file, or an http(s) URL serving it."),
        generate: z.boolean().optional().describe("Also generate the draft suite."),
        ...API_OPTIONS,
      },
    },
    async ({ spec, generate, ...rest }) =>
      guarded(async () => {
        const imported = await apiInit(qa.config, { spec, confine: true });
        if (generate !== true) return imported;
        return { ...imported, generated: apiGenerate(qa.config, qa, apiOptionsOf(rest)) };
      })(),
  );

  server.registerTool(
    "qa_api_plan",
    {
      description:
        "Show what the default API suite would contain: cases per check, which write, which leave data behind, and what is uncovered and why. Writes nothing.",
      inputSchema: { ...API_OPTIONS },
    },
    async (input) => guarded(() => apiPlan(qa.config, apiOptionsOf(input)))(),
  );

  server.registerTool(
    "qa_api_generate",
    {
      description:
        "Write the default API suite as draft cases from the spec. A case someone edited is kept, never overwritten. qa_verify promotes a draft. With only_changed, only operations that changed in the spec are updated and new ones are listed. Use dry_run to preview.",
      inputSchema: {
        only_changed: z.boolean().optional(),
        prune: z.boolean().optional().describe("Delete cases whose operation left the spec."),
        dry_run: z.boolean().optional(),
        for_change: z
          .string()
          .optional()
          .describe(
            "A QA record id: generate only for the operations that change adds or changes, and leave the rest of the suite alone.",
          ),
        operations: z
          .array(z.string().min(1))
          .optional()
          .describe("Generate only for these operation ids."),
        ...API_OPTIONS,
      },
    },
    async ({ only_changed, prune, dry_run, for_change, operations, ...rest }) =>
      guarded(() => {
        const scope =
          for_change === undefined ? undefined : changeOperations(qa.config, for_change);
        const only = operations ?? scope;
        return apiGenerate(qa.config, qa, {
          ...apiOptionsOf(rest),
          ...(only !== undefined ? { operations: only } : {}),
          ...(only_changed !== undefined ? { onlyChanged: only_changed } : {}),
          ...(prune !== undefined ? { prune } : {}),
          ...(dry_run !== undefined ? { dryRun: dry_run } : {}),
        });
      })(),
  );

  server.registerTool(
    "qa_api_coverage",
    {
      description:
        "Operations by check class: which are generated, which are verified, which gaps and why, and how the spec has drifted since the cases were generated.",
      inputSchema: { ...API_OPTIONS },
    },
    async (input) => guarded(() => apiCoverage(qa.config, qa, apiOptionsOf(input)))(),
  );

  server.registerTool(
    "qa_change_start",
    {
      description:
        "Open a QA record for one change (a feature or fix). Records the base ref and the files the change touches. Then add acceptance criteria and design test conditions with qa_change_update. Use qa_change_status to see all records or one.",
      inputSchema: {
        title: z.string().trim().min(1).max(300).describe("What is being tested, in a few words."),
        id: z.string().optional().describe("Record id; defaults to a slug of the title."),
        base: z
          .string()
          .optional()
          .describe("Git ref the change is compared with; default is the configured base."),
        criteria: z
          .array(z.string().trim().min(1).max(2000))
          .max(30)
          .optional()
          .describe("Acceptance criteria stated by the user or the ticket. Ask if none exist."),
      },
    },
    async ({ title, id, base, criteria }) =>
      guarded(() => startChange(qa.config, { title, id, base, criteria }))(),
  );

  server.registerTool(
    "qa_change_update",
    {
      description:
        "Edit a QA record with small checked operations: criterion.add, risk.add, condition.add (technique + risk), condition.set (block or waive with a reason), check.run (a run id: links every case result to the conditions with the same operation and check class, in one call), check.case (a run id and case id, read from the store so the result cannot be claimed), check.manual (your own observation; it cannot prove a high-risk condition), finding.add, finding.set (fixed needs a passing check run after the fix), session.add (exploratory charter and notes), promote. Returns the new ids and the standing.",
      inputSchema: {
        id: z.string().min(1).describe("Record id."),
        ops: z.array(OpSchema).min(1).max(50),
      },
    },
    async ({ id, ops }) =>
      guarded(() =>
        updateChange(qa.config, id, ops, {
          lookupCase: caseLookup((run) => qa.getRun(run)),
          lookupRun: runLookup(
            (run) => qa.getRun(run),
            (caseId) => qa.caseRead(caseId).spec.tags,
          ),
        }),
      )(),
  );

  server.registerTool(
    "qa_change_design",
    {
      description:
        "Propose the test design for the API operations a change adds or changes, from the spec: per operation the techniques a tester would apply (equivalence, boundary, negative, authz, idempotency, state, plus OWASP API checks such as mass assignment and data exposure), each with a risk and the reason. It is a proposal: show it to the user first. With apply, the conditions are added to the record. Lists what the generated cases cannot cover; that is yours to test another way or waive.",
      inputSchema: {
        id: z.string().min(1).describe("Record id."),
        apply: z.boolean().optional().describe("Add the proposed conditions to the record."),
      },
    },
    async ({ id, apply }) =>
      guarded(() => designForChange(qa.config, id, apply === undefined ? {} : { apply }))(),
  );

  server.registerTool(
    "qa_tools",
    {
      description:
        "The external test tools an operator has declared (pytest, vitest, Playwright, Schemathesis...), what each does and whether it can write. Run one with qa_exec.",
      inputSchema: {},
    },
    async () => guarded(() => ({ tools: listTools(qa.config) }))(),
  );

  server.registerTool(
    "qa_exec",
    {
      description:
        "Run a declared external test tool by name and read its JUnit result: counts, the failing tests, a log tail. You never give a command line. A tool that can write runs only on an environment with writes on. A run with no tests is an error, not a pass. With record and conditions, the result is attached to the QA record as a check that covers those conditions.",
      inputSchema: {
        tool: z.string().min(1),
        env: z
          .string()
          .min(1)
          .optional()
          .describe("Named environment: gives the tool its base URL and gates writes."),
        record: z.string().optional().describe("QA record id to attach the result to."),
        conditions: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe("Condition ids this run proves; required with record."),
      },
    },
    async ({ tool, env, record, conditions }) =>
      guarded(async () => {
        const result = await runTool(qa.config, tool, env === undefined ? {} : { env });
        const status =
          record === undefined
            ? undefined
            : attachCheck(qa.config, record, {
                kind: "tool",
                ref: `tool:${result.tool}/${result.id}`,
                status: result.status,
                conditions: conditions ?? [],
                summary: result.summary,
              });
        return {
          ...result,
          next:
            result.status === "pass"
              ? [
                  "the result is recorded as evidence; qa_change_verdict shows where the change stands",
                ]
              : result.status === "fail"
                ? [
                    "read failures, decide app bug or test bug, and record a finding for a real defect",
                  ]
                : ["the run did not show anything: fix the tool or its command, then run again"],
          ...(status !== undefined ? { standing: status.verdict.state } : {}),
        };
      })(),
  );

  server.registerTool(
    "qa_import",
    {
      description:
        "Read a JUnit XML result file inside the project (from CI or a tool you ran yourself) and attach it to a QA record as a check covering the named conditions. The status comes from the file, and a file with no tests is an error.",
      inputSchema: {
        junit: z.string().min(1).describe("Path to the JUnit XML file, relative to the project."),
        record: z.string().min(1),
        conditions: z.array(z.string().min(1)).min(1).max(50),
      },
    },
    async ({ junit, record, conditions }) =>
      guarded(() => {
        const result = importJunit(qa.config, junit);
        const status = attachCheck(qa.config, record, {
          kind: "import",
          ref: `import:${junit}`,
          status: result.status,
          conditions,
          summary: result.summary,
        });
        return { ...result, standing: status.verdict.state, next: status.next };
      })(),
  );

  server.registerTool(
    "qa_change_status",
    {
      description:
        "Where a QA record stands: each condition's state (passing, failing, not run, manual only, waived...), open findings, the verdict it would get now, and what to do next. Without an id, lists the records.",
      inputSchema: { id: z.string().optional() },
    },
    async ({ id }) =>
      guarded(() =>
        id === undefined ? { records: changeList(qa.config) } : statusChange(qa.config, id),
      )(),
  );

  server.registerTool(
    "qa_change_verdict",
    {
      description:
        "The verdict, computed from the exit criteria: every criterion met, every high-risk condition run and passing, no open critical or high finding, no unexplained failure. You cannot choose it. It returns what is missing. Set finish to store it on the record; editing the record afterwards makes it stale.",
      inputSchema: { id: z.string().min(1), finish: z.boolean().optional() },
    },
    async ({ id, finish }) =>
      guarded(() => verdictChange(qa.config, id, finish === undefined ? {} : { finish }))(),
  );

  server.registerTool(
    "qa_change_record",
    {
      description:
        "The QA record as Markdown: scope, criteria, risks, conditions with results, checks, findings, sessions and the verdict. Paste it in the pull request. The same text is saved beside the record.",
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => guarded(() => ({ markdown: changeMarkdown(qa.config, id) }))(),
  );

  return server;
}

/** Connect a QA MCP server to stdio. Used by `portolan qa mcp`. */
export async function startQaMcpServer(service: QaService): Promise<McpServer> {
  const server = createQaMcpServer(service);
  await server.connect(new StdioServerTransport());
  return server;
}
