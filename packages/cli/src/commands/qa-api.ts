import {
  type ApiCoverage,
  type ApiGenerateReport,
  type ApiPlan,
  apiCoverage,
  apiGenerate,
  apiInit,
  apiPlan,
  change,
  type QaConfig,
  type QaService,
} from "@abubakarsiddiik/qa";

import { booleanFlag, numberFlag, type parseArgs, stringFlag } from "../args.js";

export const QA_API_USAGE = `portolan qa api <command> [options]

Test any backend from its OpenAPI spec. No browser, no model, any language.

Commands:
  init --spec FILE|URL   point the project at an OpenAPI 3.0/3.1 document
                         (a URL is fetched once and saved next to the cases)
  plan                   show the suite it would generate, and what it cannot cover
  generate               write the suite as draft cases (never overwrites an edited case)
  sync                   after the spec changes: update the cases for changed operations
  coverage               operations x checks: covered, verified, or why not

Options: --latency-ms N (0 turns the latency check off), --max-invalid N,
         --profiles A,B (two environment profiles: checks that B cannot reach what A made),
         --prune (generate: remove stale untouched cases), --dry-run, --json,
         --for-change ID | --operations a,b (generate only for what a change touches)
Then:    portolan qa verify --suite api --env NAME --as PROFILE
`;

type Context = {
  config: QaConfig;
  service: QaService;
  out: (line: string) => void;
  err: (line: string) => void;
  json: boolean;
};

/** `qa api <sub>`. `init` runs earlier, because it must work before any config exists. */
export async function runQaApi(
  args: ReturnType<typeof parseArgs>,
  context: Context,
): Promise<number> {
  const [sub] = args.positional;
  const { config, service, out, err, json } = context;

  const latency = numberFlag(args, "latency-ms");
  const maxInvalid = numberFlag(args, "max-invalid");
  const profilesFlag = stringFlag(args, "profiles");
  const profiles = profilesFlag?.split(",").map((name) => name.trim());
  if (profiles !== undefined && (profiles.length !== 2 || profiles.some((name) => name === ""))) {
    err("--profiles takes two profile names: --profiles admin,other");
    return 2;
  }

  const options = {
    ...(latency !== undefined ? { latencyMs: latency } : {}),
    ...(maxInvalid !== undefined ? { maxInvalid } : {}),
    ...(profiles !== undefined ? { profiles: [profiles[0], profiles[1]] as [string, string] } : {}),
  };

  switch (sub) {
    case "init": {
      const spec = stringFlag(args, "spec") ?? args.positional[1];
      if (spec === undefined) {
        err("usage: portolan qa api init --spec <openapi file or url>");
        return 2;
      }

      const result = await apiInit(config, { spec });
      if (json) {
        out(JSON.stringify(result, null, 2));
        return 0;
      }

      out(
        `${result.title} (OpenAPI ${result.openapi}): ${result.operations} operations from ${result.spec}`,
      );
      for (const skipped of result.skipped) {
        out(`  not testable: ${skipped.method} ${skipped.path} (${skipped.reason})`);
      }
      if (result.servers.length > 0) {
        out(`  the spec lists servers: ${result.servers.join(", ")}`);
        out(
          "  qa runs against qa.baseUrl or an environment you name, never a server from the spec",
        );
      }
      for (const next of result.next) out(`  next: portolan ${next}`);
      return 0;
    }

    case "plan": {
      const plan = apiPlan(config, options);
      out(json ? JSON.stringify(plan, null, 2) : renderPlan(plan));
      return 0;
    }

    case "generate":
    case "sync": {
      const forChange = stringFlag(args, "for-change");
      const named = stringFlag(args, "operations")
        ?.split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
      const only =
        named ?? (forChange === undefined ? undefined : change.changeOperations(config, forChange));
      const report = apiGenerate(config, service, {
        ...options,
        ...(only !== undefined ? { operations: only } : {}),
        onlyChanged: sub === "sync",
        prune: booleanFlag(args, "prune"),
        dryRun: booleanFlag(args, "dry-run"),
      });
      out(
        json
          ? JSON.stringify(report, null, 2)
          : renderGenerate(report, booleanFlag(args, "dry-run")),
      );
      return 0;
    }

    case "coverage": {
      const coverage = apiCoverage(config, service, options);
      out(json ? JSON.stringify(coverage, null, 2) : renderCoverage(coverage));
      // A gap is information, not a failure: gate on `qa verify` for that.
      return 0;
    }

    default:
      err(sub === undefined ? QA_API_USAGE : `unknown qa api command "${sub}"\n${QA_API_USAGE}`);
      return 2;
  }
}

function renderPlan(plan: ApiPlan): string {
  const lines = [
    `${plan.spec}: ${plan.operations} operations -> ${plan.cases} cases`,
    ...Object.entries(plan.by_check).map(([check, count]) => `  ${check.padEnd(8)} ${count}`),
    `  ${plan.writes} case(s) send a write request: run them against an environment with writes on`,
  ];

  if (plan.without_cleanup.length > 0) {
    lines.push(
      `  ${plan.without_cleanup.length} write case(s) have no cleanup and leave data behind each run:`,
      ...plan.without_cleanup.slice(0, 10).map((id) => `    ${id}`),
    );
  }

  if (plan.uncovered.length > 0) {
    lines.push("", "not covered (never silently skipped):");
    for (const item of plan.uncovered) {
      lines.push(`  ${item.method} ${item.path}  ${item.check}: ${item.reason}`);
    }
  }
  return lines.join("\n");
}

function renderGenerate(report: ApiGenerateReport, dryRun: boolean): string {
  const verb = dryRun ? "would " : "";
  const lines = [
    `${verb}write ${report.written.length}, ${verb}update ${report.updated.length}, unchanged ${report.unchanged.length}, kept ${report.kept.length}, stale ${report.stale.length}${report.pruned.length > 0 ? `, pruned ${report.pruned.length}` : ""}`,
  ];
  const { added, changed, removed } = report.operations;
  if (added.length + changed.length + removed.length > 0) {
    lines.push(
      `operations: ${added.length} new, ${changed.length} changed, ${removed.length} removed`,
    );
    for (const id of changed) lines.push(`  changed  ${id}`);
    for (const id of added) lines.push(`  new      ${id}`);
    for (const id of removed) lines.push(`  removed  ${id}`);
  }
  for (const id of report.kept) lines.push(`  kept (edited by hand)  ${id}`);
  for (const next of report.next) lines.push(`next: ${next}`);
  return lines.join("\n");
}

function renderCoverage(coverage: ApiCoverage): string {
  const checks = [...new Set(coverage.rows.flatMap((row) => Object.keys(row.checks)))];
  const cell = (value: ApiCoverage["rows"][number]["checks"][string] | undefined): string => {
    if (value === undefined || value.state === "n/a") return "-";
    if (value.state === "uncovered") return "GAP";
    return value.verified === value.cases
      ? `ok ${value.cases}`
      : `draft ${value.verified}/${value.cases}`;
  };

  const lines = [
    ["operation".padEnd(34), ...checks.map((check) => check.padEnd(10))].join(" "),
    ...coverage.rows.map((row) =>
      [
        `${row.method} ${row.path}`.slice(0, 33).padEnd(34),
        ...checks.map((check) => cell(row.checks[check]).padEnd(10)),
      ].join(" "),
    ),
    "",
    `${coverage.summary.covered}/${coverage.summary.cells} checks covered, ${coverage.summary.verified} verified; ${coverage.summary.fully_covered}/${coverage.summary.operations} operations fully covered`,
  ];

  for (const row of coverage.rows) {
    for (const [check, value] of Object.entries(row.checks)) {
      if (value.state === "uncovered")
        lines.push(`  GAP ${row.method} ${row.path} ${check}: ${value.reason}`);
    }
  }

  const { added, changed, removed } = coverage.drift;
  if (added.length + changed.length + removed.length > 0) {
    lines.push(
      `spec drift: ${added.length} new, ${changed.length} changed, ${removed.length} removed (qa api sync)`,
    );
  }
  return lines.join("\n");
}
