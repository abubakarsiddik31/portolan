import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { nameFitsTemplate } from "@abubakarsiddiik/protocol";
import { type Trace, type TraceAct, TraceStore } from "@abubakarsiddiik/runtime";
import { MapStore } from "@abubakarsiddiik/server";
import {
  type Capability,
  type CapabilityLedger,
  DEFAULT_RULES,
  readCapabilities,
  writeCapabilities,
} from "@abubakarsiddiik/sources";
import {
  type BlockedWrite,
  controlLabel,
  emptyReason,
  loadPolicy,
  type PolicyRule,
  ruleMatchesLabel,
  type Substrate,
} from "@abubakarsiddiik/substrate";

import { launchSubstrate } from "./map.js";

export type RecordGapsInput = {
  site: string;
  mapsDir: string;
  tracesDir: string;
  policiesDir?: string;
  /** Which kinds of control to record. Default: buttons. */
  kinds?: string[];
  /** Record only these capability ids. */
  only?: string[];
  /** Stop after this many. */
  max?: number;
  /** Also act on a control that looks like a write or matches a destructive or cost rule. */
  writes?: boolean;
  baseUrl?: string;
  paramsPath?: string;
  chrome?: string;
  headless?: boolean;
  storageState?: string;
  /** How long a page gets to go quiet, in ms. Default 8000. */
  settleMs?: number;
  /** What a ready page shows: a CSS selector, or `text=<words>`. */
  waitFor?: string;
};

export type RecordStatus =
  | "recorded"
  | "navigated_away"
  | "disabled"
  | "not_found"
  | "skipped"
  /** The click sent a write, which the read-only browser refused. */
  | "write"
  | "failed";

export type RecordOutcome = {
  id: string;
  status: RecordStatus;
  detail?: string;
  /** The controls the page does offer, when the trigger was not found. */
  affordances?: string[];
};

export type RecordDeps = {
  /** The read-only browser controls are clicked in; opted-in writes pause its guard. */
  substrate?: Substrate;
  close?: () => Promise<void>;
  /** How long after a click a delayed write still counts as the click's. Default 1000 ms. */
  lateWriteMs?: number;
};

/**
 * Categories never clicked unattended, even in a read-only browser: a delete
 * or a sign-out can be a plain GET, which read-only does not stop. A control
 * that matches one runs only when opted in (`policy allow-write`, `--writes`).
 */
const RISKY = new Set(["destructive", "cost", "billing", "session"]);

/** True when the policy, or `--writes`, lets this control's writes be recorded. */
function writeAllowed(gap: Capability, writes: string[] | undefined, all: boolean): boolean {
  if (all) return true;
  const name = gap.trigger.name.toLowerCase();
  return (writes ?? []).some((entry) => {
    const wanted = entry.toLowerCase();
    return wanted === gap.id.toLowerCase() || wanted === name;
  });
}

/**
 * Record a run for every `missing` single-control capability: open its page,
 * find the control by role and accessible name, click it, and write the trace
 * with the capability id on it. A compile then covers exactly that capability.
 */
/**
 * The capabilities `runRecordGaps` records: missing ones of the wanted kinds
 * (buttons by default), and controls excluded as writes that the policy now
 * opts in, narrowed by `only` and `max`.
 */
export function recordableGaps(
  ledger: CapabilityLedger,
  input: Pick<RecordGapsInput, "site" | "policiesDir" | "kinds" | "only" | "max" | "writes">,
): Capability[] {
  const kinds = input.kinds ?? ["button"];
  const policy =
    input.policiesDir === undefined ? undefined : loadPolicy(input.site, input.policiesDir);
  const allowed = (item: Capability) => writeAllowed(item, policy?.writes, input.writes === true);
  const gaps = ledger.capabilities.filter(
    (item) =>
      // A control excluded as a write comes back once it is opted in.
      (item.status === "missing" ||
        (item.status === "excluded" && item.category === "write" && allowed(item))) &&
      kinds.includes(item.trigger.kind) &&
      (input.only === undefined || input.only.includes(item.id)),
  );
  return input.max === undefined ? gaps : gaps.slice(0, input.max);
}

export async function runRecordGaps(
  input: RecordGapsInput,
  deps: RecordDeps = {},
): Promise<{ outcomes: RecordOutcome[]; tracesPath: string }> {
  const mapDir = join(input.mapsDir, input.site);
  const ledger = readCapabilities(mapDir);
  if (ledger === undefined) {
    throw new Error(`no capabilities.json for "${input.site}"; run \`portolan map build\` first`);
  }

  const policy =
    input.policiesDir === undefined ? undefined : loadPolicy(input.site, input.policiesDir);
  const rules: PolicyRule[] = [...DEFAULT_RULES, ...(policy?.rules ?? [])];
  const states = knownStates(mapDir, input);

  const allowed = (item: Capability) => writeAllowed(item, policy?.writes, input.writes === true);
  const gaps = recordableGaps(ledger, input);

  const origin = input.baseUrl ?? states.origin;
  if (origin === undefined) throw new Error("record needs --base-url, or a map with an origin");

  // Controls are clicked in a browser that refuses the writes a click causes
  // and reports them, so a shared environment is never written to by
  // accident. An opted-in control pauses the guard in the same browser and
  // session: a second browser would race a rotating refresh token.
  const launched =
    deps.substrate === undefined
      ? await launchSubstrate({
          site: input.site,
          ...(input.policiesDir !== undefined ? { policiesDir: input.policiesDir } : {}),
          baseUrl: origin,
          ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
          ...(input.headless !== undefined ? { headless: input.headless } : {}),
          ...(input.storageState !== undefined ? { storageState: input.storageState } : {}),
          ...(input.settleMs !== undefined ? { settleMs: input.settleMs } : {}),
          ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
          readOnly: "actions",
        })
      : undefined;
  const substrate = deps.substrate ?? launched?.substrate;
  if (substrate === undefined) throw new Error("no browser to record with");

  const store = new TraceStore(input.tracesDir);
  const outcomes: RecordOutcome[] = [];
  // A recorded trace is kept back until the next page load: a write the
  // clicked page sends as it unloads (an autosave beacon) makes it a write.
  let held: { gap: Capability; outcome: RecordOutcome; trace: Trace } | undefined;
  const settleHeld = async (late: BlockedWrite[]) => {
    if (held === undefined) return;
    const { gap, outcome, trace } = held;
    held = undefined;
    if (late.length > 0) {
      outcome.status = "write";
      outcome.detail = describeWrites(late, "as the page unloaded");
      delete gap.category;
      markWrite(gap, outcome, input.site);
    } else {
      await store.append(trace);
    }
  };

  try {
    for (const gap of gaps) {
      const mayWrite = allowed(gap);
      substrate.allowWrites(mayWrite);
      const result = await recordOne(gap, {
        substrate,
        origin,
        states,
        rules,
        writes: mayWrite,
        site: input.site,
        lateWriteMs: deps.lateWriteMs ?? 1_000,
        afterLoad: settleHeld,
      });
      // Nothing that loaded the next page settles the held trace; do it now.
      if (held !== undefined) await settleHeld([]);
      const { outcome } = result;
      outcomes.push(outcome);
      if (result.trace !== undefined) {
        // An opted-in write is not refused, so there is nothing late to wait for.
        if (mayWrite) await store.append(result.trace);
        else held = { gap, outcome, trace: result.trace };
      }

      if (outcome.status === "disabled") {
        gap.status = "unavailable";
        gap.precondition = outcome.detail ?? "disabled when recorded";
      } else if (outcome.status === "write") {
        markWrite(gap, outcome, input.site);
      } else if (mayWrite && gap.status === "excluded" && gap.category === "write") {
        // Opted in and recorded: the next build maps it.
        gap.status = "missing";
        delete gap.reason;
      }
    }
    await settleHeld(substrate.blockedWrites());
  } finally {
    substrate.allowWrites(false);
    await launched?.close();
    await deps.close?.();
  }

  if (
    outcomes.some((outcome) => outcome.status === "disabled" || outcome.status === "write") ||
    gaps.some((gap) => gap.category === "write" && gap.status === "missing")
  ) {
    ledger.generated_at = new Date().toISOString();
    writeCapabilities(mapDir, ledger);
  }

  return { outcomes, tracesPath: join(input.tracesDir, "traces.jsonl") };
}

function markWrite(gap: Capability, outcome: RecordOutcome, site: string): void {
  gap.status = "excluded";
  gap.category = "write";
  gap.reason = `${outcome.detail ?? "sends a write"}; opt in with: portolan policy allow-write --site ${site} ${JSON.stringify(gap.trigger.name)}`;
}

function describeWrites(writes: BlockedWrite[], when = ""): string {
  const first = writes[0] as BlockedWrite;
  let path = first.url;
  try {
    path = new URL(first.url).pathname;
  } catch {
    // Keep the raw URL.
  }
  const more = writes.length > 1 ? ` and ${writes.length - 1} more` : "";
  return `sends ${first.method} ${path}${more}${when.length > 0 ? ` ${when}` : ""}`;
}

type StateKnowledge = {
  origin?: string;
  urls: Map<string, string>;
  samples: Map<string, Array<Record<string, unknown>>>;
  params: Record<string, Array<Record<string, unknown>>>;
};

async function recordOne(
  gap: Capability,
  context: {
    substrate: Substrate;
    origin: string;
    states: StateKnowledge;
    rules: PolicyRule[];
    writes: boolean;
    site: string;
    lateWriteMs: number;
    /** Called with what the previous page refused while unloading, once this one loads. */
    afterLoad: (late: BlockedWrite[]) => Promise<void>;
  },
): Promise<{ outcome: RecordOutcome; trace?: Trace }> {
  let trace: Trace | undefined;
  const outcome = await (async (): Promise<RecordOutcome> => {
    const { substrate, states } = context;
    const name = gap.trigger.name;

    if (!context.writes) {
      const risky = context.rules.find(
        (rule) => RISKY.has(rule.category) && ruleMatchesLabel(rule, name),
      );
      if (risky !== undefined) {
        return {
          id: gap.id,
          status: "skipped",
          detail: `${risky.category} rule; opt in with: portolan policy allow-write --site ${context.site} ${JSON.stringify(name)}`,
        };
      }
    }

    const page = gap.pages?.[0] ?? gap.page;
    const url = stateUrl(page, states, context.origin);
    if (typeof url !== "string") return { id: gap.id, status: "failed", detail: url.error };

    try {
      const view = await substrate.goto(url);
      // Loading this page unloaded the last one: anything it sent on the way out.
      await context.afterLoad(substrate.blockedWrites());
      const node = view.snapshot.nodes.find(
        (candidate) =>
          candidate.role === gap.trigger.kind &&
          candidate.visible &&
          nameFitsTemplate(gap.trigger.name, controlLabel(candidate)),
      );

      if (node === undefined) {
        const affordances = view.snapshot.nodes
          .filter((candidate) => candidate.visible && candidate.name.length > 0)
          .filter((candidate) => candidate.role === "button" || candidate.role === "link")
          .slice(0, 15)
          .map((candidate) => `${candidate.role} "${candidate.name}"`);
        // Say why when the page itself looks wrong: still loading, on sign-in,
        // or built so the accessibility tree cannot see it.
        const why = emptyReason(view);
        const detail =
          why?.message ??
          (view.unsettled !== undefined && view.unsettled.pending.length > 0
            ? `page still loading: waiting on ${view.unsettled.pending.slice(0, 3).join(", ")}`
            : undefined);
        return {
          id: gap.id,
          status: "not_found",
          ...(detail !== undefined ? { detail } : {}),
          affordances,
        };
      }

      if (node.properties.disabled === true) {
        return { id: gap.id, status: "disabled", detail: `disabled on ${page} in this data` };
      }

      const ref = view.refs.byNode.get(node.nodeId)?.ref;
      const entry = ref === undefined ? undefined : view.refs.byRef.get(ref);
      if (ref === undefined || entry === undefined) {
        return { id: gap.id, status: "failed", detail: "the control has no ref" };
      }

      const startedAt = new Date().toISOString();
      const result = await substrate.act({ ref, do: "click" });
      // A debounced save fires after the click has settled; give it a moment.
      if (context.lateWriteMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, context.lateWriteMs));
      }
      // What the click tried to send decides whether it writes, not its label.
      const refused = substrate.blockedWrites();
      if (refused.length > 0) {
        return { id: gap.id, status: "write", detail: describeWrites(refused) };
      }
      if (!result.ok) {
        const message = "message" in result ? result.message : result.code;
        return {
          id: gap.id,
          status: /disabled/.test(message) ? "disabled" : "failed",
          detail: message,
        };
      }

      const text = (await substrate.read()).text.slice(0, 500);
      const act: TraceAct = {
        kind: "act",
        at: new Date().toISOString(),
        ref,
        do: "click",
        locator: {
          role: entry.role,
          name: entry.name,
          ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
          ordinal: entry.ordinal,
        },
        doc: result.doc,
        v: result.v,
        url: result.url,
        effects: result.effects,
        delta: result.delta,
        // The compiler takes an op's from and to states from these. Without
        // them every recorded op started on "root" and failed its precondition.
        before_state: stateIdOf(page, states),
        // A click that left for a page no state covers has no known after state;
        // saying it stayed would compile an op that claims to=from.
        ...afterState(result.url, view.snapshot.url, page, states),
      };
      const recorded: Trace = {
        scope_id: randomUUID(),
        sid: `record-${Date.now()}`,
        intent: `Click ${name} on ${page}`,
        effect:
          context.writes &&
          result.ok &&
          result.effects.some(
            (effect) =>
              effect.kind === "network" && !["GET", "HEAD", "OPTIONS"].includes(effect.method),
          )
            ? "write"
            : "read",
        started_at: startedAt,
        ended_at: new Date().toISOString(),
        capability: gap.id,
        entries: [
          {
            kind: "view",
            at: startedAt,
            doc: view.snapshot.doc,
            v: view.snapshot.v,
            url: view.snapshot.url,
            affordances: view.snapshot.nodes.length,
          },
          act,
          { kind: "read", at: new Date().toISOString(), text },
        ],
      };
      trace = recorded;

      const left = new URL(result.url).pathname !== new URL(view.snapshot.url).pathname;
      return left
        ? { id: gap.id, status: "navigated_away", detail: new URL(result.url).pathname }
        : { id: gap.id, status: "recorded" };
    } catch (error) {
      return {
        id: gap.id,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  })();
  return { outcome, ...(trace !== undefined ? { trace } : {}) };
}

function knownStates(mapDir: string, input: RecordGapsInput): StateKnowledge {
  const urls = new Map<string, string>();
  const samples = new Map<string, Array<Record<string, unknown>>>();
  let origin: string | undefined;

  const published = new MapStore(input.mapsDir).get(input.site);
  for (const state of published?.states ?? []) {
    if (state.url !== undefined) urls.set(state.id, state.url);
  }
  origin = published?.origins[0];

  const draftPath = join(mapDir, "draft.json");
  if (existsSync(draftPath)) {
    const draft = JSON.parse(readFileSync(draftPath, "utf8")) as {
      origins?: string[];
      states?: Array<{ id: string; url?: string }>;
      proposals?: Array<{
        op: { to: string[] };
        sample_params?: Array<Record<string, unknown>>;
      }>;
    };
    origin ??= draft.origins?.[0];
    for (const state of draft.states ?? []) {
      if (state.url !== undefined && !urls.has(state.id)) urls.set(state.id, state.url);
    }
    for (const proposal of draft.proposals ?? []) {
      if (proposal.sample_params === undefined) continue;
      for (const to of proposal.op.to)
        samples.set(to, [...(samples.get(to) ?? []), ...proposal.sample_params]);
    }
  }

  const params =
    input.paramsPath === undefined
      ? {}
      : (JSON.parse(readFileSync(input.paramsPath, "utf8")) as StateKnowledge["params"]);

  return { ...(origin !== undefined ? { origin } : {}), urls, samples, params };
}

/** The concrete URL of a state: its template filled from a param set seen for it. */
/**
 * The state id a `--page` names: an id as given (a page the crawl cannot see
 * is exactly what a hand-added capability is for), or the state a path such
 * as "/titles" belongs to. A path no state has is refused with the ids.
 */
export function resolvePage(mapsDir: string, site: string, page: string): string {
  if (!page.startsWith("/")) return page;
  const states = knownStates(join(mapsDir, site), { mapsDir, site } as RecordGapsInput);
  const id = stateAt(page, states);
  if (id !== undefined) return id;
  const ids = [...states.urls.keys()];
  throw new Error(
    `no state has the path "${page}"; --page takes a state id${ids.length > 0 ? `: ${ids.join(", ")}` : " (run map build first)"}`,
  );
}

function afterState(
  landed: string,
  started: string,
  page: string,
  states: StateKnowledge,
): { after_state?: string } {
  const known = stateAt(landed, states);
  if (known !== undefined) return { after_state: known };
  const stayed = new URL(landed).pathname === new URL(started).pathname;
  return stayed ? { after_state: stateIdOf(page, states) } : {};
}

/** A state id, or the id of the state a path like "/titles" belongs to. */
function stateIdOf(page: string, states: StateKnowledge): string {
  return page.startsWith("/") ? (stateAt(page, states) ?? page) : page;
}

/** The known state whose URL template matches this URL or path. */
function stateAt(url: string, states: StateKnowledge): string | undefined {
  let path: string;
  try {
    path = new URL(url, "http://x.invalid").pathname;
  } catch {
    return undefined;
  }
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  // The most literal template first: /titles/new before /titles/:id.
  const ranked = [...states.urls].sort(
    ([, a], [, b]) => (a.match(/:/g)?.length ?? 0) - (b.match(/:/g)?.length ?? 0),
  );
  for (const [id, template] of ranked) {
    const pattern = template.split("?")[0]?.replace(/\/+$/, "") || "/";
    const regex = new RegExp(
      `^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:[a-zA-Z0-9_]+/g, "[^/]+")}$`,
    );
    if (regex.test(trimmed)) return id;
  }
  return undefined;
}

function stateUrl(id: string, states: StateKnowledge, origin: string): string | { error: string } {
  if (id.startsWith("/")) {
    // An older ledger may name the page by path; use the state it belongs to.
    const known = stateAt(id, states);
    if (known === undefined) {
      return {
        error: `no state has the path "${id}"; use a state id: ${[...states.urls.keys()].join(", ")}`,
      };
    }
    id = known;
  }
  const template = states.urls.get(id);
  if (template === undefined) return { error: `no URL known for state "${id}"` };

  const names = [...template.matchAll(/:([a-zA-Z0-9_]+)/g)].map((match) => match[1] ?? "");
  if (names.length === 0) return new URL(template, origin).toString();

  const sets = [...(states.samples.get(id) ?? []), ...Object.values(states.params).flat()];
  const values = sets.find((set) => names.every((name) => set[name] !== undefined));
  if (values === undefined) {
    return {
      error: `state "${id}" is ${template}; give a param set with ${names.join(", ")} in --params`,
    };
  }

  const path = template.replace(/:([a-zA-Z0-9_]+)/g, (_, name: string) =>
    encodeURIComponent(String(values[name])),
  );
  return new URL(path, origin).toString();
}
