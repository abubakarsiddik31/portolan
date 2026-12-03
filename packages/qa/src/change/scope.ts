import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { loadOpenApi } from "../api/openapi.js";
import { readApiState } from "../api/project.js";
import type { QaConfig } from "../config.js";

export type OperationDiff = {
  source: "git" | "state";
  added: string[];
  changed: string[];
  removed: string[];
};

/**
 * Which API operations a change adds, changes or removes, from the spec and not from the
 * code, so it holds for a backend in any language.
 *
 * The baseline is the spec as committed at `base` when it is tracked there. Otherwise
 * (a spec downloaded from a running server, or one added by this change) it is what
 * `qa api generate` last saw, the same drift `qa api sync` reports. Undefined when the
 * project has no spec set up.
 */
export function operationDiff(config: QaConfig, base: string): OperationDiff | undefined {
  const state = readApiState(config);
  if (state === undefined) return undefined;

  const current = loadOpenApi(resolve(config.root, state.spec));
  const now = new Map(current.operations.map((op) => [op.id, op.sha]));

  const baseline = shaAtBase(config.root, base, state.spec);
  const before = baseline ?? new Map(Object.entries(state.operations));

  return {
    source: baseline === undefined ? "state" : "git",
    added: [...now.keys()].filter((id) => !before.has(id)).sort(),
    changed: [...now.keys()]
      .filter((id) => before.has(id) && before.get(id) !== now.get(id))
      .sort(),
    removed: [...before.keys()].filter((id) => !now.has(id)).sort(),
  };
}

/** The spec's operations as committed at `base`, or undefined if that cannot be read. */
function shaAtBase(root: string, base: string, spec: string): Map<string, string> | undefined {
  let text: string;
  try {
    text = execFileSync("git", ["show", `${base}:./${spec}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }

  const dir = mkdtempSync(join(tmpdir(), "portolan-spec-base-"));
  try {
    const file = join(dir, basename(spec));
    writeFileSync(file, text, "utf8");
    // A spec that points at other files cannot be read from one extracted copy; fall back.
    return new Map(loadOpenApi(file).operations.map((op) => [op.id, op.sha]));
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
