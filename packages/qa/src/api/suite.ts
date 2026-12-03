import { type Derived, type DeriveOptions, deriveCases } from "./derive.js";
import { type Chain, deriveStateful } from "./lifecycle.js";
import type { ApiSpec } from "./openapi.js";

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

  const ids = new Set<string>();
  const cases = [...base.cases, ...stateful.cases].filter((item) => {
    if (ids.has(item.id)) return false;
    ids.add(item.id);
    return true;
  });

  return { cases, uncovered, chains: stateful.chains };
}
