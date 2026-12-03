import { CHECK_CLASSES, type Derived, type DeriveOptions, deriveCases } from "./derive.js";
import { type Chain, deriveStateful } from "./lifecycle.js";
import type { ApiSpec } from "./openapi.js";

const CASE_ID = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

export type Suite = Derived & {
  /** The resources the stateful checks follow. */
  chains: Chain[];
};

/**
 * The whole default suite for a spec: the checks that need no resource, then the
 * ones that create and follow one. A gap the stateful checks close is removed
 * from the list, so what remains is only what is really not covered.
 */
export function deriveSuite(spec: ApiSpec, options: DeriveOptions): Suite {
  const base = deriveCases(spec, options);
  const stateful = deriveStateful(spec, options);

  const closed = new Set(stateful.covers.map((item) => `${item.operation}:${item.check}`));
  const uncovered = [
    ...base.uncovered.filter((item) => !closed.has(`${item.operation}:${item.check}`)),
    ...stateful.uncovered,
  ];

  // An id that cannot be a file path, or one two operations both produce, would otherwise
  // crash the write halfway or drop a case unseen. Say so instead.
  const ids = new Set<string>();
  const cases = [...base.cases, ...stateful.cases].filter((item) => {
    const operation = item.openapi?.operation_id ?? item.id;
    const found = spec.operations.find((op) => op.id === operation);
    const note = (reason: string): void => {
      uncovered.push({
        operation,
        method: found?.method ?? "",
        path: found?.path ?? "",
        check:
          item.tags.find((tag) => (CHECK_CLASSES as readonly string[]).includes(tag)) ?? "case",
        reason,
      });
    };
    if (item.id.length > 200 || !CASE_ID.test(item.id)) {
      note(`the case id ${item.id} is not a usable file path; rename the operationId`);
      return false;
    }
    if (ids.has(item.id)) {
      note(`the case id ${item.id} is also produced by another operation; rename an operationId`);
      return false;
    }
    ids.add(item.id);
    return true;
  });

  return { cases, uncovered, chains: stateful.chains };
}
