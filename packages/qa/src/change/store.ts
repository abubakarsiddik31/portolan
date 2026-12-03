import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { QaConfig } from "../config.js";
import { QaError } from "../errors.js";
import { renderRecord } from "./render.js";
import { type QaRecord, RecordSchema } from "./types.js";

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Records live beside the cases: `.portolan/qa/records` (or `qa/records` for a legacy layout). */
export function recordsDir(config: QaConfig): string {
  return join(dirname(config.cases), "records");
}

export function recordPath(config: QaConfig, id: string): string {
  if (!ID.test(id)) {
    throw new QaError(
      "invalid_request",
      `"${id}" is not a valid record id (lower-case letters, digits, dashes)`,
    );
  }
  return join(recordsDir(config), `${id}.json`);
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "change";
}

export function readRecord(config: QaConfig, id: string): QaRecord {
  const file = recordPath(config, id);
  if (!existsSync(file)) {
    throw new QaError("not_found", `no QA record "${id}"`, {
      next: ["qa_change_start creates one"],
      records: listRecords(config).map((item) => item.id),
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new QaError(
      "spec_error",
      `${file} is not valid JSON: ${(error as Error).message.split("\n")[0]}`,
    );
  }
  const parsed = RecordSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new QaError(
      "spec_error",
      `${file}: ${issue?.path.join(".") ?? "record"}: ${issue?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}

/** Write the record and its Markdown summary. Each is written whole, then renamed into place. */
export function writeRecord(config: QaConfig, record: QaRecord): string {
  const file = recordPath(config, record.id);
  const parsed = RecordSchema.parse(record);
  mkdirSync(dirname(file), { recursive: true });
  atomic(file, `${JSON.stringify(parsed, null, 2)}\n`);
  atomic(file.replace(/\.json$/, ".md"), renderRecord(parsed));
  return file;
}

export function listRecords(
  config: QaConfig,
): Array<{ id: string; title: string; verdict?: string; updated: string }> {
  const dir = recordsDir(config);
  if (!existsSync(dir)) return [];
  const found: Array<{ id: string; title: string; verdict?: string; updated: string }> = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = readRecord(config, name.slice(0, -5));
      found.push({
        id: record.id,
        title: record.title,
        updated: record.updated,
        ...(record.verdict !== undefined ? { verdict: record.verdict.state } : {}),
      });
    } catch {
      // A broken record is reported when it is opened; listing the rest still works.
    }
  }
  return found;
}

function atomic(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, file);
}
