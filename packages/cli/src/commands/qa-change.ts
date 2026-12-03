import { readFileSync, writeFileSync } from "node:fs";

import { change, type QaConfig, QaError, type QaService } from "@abubakarsiddiik/qa";

import { booleanFlag, listFlag, type parseArgs, stringFlag } from "../args.js";

export const QA_CHANGE_USAGE = `portolan qa change <command> [options]

Test one change (a feature or a fix) like a QA engineer and keep a record of it.
The record is .portolan/qa/records/<id>.json with a Markdown summary beside it.
An agent drives this through the qa_change_* MCP tools; these commands mirror them.

Commands:
  start "<title>"        open a record (--criterion TEXT, repeatable; --id ID; --base REF)
  list                   the records
  status <id>            every condition's state, open findings, the verdict it would get
  design <id>            propose the test design for the operations the change touches
                         (--apply adds it to the record)
  update <id> --ops FILE apply edits from a JSON array of operations (see qa_change_update)
  verdict <id>           the verdict from the exit criteria (--finish stores it on the record)
  record <id>            the record as Markdown (--out FILE to write it)
  tools                  the external test tools declared under qa.tools
  exec <tool> --record ID --conditions c1,c2
                         run a declared tool (--env NAME) and attach its JUnit result
  import <junit> --record ID --conditions c1,c2
                         attach a JUnit file from CI (a path inside the project)

The verdict is computed, never chosen: every criterion met, every high-risk condition
run and passing, no open critical or high finding, no unexplained failure.
`;

type Context = {
  config: QaConfig;
  service: QaService;
  out: (line: string) => void;
  err: (line: string) => void;
  json: boolean;
};

export async function runQaChange(
  args: ReturnType<typeof parseArgs>,
  context: Context,
): Promise<number> {
  const [sub, target] = args.positional;
  const { config, service, out, err, json } = context;

  const show = (value: unknown, text: () => string): number => {
    out(json ? JSON.stringify(value, null, 2) : text());
    return 0;
  };

  try {
    switch (sub) {
      case "start": {
        if (target === undefined) {
          err('usage: portolan qa change start "<title>" [--criterion TEXT]...');
          return 2;
        }
        const base = stringFlag(args, "base");
        const id = stringFlag(args, "id");
        const result = change.startChange(config, {
          title: target,
          criteria: listFlag(args, "criterion"),
          ...(base !== undefined ? { base } : {}),
          ...(id !== undefined ? { id } : {}),
        });
        return show(result, () =>
          [
            `opened ${result.record.id} (${result.record.scope.files.length} changed files)`,
            ...result.next.map((line) => `next: ${line}`),
          ].join("\n"),
        );
      }

      case "list": {
        const records = change.changeList(config);
        return show({ records }, () =>
          records.length === 0
            ? "no QA records"
            : records
                .map((item) => `${(item.verdict ?? "open").padEnd(11)} ${item.id}  ${item.title}`)
                .join("\n"),
        );
      }

      case "status": {
        if (target === undefined) {
          err("usage: portolan qa change status <id>");
          return 2;
        }
        const status = change.statusChange(config, target);
        return show(status, () =>
          [
            `${status.id}: ${status.verdict.state}${status.issued?.stale ? " (issued verdict is stale)" : ""}`,
            ...status.conditions.map(
              (item) => `  ${item.state.padEnd(11)} ${item.id} [${item.risk}] ${item.statement}`,
            ),
            ...status.next.map((line) => `next: ${line}`),
          ].join("\n"),
        );
      }

      case "design": {
        if (target === undefined) {
          err("usage: portolan qa change design <id> [--apply]");
          return 2;
        }
        const result = change.designForChange(
          config,
          target,
          booleanFlag(args, "apply") ? { apply: true } : {},
        );
        return show(result, () =>
          [
            ...result.proposed.map(
              (item) => `  ${item.risk.padEnd(8)} ${item.technique.padEnd(14)} ${item.statement}`,
            ),
            ...result.uncovered.map(
              (item) => `  not covered: ${item.operation} ${item.check}: ${item.reason}`,
            ),
            ...result.next.map((line) => `next: ${line}`),
          ].join("\n"),
        );
      }

      case "update": {
        const file = stringFlag(args, "ops");
        if (target === undefined || file === undefined) {
          err("usage: portolan qa change update <id> --ops FILE");
          return 2;
        }
        const parsed = change.OpSchema.array().safeParse(JSON.parse(readFileSync(file, "utf8")));
        if (!parsed.success) {
          err(
            `${file}: ${parsed.error.issues[0]?.path.join(".") ?? ""}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
          );
          return 2;
        }
        const result = change.updateChange(config, target, parsed.data, {
          lookupCase: change.caseLookup((run) => service.getRun(run)),
          lookupRun: change.runLookup(
            (run) => service.getRun(run),
            (caseId) => service.caseRead(caseId).spec.tags,
          ),
          by: "user",
        });
        return show(
          result,
          () =>
            `updated ${target}: created ${result.created.join(", ") || "nothing"}; now ${result.status.verdict.state}`,
        );
      }

      case "verdict": {
        if (target === undefined) {
          err("usage: portolan qa change verdict <id> [--finish]");
          return 2;
        }
        const result = change.verdictChange(
          config,
          target,
          booleanFlag(args, "finish") ? { finish: true } : {},
        );
        out(
          json
            ? JSON.stringify(result, null, 2)
            : [
                `${result.verdict.state}${result.issued ? " (stored)" : ""}`,
                ...result.verdict.reasons.map((line) => `  ${line}`),
                ...result.next.map((line) => `next: ${line}`),
              ].join("\n"),
        );
        // Anything but a pass is a non-zero exit, so CI can gate on it.
        return result.verdict.state === "pass" ? 0 : 1;
      }

      case "record": {
        if (target === undefined) {
          err("usage: portolan qa change record <id> [--out FILE]");
          return 2;
        }
        const markdown = change.changeMarkdown(config, target);
        const outFile = stringFlag(args, "out");
        if (outFile !== undefined) {
          writeFileSync(outFile, markdown, "utf8");
          out(`wrote ${outFile}`);
        } else {
          out(markdown);
        }
        return 0;
      }

      case "tools": {
        const tools = change.listTools(config);
        return show(tools, () =>
          tools.length === 0
            ? "no tools declared: add them under qa.tools in .portolan/config.json"
            : tools
                .map(
                  (tool) =>
                    `${tool.name}${tool.writes ? " (writes)" : ""}  ${tool.description ?? ""}`,
                )
                .join("\n"),
        );
      }

      case "exec":
      case "import": {
        const record = stringFlag(args, "record");
        const conditions = (stringFlag(args, "conditions") ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item !== "");
        if (target === undefined) {
          err(
            `usage: portolan qa change ${sub} <${sub === "exec" ? "tool" : "junit file"}> [--record ID --conditions c1,c2]`,
          );
          return 2;
        }
        if (record !== undefined && conditions.length === 0) {
          err("name the conditions this result proves with --conditions c1,c2");
          return 2;
        }
        const env = stringFlag(args, "env");
        const result =
          sub === "exec"
            ? await change.runTool(config, target, env === undefined ? {} : { env })
            : change.importJunit(config, target);
        const status =
          record === undefined
            ? undefined
            : change.attachCheck(config, record, {
                kind: sub === "exec" ? "tool" : "import",
                ref:
                  sub === "exec"
                    ? `tool:${target}/${(result as { id: string }).id}`
                    : `import:${target}`,
                status: result.status,
                conditions,
                summary: result.summary,
              });
        out(
          json
            ? JSON.stringify(
                { ...result, ...(status ? { standing: status.verdict.state } : {}) },
                null,
                2,
              )
            : [
                `${result.status}: ${result.summary}`,
                ...(status ? [`the record now stands at ${status.verdict.state}`] : []),
              ].join("\n"),
        );
        return result.status === "pass" ? 0 : 1;
      }

      default:
        out(QA_CHANGE_USAGE);
        return sub === undefined ? 2 : 0;
    }
  } catch (error) {
    if (error instanceof QaError) {
      err(`${error.code}: ${error.message}`);
      for (const line of (error.details?.next as string[] | undefined) ?? []) err(`next: ${line}`);
      return 1;
    }
    throw error;
  }
}
