import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DESTRUCTIVE_LABEL, nameFitsTemplate, templateRegex } from "@abubakarsiddiik/protocol";
import { type PolicyRule, ruleMatchesLabel, ruleReason } from "@abubakarsiddiik/substrate";
import type { DomDiscovery } from "./dom.js";
import { slug } from "./draft.js";
import type {
  Capability,
  CapabilityCoverage,
  CapabilityLedger,
  CapabilityStatus,
  OpProposal,
  SurfaceAction,
} from "./types.js";

export const CAPABILITIES_FILE = "capabilities.json";

/**
 * Shipped exclusion rules, matched on a control's label. A site's own
 * `policies/<site>.json` rules are added to these. A notifications bell or a
 * suggested question ending in "?" are ordinary controls and are not listed.
 */
export const DEFAULT_RULES: PolicyRule[] = [
  {
    category: "session",
    // `[icon: power]` is how discovery names an icon-only control.
    label: "\\b(sign out|log ?out|logout)\\b|^\\[icon: .*\\b(power|sign ?out)\\b",
    reason: "ends the session",
  },
  {
    category: "destructive",
    // delete, remove, destroy, revoke, discard, clear, reset, purge, erase, wipe
    label: `${DESTRUCTIVE_LABEL}|^\\[icon: .*\\b(trash|bin|eraser)\\b`,
    reason: "removes data",
  },
  {
    category: "billing",
    label: "\\b(upgrade|purchase|buy|billing|payment|checkout|subscribe)\\b",
    reason: "changes what the account pays",
  },
  {
    category: "layout",
    label: "\\btoggle (sidebar|menu|navigation)\\b",
    reason: "page chrome",
  },
  {
    category: "layout",
    label: "^(menu|close|dismiss)$|^\\[icon: (menu|close|x|dismiss|hamburger)\\]$",
    reason: "page chrome",
  },
  { category: "layout", label: "^\\d+$", reason: "a page or row number" },
  { category: "layout", label: "^(USD|BDT|EUR|GBP|CAD|AUD)$", reason: "a currency label" },
];

/**
 * The policy rule category for a control that is disabled on purpose (`Prev`
 * on the first page, `Send` before anything is typed). Such a rule applies only
 * while the control is disabled: it is then `excluded` with this category, not
 * `unavailable`, and an enabled control of the same name stays actionable.
 */
export const DISABLED_BY_DESIGN = "disabled_by_design";

export type BuildCapabilitiesInput = {
  site: string;
  /** The live surface from the last discovery, when there was one. */
  discovery?: DomDiscovery;
  /** Every candidate op, from any source. */
  proposals: OpProposal[];
  /** The previous ledger; code/manual entries survive and vanished live ones go stale. */
  previous?: CapabilityLedger;
  /** Extra label patterns (`--exclude`), recorded under the category `manual`. */
  exclude?: string[];
  /** The site policy's rules, added to {@link DEFAULT_RULES}. */
  rules?: PolicyRule[];
  /** Collapse a layout control seen on many pages into one capability. Default true. */
  dedupe?: boolean;
  /** Proposals that failed or skipped verification, by op name, with the reason. */
  unverified?: Map<string, string>;
  /** Ops that passed verification in this run, for `last_verified`. */
  verified?: Set<string>;
  now?: string;
};

/**
 * Reconcile the observed surface with the draft ops.
 *
 * A capability is `mapped` only when a proposal covers the same trigger, so a
 * page-level read op never silently counts as a button or a form. Anything the
 * live app shows but the map does not cover is `missing`; destructive actions
 * are `excluded` with a reason. A proposal named in `unverified` covers nothing:
 * its trigger is `missing` and the verification failure is the reason.
 */
export function buildCapabilities(input: BuildCapabilitiesInput): CapabilityLedger {
  const rules: PolicyRule[] = [
    ...DEFAULT_RULES,
    ...(input.rules ?? []),
    ...(input.exclude ?? []).map((label) => ({ category: "manual", label })),
  ];
  const exclude = rules.filter((rule) => rule.category !== DISABLED_BY_DESIGN);
  const byDesign = rules.filter((rule) => rule.category === DISABLED_BY_DESIGN);
  const previous = new Map((input.previous?.capabilities ?? []).map((item) => [item.id, item]));
  const next = new Map<string, Capability>();
  const unverified = input.unverified ?? new Map<string, string>();
  const superseded = new Set<string>();
  const now = input.now ?? new Date().toISOString();

  // A missing entry becomes mapped once a verified op covers it, whoever
  // added it. A decision such as excluded is never overridden.
  const upgraded = (item: Capability): Capability => {
    if (item.status !== "missing") return item;
    const proposal = input.proposals.find(
      (candidate) =>
        !unverified.has(candidate.op.name) &&
        covers(
          {
            page: item.page,
            kind: item.trigger.kind,
            name: item.trigger.name,
            ...(item.trigger.target !== undefined ? { target: item.trigger.target } : {}),
          },
          candidate,
        ),
    );
    if (proposal === undefined) return item;
    const { reason: _gap, ...rest } = item;
    return { ...rest, status: "mapped", op: proposal.op.name };
  };

  if (input.discovery !== undefined) {
    const seen = new Set<string>();

    const grouped = groupGlobals(input.discovery.surface, input.dedupe !== false);
    // The per-page entries an earlier ledger held for a control that is now
    // global are superseded, not removed.
    for (const id of grouped.superseded) superseded.add(id);

    for (const action of grouped.actions) {
      const id = uniqueCapabilityId(action, seen);
      const previousItem = previous.get(id);

      // A human or agent decision recorded as `manual` outlives rediscovery.
      if (previousItem?.source === "manual") {
        next.set(id, upgraded(previousItem));
        continue;
      }

      const covering = input.proposals.filter((candidate) => covers(action, candidate));
      const proposal = covering.find((candidate) => !unverified.has(candidate.op.name));
      const failed = covering.find((candidate) => unverified.has(candidate.op.name));
      const excludedBy = exclude.find((rule) => ruleMatchesLabel(rule, action.name));

      let status: CapabilityStatus = "missing";
      let reason: string | undefined;
      let precondition: string | undefined;
      let category: string | undefined;

      if (proposal !== undefined) {
        status = "mapped";
      } else if (failed !== undefined) {
        reason = unverified.get(failed.op.name);
        // An op that used to work and now fails on a page that changed is
        // stale; a control that never had a working op is just missing.
        if (previousItem?.status === "mapped") status = "stale";
      } else if (excludedBy !== undefined) {
        status = "excluded";
        reason = `${ruleReason(excludedBy)}; record it manually if it is safe`;
        category = excludedBy.category;
      } else if (action.disabled === true) {
        const intended = byDesign.find((rule) => ruleMatchesLabel(rule, action.name));
        if (intended !== undefined) {
          status = "excluded";
          reason = `disabled by design${intended.reason !== undefined ? `: ${intended.reason}` : ""}`;
          category = DISABLED_BY_DESIGN;
        } else {
          status = "unavailable";
          precondition = `disabled on ${action.page} in this data`;
        }
      } else if (previousItem?.status === "excluded" && previousItem.category === "write") {
        // record --gaps saw it send a write; that stands until it is opted in.
        status = "excluded";
        reason = previousItem.reason;
        category = "write";
      }

      next.set(id, {
        id,
        page: action.page,
        trigger: {
          kind: action.kind,
          name: action.name,
          ...(action.target !== undefined ? { target: action.target } : {}),
        },
        status,
        source: "live",
        ...(proposal !== undefined ? { op: proposal.op.name } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(precondition !== undefined ? { precondition } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(action.pages !== undefined ? { pages: action.pages } : {}),
        ...(action.sample !== undefined ? { sample: action.sample } : {}),
        ...(action.context !== undefined ? { context: action.context } : {}),
        last_seen: now,
        ...lastVerified(
          proposal !== undefined && input.verified?.has(proposal.op.name) === true
            ? now
            : previousItem?.last_verified,
        ),
        ...(status === "stale" ? { stale_since: previousItem?.stale_since ?? now } : {}),
      });
    }
  }

  for (const [id, item] of previous) {
    if (next.has(id) || superseded.has(id)) continue;

    if (item.source !== "live") {
      next.set(id, upgraded(item));
      continue;
    }

    // Only a crawl that reached the page can say the control is gone. A run
    // with no crawl, or one that started elsewhere, observed nothing about it,
    // so the old entry stands, upgraded when a verified op now covers it.
    const crawled = input.discovery?.pages?.includes(item.page) === true;
    if (!crawled) {
      next.set(id, upgraded(item));
      continue;
    }

    next.set(id, {
      ...item,
      status: "removed",
      reason: "not seen on its page in this run; the map keeps the old op",
      stale_since: item.stale_since ?? now,
    });
  }

  const capabilities = [...next.values()].sort(
    (a, b) => a.page.localeCompare(b.page) || a.trigger.name.localeCompare(b.trigger.name),
  );

  return {
    schema: 1,
    site: input.site,
    generated_at: input.now ?? new Date().toISOString(),
    capabilities,
  };
}

export function coverageOf(ledger: CapabilityLedger): CapabilityCoverage {
  const counts = { mapped: 0, missing: 0, excluded: 0, stale: 0, unavailable: 0, removed: 0 };
  for (const item of ledger.capabilities) counts[item.status] += 1;

  const total = ledger.capabilities.length;
  const denominator = counts.mapped + counts.missing;
  const ratio = denominator === 0 ? 1 : counts.mapped / denominator;

  return { total, ...counts, ratio };
}

/** Controls that exist but could not be used with the data the crawl saw. */
export function unavailableOf(ledger: CapabilityLedger): Capability[] {
  return ledger.capabilities.filter((item) => item.status === "unavailable");
}

/**
 * Entries no crawl has seen within `maxAgeMs`, or ever. A partial crawl leaves
 * the rest of the map untouched, so this is how to find what to re-check.
 */
export function agedOf(ledger: CapabilityLedger, maxAgeMs: number, now = Date.now()): Capability[] {
  return ledger.capabilities.filter((item) => {
    if (item.status === "excluded") return false;
    const seen = item.last_seen === undefined ? Number.NaN : Date.parse(item.last_seen);
    return Number.isNaN(seen) || now - seen > maxAgeMs;
  });
}

function lastVerified(at: string | undefined): { last_verified?: string } {
  return at === undefined ? {} : { last_verified: at };
}

export function gapsOf(ledger: CapabilityLedger): Capability[] {
  return ledger.capabilities.filter(
    (item) => item.status === "missing" || item.status === "stale" || item.status === "removed",
  );
}

export function formatCoverage(coverage: CapabilityCoverage): string {
  const actionable = coverage.mapped + coverage.missing;
  const known = actionable + coverage.excluded + coverage.stale + coverage.unavailable;
  // One mapped control and nothing else reads as "100%", which looks done
  // when the crawl saw next to nothing. Say so instead of a ratio.
  const percent =
    known === 0
      ? "nothing discovered; see the crawl warnings"
      : known === 1 && actionable === 1
        ? "only 1 control discovered; too few to measure, see the crawl warnings"
        : actionable === 0
          ? "nothing actionable"
          : `${Math.round(coverage.ratio * 100)}% of actionable`;
  const unavailable = coverage.unavailable > 0 ? `, ${coverage.unavailable} unavailable` : "";
  const removed = coverage.removed > 0 ? `, ${coverage.removed} removed` : "";
  // The ratio is mapped / (mapped + missing); say what it leaves out, so 100%
  // is not read as "everything".
  const left = [
    coverage.excluded > 0 ? `${coverage.excluded} excluded` : "",
    coverage.unavailable > 0 ? `${coverage.unavailable} unavailable` : "",
    coverage.stale > 0 ? `${coverage.stale} stale` : "",
    coverage.removed > 0 ? `${coverage.removed} removed` : "",
  ].filter((part) => part.length > 0);
  const scope =
    percent.endsWith("% of actionable") && left.length > 0
      ? `${percent}; ${left.join(", ")} not counted`
      : percent;
  return `${coverage.mapped} mapped, ${coverage.missing} missing, ${coverage.excluded} excluded, ${coverage.stale} stale${removed}${unavailable} (${scope})`;
}

export function writeCapabilities(dir: string, ledger: CapabilityLedger): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, CAPABILITIES_FILE);
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  return path;
}

export function readCapabilities(dir: string): CapabilityLedger | undefined {
  const path = join(dir, CAPABILITIES_FILE);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as CapabilityLedger;
}

type GroupedAction = SurfaceAction & { pages?: string[] };

const GLOBAL_MIN_PAGES = 3;

/**
 * A layout control (account menu, "Back to workspace") appears on every page
 * and used to become one capability and one op per page. Collapse a control
 * that sits in a landmark on `GLOBAL_MIN_PAGES` or more pages into one entry
 * that lists them.
 */
function groupGlobals(
  surface: SurfaceAction[],
  enabled: boolean,
): { actions: GroupedAction[]; superseded: string[] } {
  if (!enabled) return { actions: surface, superseded: [] };

  const groups = new Map<string, SurfaceAction[]>();
  for (const action of surface) {
    if (action.kind === "link" || action.landmark === undefined) continue;
    const key = `${action.kind}\u0000${action.name.toLowerCase()}\u0000${action.landmark}`;
    groups.set(key, [...(groups.get(key) ?? []), action]);
  }

  const merged = new Set<SurfaceAction>();
  const actions: GroupedAction[] = [];
  const superseded: string[] = [];

  for (const members of groups.values()) {
    const pages = [...new Set(members.map((member) => member.page))].sort();
    if (pages.length < GLOBAL_MIN_PAGES) continue;

    const first = members[0];
    if (first === undefined) continue;
    for (const member of members) {
      merged.add(member);
      superseded.push(makeCapabilityId(member));
    }
    const enabledSomewhere = members.some((member) => member.disabled !== true);
    const { disabled: _off, ...rest } = first;
    actions.push({
      ...rest,
      page: pages[0] ?? first.page,
      pages,
      ...(enabledSomewhere ? {} : { disabled: true }),
    });
  }

  return { actions: [...surface.filter((action) => !merged.has(action)), ...actions], superseded };
}

/** Every id a ledger has used for this control, per page and global. */
function capabilityIds(action: GroupedAction): string[] {
  const { pages, ...single } = action;
  return [
    makeCapabilityId(action),
    ...(pages ?? [action.page]).map((page) => makeCapabilityId({ ...single, page })),
  ];
}

function onPage(action: GroupedAction, pages: string[]): boolean {
  return (action.pages ?? [action.page]).some((page) => pages.includes(page));
}

function covers(action: GroupedAction, proposal: OpProposal): boolean {
  // A run recorded for a named capability covers that capability, which a
  // trigger name cannot say when two pages share a label.
  if (proposal.capability !== undefined && capabilityIds(action).includes(proposal.capability)) {
    return true;
  }

  // A navigation link is covered by a url op for its target, wherever the link
  // appears. Counting it only on the page where it was first discovered made
  // every global nav link look missing on every other page.
  if (
    action.kind === "link" &&
    action.target !== undefined &&
    proposal.op.effect === "read" &&
    proposal.op.to.includes(action.target) &&
    proposal.op.impls.some((impl) => impl.tier === "url")
  ) {
    return true;
  }

  const trigger = proposal.trigger;
  if (
    trigger !== undefined &&
    trigger.kind === action.kind &&
    nameFitsTemplate(action.name, trigger.name) &&
    onPage(action, [trigger.page])
  ) {
    return true;
  }

  // A recorded run has no trigger metadata, but its ui steps still name the
  // button it clicked.
  if (action.kind !== "button" || !onPage(action, proposal.op.from)) return false;

  return proposal.op.impls.some(
    (impl) =>
      impl.tier === "ui" &&
      impl.steps.some(
        (step) =>
          step.do === "click" &&
          step.target.role === "button" &&
          (step.target.name_re !== undefined
            ? step.target.name_re === templateRegex(action.name)
            : nameFitsTemplate(action.name, step.target.name ?? "")),
      ),
  );
}

/** The stable id for one observed action, before any duplicate suffix. */
export function makeCapabilityId(action: {
  page: string;
  kind: SurfaceAction["kind"];
  name: string;
  target?: string;
  pages?: string[];
}): string {
  // A navigation target is the same capability on every page that links to it.
  // Buttons and forms are page-specific because the same label can mean
  // different work in different places.
  if (action.kind === "link" && action.target !== undefined) return `link.${action.target}`;
  if (action.pages !== undefined) return `global.${action.kind}.${slug(action.name, "action")}`;
  return `${action.page}.${action.kind}.${slug(action.name, "action")}`;
}

function uniqueCapabilityId(action: GroupedAction, seen: Set<string>): string {
  const base = makeCapabilityId(action);
  let id = base;
  let suffix = 2;
  while (seen.has(id)) {
    id = `${base}_${suffix}`;
    suffix += 1;
  }
  seen.add(id);
  return id;
}
