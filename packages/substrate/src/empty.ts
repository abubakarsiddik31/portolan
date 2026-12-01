import { rankAffordances } from "./affordances.js";
import type { Snapshot } from "./engine.js";
import type { BlockedRequest } from "./policy.js";

export type EmptyReasonCode =
  | "egress_blocked"
  | "sign_in"
  | "loading"
  | "inaccessible"
  | "no_controls";

export type EmptyReason = {
  code: EmptyReasonCode;
  /** One sentence for a person or an agent, with the next step where there is one. */
  message: string;
};

export type EmptyReasonInput = {
  snapshot: Pick<Snapshot, "url" | "nodes" | "clickable">;
  /** From a settle that ran out of budget. */
  unsettled?: { pending: string[] };
};

export type EmptyReasonOptions = {
  /** The site's sign-in path, when a login recipe names it. */
  loginPath?: string;
  /** Requests the egress guard refused while loading this page. */
  blocked?: BlockedRequest[];
};

/** Paths sign-in pages commonly live on. */
const SIGN_IN_PATH = /(^|\/)(sign[-_]?in|log[-_]?in|auth|sso)(\/|$)/i;

/**
 * Why a captured page has no controls an agent can act on, or undefined when
 * it has some.
 *
 * "drafted 0 ops", `marks: []` and "0 affordances" read the same whether the
 * app has no controls or Portolan could not see them. This tells the cases
 * apart from what the capture already holds.
 */
export function emptyReason(
  view: EmptyReasonInput,
  options: EmptyReasonOptions = {},
): EmptyReason | undefined {
  const { snapshot } = view;
  const controls = rankAffordances(snapshot.nodes, { limit: 1 }).affordances.length;
  if (controls > 0 && !onSignIn(snapshot, options.loginPath)) return undefined;

  const where = pathOf(snapshot.url);
  const blocked = options.blocked ?? [];
  if (blocked.length > 0) {
    const hosts = [...new Set(blocked.map((request) => hostOf(request.url)))].join(", ");
    return {
      code: "egress_blocked",
      message: `egress blocked: ${hosts} is not in the site policy (portolan policy allow ${hosts.split(", ")[0]})`,
    };
  }

  if (onSignIn(snapshot, options.loginPath)) {
    return {
      code: "sign_in",
      message: `page ended on ${where} (a sign-in page); the session is missing or expired (portolan auth refresh, or auth login)`,
    };
  }

  // A signed-in page with controls is handled above; from here on there are none.
  if (view.unsettled !== undefined) {
    const pending = view.unsettled.pending;
    return {
      code: "loading",
      message:
        pending.length > 0
          ? `page still loading on ${where}: waiting on ${pending.slice(0, 3).map(pathOf).join(", ")}${pending.length > 3 ? ` and ${pending.length - 3} more` : ""}`
          : `page on ${where} was still changing when the settle budget ran out`,
    };
  }

  const clickable = snapshot.clickable ?? 0;
  if (clickable > 0) {
    return {
      code: "inaccessible",
      message: `DOM has ${clickable} visible clickable element${clickable === 1 ? "" : "s"} on ${where} but the accessibility tree has no controls`,
    };
  }

  return { code: "no_controls", message: `page on ${where} has no controls` };
}

function onSignIn(snapshot: EmptyReasonInput["snapshot"], loginPath: string | undefined): boolean {
  const path = pathOf(snapshot.url);
  if (loginPath !== undefined) return path === loginPath || path.startsWith(`${loginPath}?`);
  const hasPassword = snapshot.nodes.some(
    (node) => node.visible && node.attributes?.type === "password",
  );
  return hasPassword && SIGN_IN_PATH.test(path.split("?")[0] ?? "");
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
