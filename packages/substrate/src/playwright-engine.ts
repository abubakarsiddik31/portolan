import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  chromium,
  type Frame,
  type Page,
} from "playwright-core";
import { isActionableRole } from "./affordances.js";
import { findAuthExpression } from "./auth.js";
import {
  type Action,
  type BlockedWrite,
  type DispatchResult,
  type DownloadInfo,
  type Effect,
  type Engine,
  EngineError,
  type NavigateResult,
  type NetworkEffect,
  type PendingRequest,
  type SemanticNode,
  type Snapshot,
} from "./engine.js";
import { type DomTree, ICON_ROLES, iconName } from "./icons.js";
import { type SessionState, saveSessionBack } from "./session-file.js";

type AuthLocation = {
  source: "localStorage" | "sessionStorage" | "cookie";
  key: string;
  path?: string;
};

export type ScreencastFrame = {
  /** Base64 JPEG. */
  data: string;
  width: number;
  height: number;
  url: string;
};

export type ScreencastOptions = {
  /** JPEG quality, 0 to 100. Default 60. */
  quality?: number;
  /** Default 1280. */
  maxWidth?: number;
  /** Default 800. */
  maxHeight?: number;
  /** Called with the URL after each main-frame navigation. */
  onNavigate?: (url: string) => void;
};

export type PlaywrightEngineOptions = {
  executablePath: string;
  headless?: boolean;
  timeoutMs?: number;
  /** Extra Chromium flags, e.g. --no-sandbox in a container. */
  launchArgs?: string[];
  /**
   * Cookies and localStorage from a signed-in session, as a Playwright storage
   * state file or object. The user signs in once; Portolan never sees the
   * password.
   */
  storageState?: BrowserContextOptions["storageState"];
  /** The window size, and whether it emulates a phone (touch, mobile meta viewport). */
  viewport?: { width: number; height: number; deviceScaleFactor?: number; isMobile?: boolean };
  /**
   * When `storageState` is a file, merge the browser's session back into it
   * on `close()`. An app that rotates its refresh token on every use would
   * otherwise leave the file signed out after one run. Default true.
   */
  saveStorageState?: boolean;
  /**
   * Abort requests whose method can change server state (anything but GET,
   * HEAD, and OPTIONS), except GraphQL queries. `true` holds whatever the
   * page's own script tries, page loads included. `"actions"` lets page loads
   * run (a token refresh is a POST) and refuses only what a dispatched action
   * causes, until the next navigation: how `record` tells a write from a read
   * by what a click sends. Refused writes are kept for `drainBlocked`.
   */
  readOnly?: boolean | "actions";
  /**
   * Tags the browser's command line so `reapOrphans` can find it after this
   * process dies without a graceful close.
   */
  instanceId?: string;
  /**
   * Run in a fresh context of an already launched browser instead of
   * launching one. `close()` then closes only the context, so many isolated
   * runs share one Chrome process.
   */
  browser?: BrowserHandle;
};

type AxValue = { value?: string | number | boolean };

type AxProperty = {
  name: string;
  value?: AxValue;
};

type RawAxNode = {
  nodeId: string;
  ignored: boolean;
  role?: AxValue;
  name?: AxValue;
  backendDOMNodeId?: number;
  properties?: AxProperty[];
  childIds?: string[];
};

type RequestEvent = {
  requestId: string;
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    postData?: string;
    hasPostData?: boolean;
  };
  type?: string;
};

type RequestBodyResult = {
  postData: string;
};

type ResponseEvent = {
  requestId: string;
  response: { status: number; mimeType?: string };
};

type LoadingFailedEvent = {
  requestId: string;
};

/** A request the page waits on, for settle. See `pending`. */
type Inflight = {
  url: string;
  type: string;
  startedAt: number;
  /** When its headers or its latest body chunk arrived. */
  dataAt?: number;
};

/** Requests whose response is data or code the page renders from. */
const SETTLE_TYPES = new Set(["Fetch", "XHR", "Script"]);
/** A response with this content type is a stream: its body never finishes. */
const STREAMING_MIME = /event-stream|ndjson|jsonl|multipart\/x-mixed-replace/i;
/** A request started this soon after a navigation or an action is caused by it. */
const KICK_GRACE_MS = 1_500;
/**
 * A request started this soon after a caused request ended is caused too: a
 * list call made once the token refresh returns. A poll that waits longer
 * between calls is background traffic.
 */
const CHAIN_GRACE_MS = 500;
/**
 * With no headers after this long, a request is a long poll or a hung call.
 * Long enough for a cold dev backend's first answer, short of the 8s budget.
 */
const STALL_MS = 5_000;
/** A body with no new data for this long is not one the page is waiting on. */
const BODY_IDLE_MS = 1_000;
/** A body still arriving after this long is a stream, not page data. */
const BODY_MAX_MS = 10_000;

type LoadingFinishedEvent = {
  requestId: string;
};

type ResponseBodyResult = {
  body: string;
  base64Encoded: boolean;
};

/** A body larger than this is not worth carrying into a trace. */
const MAX_BODY_CHARS = 256 * 1024;

type DomSnapshotResult = {
  strings: string[];
  documents: Array<{
    nodes: {
      backendNodeId: number[];
      attributes?: number[][];
      parentIndex?: number[];
      nodeName?: number[];
      nodeValue?: number[];
      /** Nodes that respond to a click: links, buttons, click listeners. */
      isClickable?: { index: number[] };
    };
    layout: { nodeIndex: number[]; bounds: number[][]; styles?: number[][] };
  }>;
};

type LayoutInfo = {
  bounds: { x: number; y: number; width: number; height: number };
  display: string;
  visibility: string;
  opacity: string;
};

type SnapshotIndex = {
  layout: Map<number, LayoutInfo>;
  attributes: Map<number, Record<string, string>>;
  /** Where each backend node sits in its document's tree, for icon naming. */
  dom: Map<number, { tree: DomTree; index: number }>;
  /** Visible `<canvas>` elements, which the accessibility tree leaves out. */
  canvas: number;
  /** Visible chart-sized `<svg>` drawings the accessibility tree does not list. */
  svg: number;
  /** Visible clickable elements, not counting `body` and its direct children. */
  clickable: number;
  /** Their backend node ids, in document order. */
  clickableIds: number[];
};

type DescribedNode = {
  backendNodeId?: number;
  children?: DescribedNode[];
};

type ResolvedNode = {
  object: { objectId?: string };
};

type CallResult = {
  result: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
};

/** Background work an automated session never needs; each Chrome costs memory. */
const LEAN_ARGS = [
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--mute-audio",
  "--no-first-run",
];

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * A GraphQL read sent over POST, which read-only lets through: the request
 * goes to a GraphQL endpoint (a path with "graphql") and every operation's
 * document is a query. Any mention of `mutation` or `subscription` makes it
 * a write, which errs toward refusing a read rather than sending a write.
 */
export function isGraphqlQuery(url: string, body: string | null | undefined): boolean {
  if (body === null || body === undefined) return false;
  try {
    if (!/graphql/i.test(new URL(url).pathname)) return false;
    const parsed = JSON.parse(body) as unknown;
    const operations = Array.isArray(parsed) ? parsed : [parsed];
    return (
      operations.length > 0 &&
      operations.every((operation) => {
        const query = (operation as { query?: unknown } | null)?.query;
        return (
          typeof query === "string" &&
          /^\s*(#[^\n]*\n\s*)*(query\b|\{|fragment\b)/.test(query) &&
          !/\b(mutation|subscription)\b/i.test(query)
        );
      })
    );
  } catch {
    return false;
  }
}

/** A token refresh or sign-in call a page makes on its own; never the control's write. */
const AUTH_PATH = /(^|\/)(auth|oauth2?|token|refresh|session|sessions|login|sign-?in)(\/|$)/i;

/** The last two labels of a host, or the whole host for an IP or localhost. */
function siteOfHost(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
    const labels = host.split(".");
    return labels.length <= 2 ? host : labels.slice(-2).join(".");
  } catch {
    return undefined;
  }
}

/**
 * One Chrome process that several engines can open contexts in. Every launch
 * of the real Chrome costs a process, so a run that needs many isolated
 * sessions should launch once and open a context per run.
 */
export class BrowserHandle {
  private constructor(readonly browser: Browser) {}

  static async launch(
    options: Pick<
      PlaywrightEngineOptions,
      "executablePath" | "headless" | "launchArgs" | "instanceId"
    >,
  ): Promise<BrowserHandle> {
    const args = [...LEAN_ARGS, ...(options.launchArgs ?? [])];
    if (options.instanceId !== undefined) {
      args.push(`--portolan-instance=${options.instanceId}`);
    }

    return new BrowserHandle(
      await chromium.launch({
        executablePath: options.executablePath,
        headless: options.headless ?? true,
        args,
      }),
    );
  }

  async close(): Promise<void> {
    try {
      await this.browser.close();
    } catch {
      // Closing an already-closed browser is a no-op.
    }
  }
}

export class PlaywrightEngine implements Engine {
  private readonly timeoutMs: number;
  private doc = 0;
  private v = 0;
  private readonly network = new Map<string, NetworkEffect>();
  private networkOrder: string[] = [];
  private readonly networkSeqOf = new Map<string, number>();
  private networkSeq = 0;
  /** Requests a navigation or an action caused, until they end. See `pending`. */
  private readonly inflight = new Map<string, Inflight>();
  /** When the latest navigation or action started. */
  private kickAt = 0;
  /** The session as last saved by `persistSession`, to skip unchanged saves. */
  private savedSession: string | undefined;
  /** Writes the read-only route refused, until drained. */
  private blocked: BlockedWrite[] = [];
  /** In `readOnly: "actions"`, raised by a dispatch and lowered by a new document. */
  private actionGuard:
    | { on: boolean; paused: boolean; actions: boolean; pageSite?: string }
    | undefined;
  /** When the latest caused request ended. */
  private causedEndAt = 0;
  private apiMark = 0;
  private readonly requestCaptures = new Map<string, Promise<void>>();
  private readonly authLocations = new Map<string, AuthLocation | null>();
  private readonly responseCaptures = new Map<string, Promise<void>>();
  private downloadStarted = false;
  private downloadPromise: Promise<DownloadInfo | undefined> | undefined;
  private lastDownload: DownloadInfo | undefined;
  private downloadWaiters: Array<(info: DownloadInfo | undefined) => void> = [];
  /** The session file to update on close, when the session came from one. */
  private sessionPath: string | undefined;

  private constructor(
    private readonly browser: Browser,
    private readonly context: BrowserContext,
    private readonly page: Page,
    private readonly cdp: CDPSession,
    timeoutMs: number,
    private readonly ownsBrowser: boolean,
  ) {
    this.timeoutMs = timeoutMs;
  }

  static async launch(options: PlaywrightEngineOptions): Promise<PlaywrightEngine> {
    const ownsBrowser = options.browser === undefined;
    const handle = options.browser ?? (await BrowserHandle.launch(options));
    const browser = handle.browser;

    let context: BrowserContext | undefined;
    let page: Page;
    const blocked: BlockedWrite[] = [];
    // In "actions" mode the guard is up only between a dispatch and the next
    // committed document; `paused` lets an opted-in write through.
    const guard: { on: boolean; paused: boolean; actions: boolean; pageSite?: string } = {
      on: options.readOnly === true,
      paused: false,
      actions: options.readOnly === "actions",
    };
    let cdp: CDPSession;
    let downloadDir: string;
    try {
      context = await browser.newContext({
        acceptDownloads: true,
        // A service worker's own fetches bypass context.route, so a read-only
        // browser must not run one: a click's write would reach the server.
        ...(options.readOnly !== undefined && options.readOnly !== false
          ? { serviceWorkers: "block" as const }
          : {}),
        ...(options.storageState !== undefined ? { storageState: options.storageState } : {}),
        ...(options.viewport !== undefined
          ? {
              viewport: { width: options.viewport.width, height: options.viewport.height },
              ...(options.viewport.deviceScaleFactor !== undefined
                ? { deviceScaleFactor: options.viewport.deviceScaleFactor }
                : {}),
              ...(options.viewport.isMobile !== undefined
                ? { isMobile: options.viewport.isMobile, hasTouch: options.viewport.isMobile }
                : {}),
            }
          : {}),
      });
      if (options.readOnly === true || options.readOnly === "actions") {
        await context.route("**/*", (route) => {
          const request = route.request();
          const method = request.method();
          if (
            !guard.on ||
            guard.paused ||
            SAFE_METHODS.has(method) ||
            isGraphqlQuery(request.url(), request.postData())
          ) {
            return route.continue();
          }
          // The page's own token refresh, even one a click's API call set off,
          // keeps the session; refusing it would sign the browser out.
          if (guard.actions && AUTH_PATH.test(new URL(request.url()).pathname)) {
            return route.continue();
          }
          // Telemetry beacons and other hosts' requests are refused but are not
          // the control's write, so they do not make it one.
          const own =
            request.resourceType() !== "ping" &&
            guard.pageSite !== undefined &&
            siteOfHost(request.url()) === guard.pageSite;
          if (guard.actions && own) blocked.push({ method, url: request.url() });
          return route.abort("blockedbyclient");
        });
      }
      page = await context.newPage();
      cdp = await context.newCDPSession(page);
      downloadDir = await mkdtemp(join(tmpdir(), "portolan-download-"));
    } catch (error) {
      // A bad storage state or a failed page must not leave Chrome running.
      if (ownsBrowser) await browser.close().catch(() => {});
      else await context?.close().catch(() => {});
      throw error;
    }

    const engine = new PlaywrightEngine(
      browser,
      context,
      page,
      cdp,
      options.timeoutMs ?? 30_000,
      ownsBrowser,
    );

    if (typeof options.storageState === "string" && options.saveStorageState !== false) {
      engine.sessionPath = options.storageState;
    }
    engine.blocked = blocked;
    if (options.readOnly === "actions") {
      engine.actionGuard = guard;
      // The action ends when a new document commits (a link, a form's GET):
      // writes the old page sends while it unloads are still refused, and the
      // new page loads freely, its token refresh included. A same-document
      // route change is not a new document and keeps the guard up.
      void cdp.send("Page.enable").catch(() => {});
      cdp.on("Page.frameNavigated", (event) => {
        const frame = (event as unknown as { frame: { parentId?: string; url: string } }).frame;
        if (frame.parentId === undefined) {
          guard.on = false;
          guard.pageSite = siteOfHost(frame.url);
        }
      });
    }

    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      engine.doc += 1;
      // A client-side redirect or a form's own navigation starts a new load.
      engine.kickAt = Date.now();
    });

    page.on("download", (download) => {
      engine.downloadStarted = true;
      engine.downloadPromise = (async () => {
        const filename = download.suggestedFilename();
        const safe = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
        const target = join(downloadDir, `${Date.now()}-${safe}`);
        await download.saveAs(target);
        const info = { path: target, filename };
        engine.lastDownload = info;
        for (const resolve of engine.downloadWaiters.splice(0)) resolve(info);
        return info;
      })();
    });

    void cdp.send("Network.enable").catch(() => {});
    cdp.on("Network.requestWillBeSent", (event) => {
      engine.recordRequest(event as unknown as RequestEvent);
    });
    cdp.on("Network.responseReceived", (event) => {
      engine.recordResponse(event as unknown as ResponseEvent);
    });
    cdp.on("Network.loadingFinished", (event) => {
      engine.endInflight((event as unknown as LoadingFinishedEvent).requestId);
      engine.captureBody(event as unknown as LoadingFinishedEvent);
    });
    cdp.on("Network.loadingFailed", (event) => {
      engine.endInflight((event as unknown as LoadingFailedEvent).requestId);
    });
    cdp.on("Network.dataReceived", (event) => {
      const inflight = engine.inflight.get((event as unknown as LoadingFailedEvent).requestId);
      if (inflight !== undefined) inflight.dataAt = Date.now();
    });

    return engine;
  }

  /**
   * Run a script against the Playwright page itself. This is the escape hatch
   * for a sign-in the semantic verbs cannot drive; nothing else uses it.
   */
  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    return fn(this.page);
  }

  /** Save the signed-in session so another run can reuse it. */
  /** The current main-frame URL, without a snapshot. */
  url(): string {
    return this.page.url();
  }

  async storageState(path?: string): Promise<Awaited<ReturnType<BrowserContext["storageState"]>>> {
    return this.context.storageState(path === undefined ? undefined : { path });
  }

  async navigate(url: string): Promise<NavigateResult> {
    this.kickAt = Date.now();
    try {
      const response = await this.page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: this.timeoutMs,
      });

      return {
        url: this.page.url(),
        title: await this.page.title(),
        status: response?.status() ?? null,
      };
    } catch (error) {
      // A client-side redirect aborts the initial navigation with ERR_ABORTED
      // even though a real document is now loaded. Keep the page we landed on;
      // a DNS/connection failure or a timeout still fails.
      const current = this.page.url();
      const aborted =
        error instanceof Error && /ERR_ABORTED|frame was detached|interrupted/i.test(error.message);

      if (aborted && /^https?:/.test(current) && current !== "about:blank") {
        return {
          url: current,
          title: await this.page.title().catch(() => ""),
          status: null,
        };
      }

      throw new EngineError("navigation_failed", `could not navigate to ${url}`, {
        cause: error,
      });
    }
  }

  async snapshot(): Promise<Snapshot> {
    const [ax, dom] = await Promise.all([
      this.cdp.send("Accessibility.getFullAXTree") as unknown as Promise<{
        nodes: RawAxNode[];
      }>,
      this.cdp.send("DOMSnapshot.captureSnapshot", {
        computedStyles: ["display", "visibility", "opacity"],
        includeDOMRects: true,
      }) as unknown as Promise<DomSnapshotResult>,
    ]);

    const index = indexSnapshot(dom);
    const nodes = ax.nodes.map((node) => toSemanticNode(node, index.layout, index.attributes));

    // Controls the accessibility tree hides behind a stale aria-hidden or inert
    // (a closed modal's, #190) are read from the DOM rather than lost.
    const fallback = domFallback(nodes, index);
    if (fallback !== undefined) nodes.push(...fallback.nodes);
    const domFallbackReason = fallback?.reason;

    for (const node of nodes) {
      if (node.name.length > 0 || !ICON_ROLES.has(node.role) || node.backendNodeId === undefined) {
        continue;
      }
      const place = index.dom.get(node.backendNodeId);
      const icon = place === undefined ? undefined : iconName(place.tree, place.index);
      if (icon !== undefined) node.icon = icon;
    }

    return {
      doc: this.doc,
      v: this.v,
      url: this.page.url(),
      title: await this.page.title(),
      nodes,
      ...(index.canvas > 0 ? { canvas: index.canvas } : {}),
      ...(index.svg > 0 ? { svg: index.svg } : {}),
      ...(index.clickable > 0 ? { clickable: index.clickable } : {}),
      ...(domFallbackReason !== undefined ? { domFallback: domFallbackReason } : {}),
    };
  }

  drainBlocked(): BlockedWrite[] {
    return this.blocked.splice(0);
  }

  /**
   * In `readOnly: "actions"`, let the next actions' writes through (an
   * opted-in control) or refuse them again. The same browser and session
   * either way: a second browser would race a rotating refresh token.
   */
  allowWrites(allowed: boolean): void {
    if (this.actionGuard !== undefined) this.actionGuard.paused = allowed;
  }

  pending(): PendingRequest[] {
    const now = Date.now();
    const pending: PendingRequest[] = [];

    for (const [requestId, request] of this.inflight) {
      const age = now - request.startedAt;
      const done =
        request.dataAt === undefined
          ? age > STALL_MS
          : now - request.dataAt > BODY_IDLE_MS || age > BODY_MAX_MS;
      if (done) {
        // Not an end the page reacts to, so it does not extend the chain.
        this.inflight.delete(requestId);
        continue;
      }
      pending.push({ url: request.url, type: request.type, ageMs: age });
    }

    return pending;
  }

  async dispatch(action: Action): Promise<DispatchResult> {
    this.kickAt = Date.now();
    if (this.actionGuard !== undefined) {
      this.actionGuard.on = true;
      this.actionGuard.pageSite ??= siteOfHost(this.page.url());
    }
    const beforeUrl = this.page.url();
    const beforeDoc = this.doc;
    const networkMark = this.networkSeq;
    this.downloadStarted = false;
    this.downloadPromise = undefined;
    this.lastDownload = undefined;

    switch (action.do) {
      case "click":
        await this.settleAction(() => this.click(action.backendNodeId));
        break;
      case "fill":
        await this.fill(action.backendNodeId, action.value);
        break;
      case "select":
        await this.select(action.backendNodeId, action.value);
        break;
      case "check":
        await this.settleAction(() => this.setChecked(action.backendNodeId, true));
        break;
      case "uncheck":
        await this.settleAction(() => this.setChecked(action.backendNodeId, false));
        break;
      case "press":
        if (action.backendNodeId !== undefined) {
          await this.focus(action.backendNodeId);
        }
        await this.settleAction(() => this.page.keyboard.press(action.key));
        break;
    }

    await this.finishNetwork(networkMark);

    this.v += 1;
    const effects = this.effectsSince(networkMark, action, beforeUrl, beforeDoc);
    // A site often fetches a PDF and then clicks a blob link, so the download
    // starts after the action returns. Wait when the action fetched something
    // that looks like a file, not on every click.
    const downloadLike = effects.some(
      (effect) =>
        effect.kind === "network" &&
        (effect.mime_type?.includes("pdf") === true ||
          effect.mime_type?.includes("octet-stream") === true ||
          /\/pdf(\?|$)/.test(effect.url)),
    );
    const download =
      this.downloadStarted || downloadLike ? await this.waitForDownload(3_000) : undefined;

    return {
      ok: true,
      doc: this.doc,
      v: this.v,
      url: this.page.url(),
      title: await this.page.title(),
      effects,
      ...(download !== undefined ? { download } : {}),
    };
  }

  async evaluate<T>(expression: string): Promise<T> {
    try {
      return (await this.page.evaluate(expression)) as T;
    } catch (error) {
      throw new EngineError("evaluate_failed", "page evaluation failed", {
        cause: error,
      });
    }
  }

  async screenshot(): Promise<Uint8Array> {
    // CSS pixels: a 2x display would otherwise send four times the bytes.
    return this.page.screenshot({ type: "png", scale: "css" });
  }

  /**
   * Stream the page as JPEG frames, for a person watching the run.
   *
   * Chrome sends a frame only when the page repaints, so an idle page costs
   * nothing. The stream uses its own DevTools session, so it never interleaves
   * with the commands that drive the page. Returns the stop function.
   */
  async screencast(
    onFrame: (frame: ScreencastFrame) => void,
    options: ScreencastOptions = {},
  ): Promise<() => Promise<void>> {
    const session = await this.context.newCDPSession(this.page);

    session.on("Page.screencastFrame", (event) => {
      const { data, sessionId, metadata } = event as unknown as {
        data: string;
        sessionId: number;
        metadata: { deviceWidth: number; deviceHeight: number };
      };
      void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      onFrame({
        data,
        width: Math.round(metadata.deviceWidth),
        height: Math.round(metadata.deviceHeight),
        url: this.page.url(),
      });
    });

    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: options.quality ?? 60,
      maxWidth: options.maxWidth ?? 1280,
      maxHeight: options.maxHeight ?? 800,
    });

    const onNavigate = (frame: Frame): void => {
      if (frame === this.page.mainFrame()) options.onNavigate?.(frame.url());
    };
    this.page.on("framenavigated", onNavigate);

    return async () => {
      this.page.off("framenavigated", onNavigate);
      await session.send("Page.stopScreencast").catch(() => {});
      await session.detach().catch(() => {});
    };
  }

  async persistSession(): Promise<void> {
    if (this.sessionPath === undefined) return;
    try {
      const state = (await this.context.storageState()) as SessionState;
      const key = JSON.stringify(state);
      if (key === this.savedSession) return;
      saveSessionBack(this.sessionPath, state);
      this.savedSession = key;
    } catch {
      // A closed context or an unwritable file keeps the saved session as it was.
    }
  }

  async close(): Promise<void> {
    if (this.sessionPath !== undefined) {
      const path = this.sessionPath;
      this.sessionPath = undefined;
      // A token refresh still in flight rotates the cookie on the server; save
      // before it lands and the file holds a token the server already spent.
      const deadline = Date.now() + 3_000;
      while (this.pending().length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      try {
        saveSessionBack(path, (await this.context.storageState()) as SessionState);
      } catch {
        // A closed context or an unwritable file keeps the saved session as it was.
      }
    }
    try {
      if (this.ownsBrowser) await this.browser.close();
      else await this.context.close();
    } catch {
      // Closing an already-closed browser is a no-op.
    }
  }

  private async resolveObject(backendNodeId: number): Promise<string> {
    let resolved: ResolvedNode;

    try {
      resolved = (await this.cdp.send("DOM.resolveNode", {
        backendNodeId,
      })) as unknown as ResolvedNode;
    } catch (error) {
      throw new EngineError("not_found", `no DOM node with backend id ${backendNodeId}`, {
        cause: error,
      });
    }

    const objectId = resolved.object.objectId;
    if (objectId === undefined) {
      throw new EngineError("not_found", `no DOM node with backend id ${backendNodeId}`);
    }

    return objectId;
  }

  private async callOn<T>(
    objectId: string,
    functionDeclaration: string,
    args: Array<{ value: unknown }>,
  ): Promise<T> {
    const response = (await this.cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: args,
      returnByValue: true,
    })) as unknown as CallResult;

    if (response.exceptionDetails !== undefined) {
      throw new EngineError("evaluate_failed", exceptionMessage(response.exceptionDetails));
    }

    return response.result.value as T;
  }

  private effectsSince(
    mark: number,
    action: Action,
    beforeUrl: string,
    beforeDoc: number,
  ): Effect[] {
    const effects: Effect[] = [];

    if (this.doc !== beforeDoc || this.page.url() !== beforeUrl) {
      effects.push({
        kind: "navigation",
        from: beforeUrl,
        to: this.page.url(),
        doc: this.doc,
      });
    }

    for (const requestId of this.networkOrder) {
      const seq = this.networkSeqOf.get(requestId);
      if (seq === undefined || seq < mark) continue;

      const effect = this.network.get(requestId);
      if (effect !== undefined) effects.push(effect);
    }

    if (action.do === "fill" || action.do === "select") {
      effects.push({
        kind: "value",
        backendNodeId: action.backendNodeId,
        value: action.value,
      });
    }

    return effects;
  }

  /**
   * Track a request settle should wait on: one the latest navigation or action
   * caused, directly or through a chain (the refresh call, then the list call
   * it unlocks). A poll or a tracker that starts while the page is idle is
   * background traffic and is never tracked.
   */
  private trackInflight(event: RequestEvent): void {
    if (event.type === undefined || !SETTLE_TYPES.has(event.type)) return;
    const now = Date.now();
    // A redirect reuses the request id; the wait started with the first hop.
    const previous = this.inflight.get(event.requestId);
    const caused =
      previous !== undefined ||
      now - this.kickAt <= KICK_GRACE_MS ||
      now - this.causedEndAt <= CHAIN_GRACE_MS ||
      this.inflight.size > 0;
    if (!caused) return;
    this.inflight.set(event.requestId, {
      url: event.request.url,
      type: event.type,
      startedAt: previous?.startedAt ?? now,
    });
  }

  private endInflight(requestId: string): void {
    if (this.inflight.delete(requestId)) this.causedEndAt = Date.now();
  }

  private recordRequest(event: RequestEvent): void {
    this.trackInflight(event);
    const effect: NetworkEffect = {
      kind: "network",
      method: event.request.method,
      url: event.request.url,
    };

    if (event.type !== undefined) effect.resource_type = event.type;

    if (event.request.postData !== undefined) {
      const body = parseJsonBody(event.request.postData);
      if (body !== undefined) effect.request_body = body;
    } else if (event.request.hasPostData === true) {
      this.captureRequestBody(event.requestId, effect);
    }

    this.captureAuth(event, effect);

    this.network.set(event.requestId, effect);
    this.networkOrder.push(event.requestId);
    this.networkSeqOf.set(event.requestId, this.networkSeq);
    this.networkSeq += 1;

    if (this.networkOrder.length > 500) {
      const oldest = this.networkOrder.shift();
      if (oldest !== undefined) {
        this.network.delete(oldest);
        this.networkSeqOf.delete(oldest);
      }
    }
  }

  private recordResponse(event: ResponseEvent): void {
    const inflight = this.inflight.get(event.requestId);
    if (inflight !== undefined) {
      // A stream never finishes, so it is not data the page waits on.
      if (STREAMING_MIME.test(event.response.mimeType ?? "")) this.inflight.delete(event.requestId);
      else inflight.dataAt = Date.now();
    }

    const effect = this.network.get(event.requestId);
    if (effect === undefined) return;

    effect.status = event.response.status;
    if (event.response.mimeType !== undefined) effect.mime_type = event.response.mimeType;
  }

  /**
   * Note how a write authenticated. The header's token is looked up in the
   * page's storage and only the location is kept, so a lifted op can read a
   * fresh token later and the secret never lands in a trace or a map.
   */
  private captureAuth(event: RequestEvent, effect: NetworkEffect): void {
    const raw = Object.entries(event.request.headers ?? {}).find(
      ([name]) => name.toLowerCase() === "authorization",
    )?.[1];
    if (raw === undefined || raw === "") return;

    const space = raw.indexOf(" ");
    const scheme = space > 0 ? raw.slice(0, space) : "";
    const token = space > 0 ? raw.slice(space + 1) : raw;
    effect.auth = { header: "authorization", scheme };

    const capture = (async () => {
      try {
        // Every API call carries the same token, so look it up once.
        let found = this.authLocations.get(token);
        if (found === undefined) {
          found = await this.evaluate<AuthLocation | null>(findAuthExpression(token));
          this.authLocations.set(token, found);
        }
        if (found !== null) effect.auth = { header: "authorization", scheme, ...found };
      } catch {
        // The page moved on; the effect keeps the header and scheme only.
      }
    })();

    this.requestCaptures.set(`${event.requestId}:auth`, capture);
    void capture.finally(() => {
      this.requestCaptures.delete(`${event.requestId}:auth`);
    });
  }

  /**
   * CDP only inlines a small request body in `requestWillBeSent`; a larger one
   * has to be asked for by id. This is the body a lifted write needs to replay.
   */
  private captureRequestBody(requestId: string, effect: NetworkEffect): void {
    const capture = (async () => {
      try {
        const result = (await this.cdp.send("Network.getRequestPostData", {
          requestId,
        })) as unknown as RequestBodyResult;

        const body = parseJsonBody(result.postData);
        if (body !== undefined) effect.request_body = body;
      } catch {
        // The body was already evicted; the effect is still attributed.
      }
    })();

    this.requestCaptures.set(requestId, capture);
    void capture.finally(() => {
      this.requestCaptures.delete(requestId);
    });
  }

  /**
   * Fetch a JSON response body while CDP still holds it.
   *
   * `loadingFinished` is the last moment the body is guaranteed to be
   * available, so the capture starts there and the action awaits it before
   * returning effects.
   */
  private captureBody(event: LoadingFinishedEvent): void {
    const effect = this.network.get(event.requestId);
    if (effect === undefined || !isJsonMime(effect.mime_type)) return;

    const capture = (async () => {
      try {
        const result = (await this.cdp.send("Network.getResponseBody", {
          requestId: event.requestId,
        })) as unknown as ResponseBodyResult;

        const text = result.base64Encoded
          ? Buffer.from(result.body, "base64").toString("utf8")
          : result.body;

        const body = parseJsonBody(text);
        if (body !== undefined) effect.response_body = body;
      } catch {
        // Redirects and evicted bodies have no readable body; status remains.
      }
    })();

    this.responseCaptures.set(event.requestId, capture);
    void capture.finally(() => {
      this.responseCaptures.delete(event.requestId);
    });
  }

  async drainApiCalls(): Promise<NetworkEffect[]> {
    const mark = this.apiMark;
    this.apiMark = this.networkSeq;
    await this.finishNetwork(mark);

    const calls: NetworkEffect[] = [];
    for (const requestId of this.networkOrder) {
      const seq = this.networkSeqOf.get(requestId);
      if (seq === undefined || seq < mark) continue;
      const effect = this.network.get(requestId);
      if (effect?.resource_type === "XHR" || effect?.resource_type === "Fetch") calls.push(effect);
    }
    return calls;
  }

  /** Wait for the body captures that belong to the action starting at `mark`. */
  private async finishNetwork(mark: number): Promise<void> {
    const pending: Promise<void>[] = [];

    for (const requestId of this.networkOrder) {
      const seq = this.networkSeqOf.get(requestId);
      if (seq === undefined || seq < mark) continue;

      const request = this.requestCaptures.get(requestId);
      if (request !== undefined) pending.push(request);

      const auth = this.requestCaptures.get(`${requestId}:auth`);
      if (auth !== undefined) pending.push(auth);

      const response = this.responseCaptures.get(requestId);
      if (response !== undefined) pending.push(response);
    }

    await Promise.all(pending);
  }

  /** Focus a node before a key press. */
  private async focus(backendNodeId: number): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);
    await this.assertEnabled(objectId, backendNodeId);

    try {
      await this.callOn(
        objectId,
        `function () {
          if (typeof this.scrollIntoView === "function") {
            this.scrollIntoView({ block: "center", inline: "center" });
          }
          if (typeof this.focus === "function") {
            this.focus();
          }
        }`,
        [],
      );
    } catch {
      // A node without focus support still receives the key press.
    }
  }

  /**
   * A disabled control is not clickable.
   *
   * Tailwind's `disabled:pointer-events-none` makes the hit-test land on the
   * element behind the button, so without this check a disabled button is
   * reported as "covered" by an opaque node id. The caller needs to know the
   * control is disabled, not that something covers it.
   */
  private async assertEnabled(objectId: string, backendNodeId: number): Promise<void> {
    const disabled = await this.callOn<boolean>(
      objectId,
      `function () {
        if ("disabled" in this && this.disabled === true) return true;
        return this.getAttribute?.("aria-disabled") === "true";
      }`,
      [],
    );

    if (disabled) {
      throw new EngineError("disabled", `node ${backendNodeId} is disabled`);
    }
  }

  private async click(backendNodeId: number): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);

    try {
      // Centre the node, not just bring it into view: a button at the bottom
      // edge has its centre outside the viewport, and the hit-test then lands
      // on whatever is at the clamped point.
      await this.callOn(
        objectId,
        `function () {
          if (typeof this.scrollIntoView === "function") {
            this.scrollIntoView({ block: "center", inline: "center" });
          }
        }`,
        [],
      );
    } catch {
      // A node without a layout box reports a zero rect below.
    }

    const rect = await this.callOn<{
      x: number;
      y: number;
      width: number;
      height: number;
    }>(
      objectId,
      `function () {
        const r = this.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }`,
      [],
    );

    if (rect.width === 0 || rect.height === 0) {
      throw new EngineError("not_interactive", `node ${backendNodeId} has no layout box`, {
        details: { reason: "no_layout_box" },
      });
    }

    await this.assertEnabled(objectId, backendNodeId);

    const viewport = await this.evaluate<{
      width: number;
      height: number;
      scrollX: number;
      scrollY: number;
    }>(
      "({ width: window.innerWidth, height: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY })",
    );

    // A button at the bottom edge cannot be centred when the page is already
    // scrolled to the end. Click the centre of the visible part instead.
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(viewport.width, rect.x + rect.width);
    const bottom = Math.min(viewport.height, rect.y + rect.height);

    if (right <= left || bottom <= top) {
      throw new EngineError("not_interactive", `node ${backendNodeId} is outside the viewport`, {
        details: { reason: "outside_viewport" },
      });
    }

    const x = Math.round((left + right) / 2);
    const y = Math.round((top + bottom) / 2);

    let hit: { backendNodeId?: number };

    try {
      // DOM.getNodeForLocation takes document coordinates; the mouse takes
      // viewport coordinates. Without the scroll offset a scrolled page
      // reports the node above the target as the blocker.
      hit = (await this.cdp.send("DOM.getNodeForLocation", {
        x: x + viewport.scrollX,
        y: y + viewport.scrollY,
        includeUserAgentShadowDOM: false,
      })) as unknown as { backendNodeId?: number };
    } catch (error) {
      throw new EngineError(
        "not_interactive",
        `hit-test failed at ${x},${y}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { x, y, reason: "hit_test_failed" } },
      );
    }

    const blocker = hit.backendNodeId;

    if (blocker !== undefined && blocker !== backendNodeId) {
      const related =
        (await this.contains(backendNodeId, blocker)) ||
        (await this.ancestorsOf(backendNodeId)).has(blocker);

      if (!related) {
        const info = await this.describeBackend(blocker);
        throw new EngineError("not_interactive", `node ${backendNodeId} is covered by ${blocker}`, {
          details: {
            blockerBackendNodeId: blocker,
            ...(info.tag !== undefined ? { blockerTag: info.tag } : {}),
            ...(info.domId !== undefined ? { blockerDomId: info.domId } : {}),
            ...(info.className !== undefined ? { blockerClass: info.className } : {}),
            ...(info.text !== undefined ? { blockerText: info.text } : {}),
          },
        });
      }
    }

    await this.page.mouse.click(x, y);
  }

  /**
   * Run an action that may navigate, and wait for the new document.
   *
   * The navigation waiter is installed *before* the action: a click can start
   * and commit a navigation before a listener installed afterwards runs, and
   * then the caller snapshots the old page. A non-navigating click (a modal,
   * a menu) resolves after a short cap instead of the full timeout. We do not
   * wait for networkidle: Playwright defines it as 500ms of quiet, which adds
   * half a second to every click. `dispatch` awaits the requests it captured,
   * and an op that needs a later state declares `await_state`.
   */
  private async settleAction(action: () => Promise<void>): Promise<void> {
    const navigated = new Promise<void>((resolve) => {
      const onNavigated = (frame: Frame): void => {
        if (frame === this.page.mainFrame()) {
          this.page.off("framenavigated", onNavigated);
          resolve();
        }
      };

      // Install the listener before the action: a click can commit a
      // navigation before a listener installed afterwards runs.
      this.page.on("framenavigated", onNavigated);
      setTimeout(() => {
        this.page.off("framenavigated", onNavigated);
        resolve();
      }, 500);
    });

    await action();
    await navigated;
    await this.page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
  }

  /** DOM facts about a node, for a blocker that has no semantic ref. */
  private async describeBackend(backendNodeId: number): Promise<{
    tag?: string;
    domId?: string;
    className?: string;
    text?: string;
  }> {
    try {
      const resolved = (await this.cdp.send("DOM.resolveNode", {
        backendNodeId,
      })) as unknown as ResolvedNode;
      const objectId = resolved.object.objectId;
      if (objectId === undefined) return {};

      return await this.callOn<{
        tag?: string;
        domId?: string;
        className?: string;
        text?: string;
      }>(
        objectId,
        `function () {
          const text = String(this.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 80);
          return {
            tag: this.tagName,
            domId: this.id || undefined,
            className: typeof this.className === "string" ? this.className.slice(0, 80) : undefined,
            text: text || undefined,
          };
        }`,
        [],
      );
    } catch {
      return {};
    }
  }

  private async contains(target: number, candidate: number): Promise<boolean> {
    const described = (await this.cdp.send("DOM.describeNode", {
      backendNodeId: target,
      depth: -1,
    })) as unknown as { node: DescribedNode };

    return collectBackendIds(described.node).has(candidate);
  }

  private async ancestorsOf(backendNodeId: number): Promise<Set<number>> {
    const ids = new Set<number>([backendNodeId]);
    let current = backendNodeId;

    for (let depth = 0; depth < 8; depth += 1) {
      const described = (await this.cdp.send("DOM.describeNode", {
        backendNodeId: current,
        depth: 0,
      })) as unknown as { node: { parentId?: number } };

      const parentId = described.node.parentId;
      if (parentId === undefined) break;

      const parent = (await this.cdp.send("DOM.describeNode", {
        nodeId: parentId,
        depth: 0,
      })) as unknown as { node: { backendNodeId?: number } };

      const parentBackend = parent.node.backendNodeId;
      if (parentBackend === undefined) break;

      ids.add(parentBackend);
      current = parentBackend;
    }

    return ids;
  }

  /**
   * Set files on a file input.
   *
   * A styled "Choose file" control is usually a button or label, with the
   * real `<input type="file">` hidden nearby. Setting files on the button does
   * nothing, so fall back to the first file input on the page.
   */
  async setFiles(backendNodeId: number, files: string[]): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);

    const isFile = await this.callOn<boolean>(
      objectId,
      `function () {
        return this instanceof HTMLInputElement && this.type === "file";
      }`,
      [],
    );

    if (isFile) {
      await this.cdp.send("DOM.setFileInputFiles", { files, backendNodeId });
      return;
    }

    const document = (await this.cdp.send("DOM.getDocument", { depth: 0 })) as unknown as {
      root: { nodeId: number };
    };
    const found = (await this.cdp.send("DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector: 'input[type="file"]',
    })) as unknown as { nodeId?: number };

    if (found.nodeId === undefined || found.nodeId === 0) {
      throw new EngineError("file_input_not_found", "no file input on the page");
    }

    const described = (await this.cdp.send("DOM.describeNode", {
      nodeId: found.nodeId,
      depth: 0,
    })) as unknown as { node?: { backendNodeId?: number } };

    const target = described.node?.backendNodeId;
    if (target === undefined) {
      throw new EngineError("file_input_not_found", "no file input on the page");
    }

    await this.cdp.send("DOM.setFileInputFiles", { files, backendNodeId: target });
  }

  /** Wait for a download that starts after the action returns. */
  private async waitForDownload(ms: number): Promise<DownloadInfo | undefined> {
    if (this.lastDownload !== undefined) {
      const info = this.lastDownload;
      this.lastDownload = undefined;
      return info;
    }

    if (this.downloadPromise !== undefined) {
      return Promise.race([
        this.downloadPromise,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms)),
      ]);
    }

    return new Promise((resolve) => {
      const waiter = (info: DownloadInfo | undefined): void => {
        clearTimeout(timer);
        this.downloadWaiters = this.downloadWaiters.filter((candidate) => candidate !== waiter);
        resolve(info);
      };
      const timer = setTimeout(() => {
        this.downloadWaiters = this.downloadWaiters.filter((candidate) => candidate !== waiter);
        resolve(undefined);
      }, ms);
      this.downloadWaiters.push(waiter);
    });
  }

  /** The current value of a form control, for a ref read. */
  async readValue(backendNodeId: number): Promise<string | undefined> {
    const objectId = await this.resolveObject(backendNodeId);

    return this.callOn<string | undefined>(
      objectId,
      `function () {
        if (
          this instanceof HTMLInputElement ||
          this instanceof HTMLTextAreaElement ||
          this instanceof HTMLSelectElement
        ) {
          return this.value;
        }
        if (this.getAttribute?.("role") === "combobox") {
          return (this.textContent ?? "").trim();
        }
        const aria = this.getAttribute?.("aria-valuetext") ?? this.getAttribute?.("aria-valuenow");
        return aria === null || aria === undefined ? undefined : String(aria);
      }`,
      [],
    );
  }

  private async fill(backendNodeId: number, value: string): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);

    const isFile = await this.callOn<boolean>(
      objectId,
      `function () {
        return this instanceof HTMLInputElement && this.type === "file";
      }`,
      [],
    );

    if (isFile) {
      await this.cdp.send("DOM.setFileInputFiles", {
        files: [value],
        backendNodeId,
      });
      return;
    }

    await this.callOn(
      objectId,
      `function () {
        if ("value" in this) {
          this.value = "";
        }
      }`,
      [],
    );

    await this.cdp.send("DOM.focus", { backendNodeId }).catch(() => {
      throw new EngineError("not_interactive", `node ${backendNodeId} is not focusable`, {
        details: { reason: "not_focusable" },
      });
    });
    await this.page.keyboard.insertText(value).catch(() => {
      throw new EngineError("not_interactive", `node ${backendNodeId} did not accept text`, {
        details: { reason: "not_focusable" },
      });
    });
  }

  private async select(backendNodeId: number, value: string): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);

    const native = await this.callOn<boolean>(
      objectId,
      `function () { return this instanceof HTMLSelectElement; }`,
      [],
    );

    if (!native) {
      await this.selectCustom(backendNodeId, value);
      return;
    }

    // The option's value wins; its visible label is the fallback, matching
    // how the custom-combobox path and a person read the control.
    const picked = await this.callOn<{ ok: boolean; options: string[] }>(
      objectId,
      `function (value) {
        const options = Array.from(this.options);
        const label = (option) => (option.label || option.textContent || "").trim();
        const wanted = value.trim().toLowerCase();
        const match =
          options.find((option) => option.value === value) ??
          options.find((option) => label(option) === value.trim()) ??
          options.find((option) => label(option).toLowerCase() === wanted);
        if (!match) {
          return {
            ok: false,
            options: options.map((option) =>
              label(option) === option.value ? option.value : label(option) + " (" + option.value + ")",
            ),
          };
        }
        this.value = match.value;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, options: [] };
      }`,
      [{ value }],
    );

    if (!picked.ok) {
      throw new EngineError("option_not_found", `no option with value or label "${value}"`, {
        details: { options: picked.options },
      });
    }
  }

  /**
   * Choose an option in a custom combobox.
   *
   * React component libraries (Radix, shadcn, Headless UI) render a button
   * with `role="combobox"` and a portal listbox, not a native `<select>`.
   * Setting `.value` does nothing there. Open the control, find the option by
   * its visible text, and click its centre.
   */
  private async selectCustom(backendNodeId: number, value: string): Promise<void> {
    await this.click(backendNodeId);
    await this.page.waitForTimeout(200);

    const found = await this.evaluate<{
      point?: { x: number; y: number };
      options: string[];
    }>(
      `(() => {
        const wanted = ${JSON.stringify(value)}.toLowerCase();
        const options = Array.from(document.querySelectorAll('[role="option"]'));
        const names = options.map((node) => (node.textContent ?? "").trim());
        const exact = options.find(
          (node) => (node.textContent ?? "").trim().toLowerCase() === wanted,
        );
        const match =
          exact ??
          options.find((node) => (node.textContent ?? "").trim().toLowerCase().includes(wanted));
        if (!match) return { options: names };
        match.scrollIntoView({ block: "center", inline: "center" });
        const rect = match.getBoundingClientRect();
        return { point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, options: names };
      })()`,
    );

    if (found.point === undefined) {
      await this.page.keyboard.press("Escape").catch(() => {});
      throw new EngineError("option_not_found", `no option "${value}"`, {
        details: { options: found.options },
      });
    }

    await this.page.mouse.click(found.point.x, found.point.y);
    await this.page.waitForTimeout(150);
  }

  /**
   * Check or uncheck through a real click, never by assigning `.checked`:
   * React controlled inputs listen for the click, and restore the old value on
   * the next render when only `.checked` and a change event are set. A click
   * on a box that is already in the wanted state would undo it, so the click
   * only happens when the state differs, and the state is read back after.
   */
  private async setChecked(backendNodeId: number, checked: boolean): Promise<void> {
    const objectId = await this.resolveObject(backendNodeId);
    const current = await this.callOn<boolean | null>(
      objectId,
      `function () {
        if (this instanceof HTMLInputElement) return this.checked;
        const aria = this.getAttribute("aria-checked");
        return aria === null ? null : aria === "true";
      }`,
      [],
    );

    if (current === null) {
      throw new EngineError("not_interactive", `node ${backendNodeId} is not a checkbox`, {
        details: { reason: "not_checkable" },
      });
    }
    if (current === checked) return;

    // HTMLElement.click() fires the full click sequence even for a visually
    // hidden input behind a styled label, which a pointer click cannot reach.
    await this.callOn(objectId, `function () { this.click(); }`, []);
    await this.page.waitForTimeout(0);

    const after = await this.callOn<boolean | null>(
      objectId,
      `function () {
        if (this instanceof HTMLInputElement) return this.checked;
        return this.getAttribute("aria-checked") === "true";
      }`,
      [],
    );
    if (after !== checked) {
      throw new EngineError(
        "not_interactive",
        `the checkbox stayed ${checked ? "unchecked" : "checked"} after a click; the app did not accept the change`,
        { details: { reason: "state_unchanged" } },
      );
    }
  }
}

/** The thrown error's own message, not CDP's generic "Uncaught". */
function exceptionMessage(details: NonNullable<CallResult["exceptionDetails"]>): string {
  const description = details.exception?.description;
  if (description !== undefined && description.length > 0) {
    const first = description.split("\n")[0] ?? description;
    return first.replace(/^(Error|TypeError|RangeError): /, "");
  }
  return details.text ?? "callFunctionOn failed";
}

function parseJsonBody(text: string): unknown {
  if (text.length === 0 || text.length > MAX_BODY_CHARS) return undefined;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isJsonMime(mime: string | undefined): boolean {
  return mime?.includes("json") === true;
}

function indexSnapshot(snapshot: DomSnapshotResult): SnapshotIndex {
  const layout = new Map<number, LayoutInfo>();
  const attributes = new Map<number, Record<string, string>>();
  const dom = new Map<number, { tree: DomTree; index: number }>();
  const canvases: number[] = [];
  const drawings: number[] = [];
  const clickables: number[] = [];

  for (const document of snapshot.documents) {
    const nodes = document.nodes;
    const boxes = document.layout;
    const parents = nodes.parentIndex ?? [];
    const tree: DomTree = {
      nodeName: [],
      value: [],
      attributes: [],
      children: [],
      parents,
      backendIds: nodes.backendNodeId,
    };

    // Attributes exist for hidden nodes too, including closed-select options.
    nodes.backendNodeId.forEach((backendNodeId, index) => {
      const parsed = attributesFor(nodes.attributes?.[index], snapshot.strings);
      if (Object.keys(parsed).length > 0) attributes.set(backendNodeId, parsed);

      const name = stringAt(snapshot.strings, nodes.nodeName?.[index]) ?? "";
      tree.nodeName[index] = name;
      tree.value[index] = stringAt(snapshot.strings, nodes.nodeValue?.[index]);
      tree.attributes[index] = parsed;
      tree.children[index] ??= [];
      const parent = nodes.parentIndex?.[index];
      if (parent !== undefined && parent >= 0) {
        const siblings = tree.children[parent] ?? [];
        siblings.push(index);
        tree.children[parent] = siblings;
      }
      dom.set(backendNodeId, { tree, index });
      if (name === "CANVAS") canvases.push(backendNodeId);
      if (name.toLowerCase() === "svg" && isDrawing(tree, parents, index)) {
        drawings.push(backendNodeId);
      }
    });

    // React and most frameworks attach their listeners to the root container,
    // so `body` and its direct children always look clickable.
    const shell = new Set<number>();
    nodes.nodeName?.forEach((nameIndex, index) => {
      const name = stringAt(snapshot.strings, nameIndex);
      if (name === "BODY" || name === "HTML") shell.add(index);
    });
    // isClickable covers listeners and links; a plain button, select or text
    // field has neither, yet is a control, so native controls count too.
    const listed = new Set(nodes.isClickable?.index ?? []);
    tree.nodeName.forEach((name, index) => {
      const native = NATIVE_CONTROLS.has(name.toUpperCase());
      if (!native && !listed.has(index)) return;
      const type = tree.attributes[index]?.type?.toLowerCase();
      if (native && type === "hidden") return;
      const parent = parents[index];
      if (shell.has(index) || (parent !== undefined && shell.has(parent))) return;
      const backendNodeId = nodes.backendNodeId[index];
      if (backendNodeId !== undefined) clickables.push(backendNodeId);
    });

    boxes.nodeIndex.forEach((nodeIndex, position) => {
      const backendNodeId = nodes.backendNodeId[nodeIndex];
      const bounds = boxes.bounds[position];
      if (backendNodeId === undefined || bounds === undefined) return;

      const styles = boxes.styles?.[position];

      layout.set(backendNodeId, {
        bounds: {
          x: bounds[0] ?? 0,
          y: bounds[1] ?? 0,
          width: bounds[2] ?? 0,
          height: bounds[3] ?? 0,
        },
        display: styleValue(snapshot.strings, styles?.[0]),
        visibility: styleValue(snapshot.strings, styles?.[1]),
        opacity: styleValue(snapshot.strings, styles?.[2], "1"),
      });
    });
  }

  const canvas = canvases.filter((id) => {
    const info = layout.get(id);
    return (
      info !== undefined &&
      info.bounds.width > 0 &&
      info.bounds.height > 0 &&
      info.display !== "none" &&
      info.visibility !== "hidden" &&
      Number(info.opacity) > 0
    );
  }).length;

  // A chart library draws an aria-hidden <svg> (MUI X, Recharts, Nivo), so it
  // is not in the accessibility tree either. Small ones are icons and badges.
  const svg = drawings.filter((id) => {
    const info = layout.get(id);
    return (
      info !== undefined &&
      info.bounds.width >= MIN_DRAWING.width &&
      info.bounds.height >= MIN_DRAWING.height &&
      info.display !== "none" &&
      info.visibility !== "hidden" &&
      Number(info.opacity) > 0
    );
  }).length;

  const clickableIds = clickables.filter((id) => {
    const info = layout.get(id);
    return (
      info !== undefined &&
      info.bounds.width > 0 &&
      info.bounds.height > 0 &&
      info.display !== "none" &&
      info.visibility !== "hidden" &&
      Number(info.opacity) > 0
    );
  });

  return {
    layout,
    attributes,
    dom,
    canvas,
    svg,
    clickable: clickableIds.length,
    clickableIds,
  };
}

/**
 * Invisible characters a name carries from the page's text: zero-width space,
 * word joiner, byte-order mark, and direction marks. Joiners (U+200C, U+200D)
 * are kept: Persian, Indic scripts and emoji sequences need them.
 */
const INVISIBLE = /[\u200B\u200E\u200F\u2060\uFEFF]/g;

/** A name as a person reads it. Locators are compared with the same cleaning. */
export function cleanName(name: string): string {
  return name.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
}

/** Roles whose presence means the page is busy or shows a real modal on purpose. */
const BLOCKING_ROLES = new Set(["dialog", "alertdialog", "progressbar"]);

/**
 * When to read controls from the DOM, and which. Only when hidden controls
 * are the page, not a sideshow: the tree has no control, or at least three
 * clickables, and most of them, sit under an `aria-hidden` or `inert`
 * ancestor. A visible dialog or progress bar in the tree means the app hides
 * the rest on purpose (a real modal, a saving overlay), so nothing is added.
 */
function domFallback(
  nodes: SemanticNode[],
  index: SnapshotIndex,
): { nodes: SemanticNode[]; reason: string } | undefined {
  if (index.clickableIds.length === 0) return undefined;
  if (nodes.some((node) => node.visible && BLOCKING_ROLES.has(node.role))) return undefined;

  const treeIds = new Set(
    nodes
      .filter((node) => node.visible && isActionableRole(node.role))
      .map((node) => node.backendNodeId),
  );
  const hidden = index.clickableIds.filter((id) => !treeIds.has(id) && hiddenAncestor(index, id));
  const fallback =
    treeIds.size === 0 || (hidden.length >= 3 && hidden.length * 2 > index.clickableIds.length);
  if (!fallback) return undefined;

  // With some controls in the tree, add only the hidden ones; with none, any.
  const candidates =
    treeIds.size === 0 ? index.clickableIds.filter((id) => !treeIds.has(id)) : hidden;
  const fromDom = domNodes(index, candidates).filter((node) => isActionableRole(node.role));
  if (fromDom.length === 0) return undefined;

  const cause = candidates.map((id) => hiddenAncestor(index, id)).find((by) => by !== undefined);
  return { nodes: fromDom, reason: cause ?? "" };
}

/**
 * Controls read from the DOM. Role comes from an explicit `role`, else the
 * tag. The name follows the accessible-name order closely enough that a
 * locator recorded now still matches once the tree can see the control:
 * `aria-labelledby`, a non-empty `aria-label`, a `<label>`, the element's
 * visible text, then `title`, `alt` or `placeholder`. A generic element (a
 * div with a listener) that contains other clickables is a wrapper, not a
 * control, and is left out.
 */
function domNodes(index: SnapshotIndex, ids: number[]): SemanticNode[] {
  const clickable = new Set(index.clickableIds);
  const nodes: SemanticNode[] = [];

  for (const backendNodeId of ids) {
    const place = index.dom.get(backendNodeId);
    const info = index.layout.get(backendNodeId);
    if (place === undefined || info === undefined) continue;
    const { tree } = place;

    const attrs = tree.attributes[place.index] ?? {};
    const tag = (tree.nodeName[place.index] ?? "").toUpperCase();
    const native = NATIVE_CONTROLS.has(tag);
    if (!native && containsClickable(tree, place.index, clickable)) continue;
    const role = domRole(tag, attrs);
    if (role === undefined) continue;

    nodes.push({
      nodeId: `dom:${backendNodeId}`,
      role,
      name: domName(index, tree, place.index, tag, attrs).slice(0, 120),
      backendNodeId,
      ignored: false,
      visible: true,
      bounds: info.bounds,
      properties: {},
      childIds: [],
      attributes: attrs,
      ...(attrs["data-testid"] !== undefined ? { test_id: attrs["data-testid"] } : {}),
      dom: true,
    });
  }

  return nodes;
}

const NATIVE_CONTROLS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

function domName(
  index: SnapshotIndex,
  tree: DomTree,
  at: number,
  tag: string,
  attrs: Record<string, string>,
): string {
  const labelledBy = attrs["aria-labelledby"]
    ?.split(/\s+/)
    .map((id) => {
      const target = elementById(tree, id);
      return target === undefined ? "" : textOf(index, tree, target);
    })
    .join(" ");
  const ariaLabel = attrs["aria-label"]?.trim();
  const field = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
  const label = field ? labelText(index, tree, at, attrs.id) : undefined;
  const type = (attrs.type ?? "").toLowerCase();
  const buttonValue =
    tag === "INPUT" && ["button", "submit", "reset"].includes(type) ? attrs.value : undefined;
  // A field's own text is its options or its value, not its name.
  const contents = field ? undefined : textOf(index, tree, at);

  const name = [
    labelledBy,
    ariaLabel,
    label,
    buttonValue,
    contents,
    attrs.title,
    attrs.alt,
    attrs.placeholder,
  ].find((candidate) => candidate !== undefined && cleanName(candidate).length > 0);
  return cleanName(name ?? "");
}

function elementById(tree: DomTree, id: string): number | undefined {
  const at = tree.attributes.findIndex((attrs) => attrs?.id === id);
  return at === -1 ? undefined : at;
}

/** A field's `<label for=id>`, or the `<label>` that wraps it, read as text. */
function labelText(
  index: SnapshotIndex,
  tree: DomTree,
  at: number,
  id: string | undefined,
): string | undefined {
  if (id !== undefined) {
    const label = tree.attributes.findIndex(
      (attrs, position) => attrs?.for === id && tree.nodeName[position]?.toUpperCase() === "LABEL",
    );
    if (label !== -1) return textOf(index, tree, label);
  }
  let current = tree.parents?.[at];
  for (let depth = 0; current !== undefined && current >= 0 && depth < 6; depth += 1) {
    if (tree.nodeName[current]?.toUpperCase() === "LABEL") return textOf(index, tree, current);
    current = tree.parents?.[current];
  }
  return undefined;
}

function containsClickable(tree: DomTree, root: number, clickable: Set<number>): boolean {
  const stack = [...(tree.children[root] ?? [])];
  for (let seen = 0; stack.length > 0 && seen < 2_000; seen += 1) {
    const at = stack.pop() as number;
    const id = tree.backendIds?.[at];
    if (id !== undefined && clickable.has(id)) return true;
    stack.push(...(tree.children[at] ?? []));
  }
  return false;
}

function domRole(tag: string, attrs: Record<string, string>): string | undefined {
  const explicit = attrs.role?.split(/\s+/)[0];
  if (explicit !== undefined && explicit.length > 0) return explicit;
  switch (tag) {
    case "A":
      return attrs.href !== undefined ? "link" : "button";
    case "BUTTON":
    case "SUMMARY":
      return "button";
    case "SELECT":
      return "combobox";
    case "TEXTAREA":
      return "textbox";
    case "INPUT": {
      const type = (attrs.type ?? "text").toLowerCase();
      if (type === "hidden") return undefined;
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      return type === "search" ? "searchbox" : "textbox";
    }
    case "LABEL":
    case "OPTION":
      return undefined;
    default:
      // A div or span with a click listener and no clickable inside: a control.
      return "button";
  }
}

/** The element's rendered text, whitespace collapsed, capped. Hidden text is left out. */
function textOf(index: SnapshotIndex, tree: DomTree, root: number): string {
  let text = "";
  const walk = (at: number, depth: number): void => {
    if (text.length > 120 || depth > 8) return;
    const name = tree.nodeName[at]?.toUpperCase();
    if (name === "SCRIPT" || name === "STYLE") return;
    if (name === "#TEXT") {
      const id = tree.backendIds?.[at];
      // A text node with no layout box is not rendered (display:none, a closed panel).
      if (id === undefined || index.layout.has(id)) text += ` ${tree.value[at] ?? ""}`;
      return;
    }
    for (const child of tree.children[at] ?? []) walk(child, depth + 1);
  };
  walk(root, 0);
  return cleanName(text);
}

/** The aria-hidden or inert ancestor that hides this element from the tree, described. */
function hiddenAncestor(index: SnapshotIndex, backendNodeId: number): string | undefined {
  const place = index.dom.get(backendNodeId);
  if (place === undefined) return undefined;
  let current: number | undefined = place.index;
  for (let depth = 0; current !== undefined && current >= 0 && depth < 60; depth += 1) {
    const attrs = place.tree.attributes[current] ?? {};
    if (attrs["aria-hidden"] === "true" || attrs.inert !== undefined) {
      return `${attrs.inert !== undefined ? "inert" : "aria-hidden"} on ${describeElement(
        place.tree.nodeName[current] ?? "",
        attrs,
      )}`;
    }
    current = place.tree.parents?.[current];
  }
  return undefined;
}

/** `#id` or `tag.class`, from page attributes made safe to print on one line. */
function describeElement(tag: string, attrs: Record<string, string>): string {
  const safe = (value: string) => value.replace(/[^\w.:-]/g, "").slice(0, 40);
  const id = attrs.id !== undefined ? safe(attrs.id) : "";
  if (id.length > 0) return `#${id}`;
  const firstClass = (attrs.class ?? "").split(/\s+/).find((token) => token.length > 0);
  const cls = firstClass !== undefined ? safe(firstClass) : "";
  return `${tag.toLowerCase()}${cls.length > 0 ? `.${cls}` : ""}`;
}

/** An <svg> at least this big is a chart or drawing, not an icon. */
const MIN_DRAWING = { width: 100, height: 40 };

/**
 * An outermost <svg> that the accessibility tree does not already list as an
 * image, and that is not the icon of a button or link.
 */
function isDrawing(tree: DomTree, parents: number[], index: number): boolean {
  const own = tree.attributes[index] ?? {};
  if (own["aria-hidden"] !== "true" && (own.role === "img" || own["aria-label"] !== undefined)) {
    return false;
  }

  let current = parents[index];
  for (let depth = 0; current !== undefined && current >= 0 && depth < 40; depth += 1) {
    const name = tree.nodeName[current]?.toLowerCase();
    const role = tree.attributes[current]?.role;
    if (name === "svg" || name === "button" || name === "a") return false;
    if (role === "button" || role === "link" || role === "menuitem" || role === "tab") return false;
    current = parents[current];
  }
  return true;
}

function stringAt(strings: string[], index: number | undefined): string | undefined {
  if (index === undefined || index < 0) return undefined;
  return strings[index];
}

function styleValue(strings: string[], index: number | undefined, fallback = ""): string {
  if (index === undefined) return fallback;
  return strings[index] ?? fallback;
}

function attributesFor(indices: number[] | undefined, strings: string[]): Record<string, string> {
  const attributes: Record<string, string> = {};
  if (indices === undefined) return attributes;

  for (let index = 0; index + 1 < indices.length; index += 2) {
    const nameIndex = indices[index];
    const valueIndex = indices[index + 1];
    if (nameIndex === undefined || valueIndex === undefined) continue;

    const name = strings[nameIndex];
    const value = strings[valueIndex];
    if (name !== undefined && value !== undefined) attributes[name] = value;
  }

  return attributes;
}

function toSemanticNode(
  node: RawAxNode,
  layout: Map<number, LayoutInfo>,
  attributes: Map<number, Record<string, string>>,
): SemanticNode {
  const properties: Record<string, string | number | boolean> = {};

  for (const property of node.properties ?? []) {
    const value = property.value?.value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      properties[property.name] = value;
    }
  }

  const result: SemanticNode = {
    nodeId: node.nodeId,
    role: typeof node.role?.value === "string" ? node.role.value : "none",
    name: cleanName(
      typeof node.name?.value === "string" ? node.name.value : String(node.name?.value ?? ""),
    ),
    ignored: node.ignored,
    visible: false,
    properties,
    childIds: node.childIds ?? [],
  };

  if (node.backendDOMNodeId === undefined) return result;

  result.backendNodeId = node.backendDOMNodeId;

  const attrs = attributes.get(node.backendDOMNodeId);
  if (attrs !== undefined) {
    result.attributes = attrs;
    if (attrs["data-testid"] !== undefined) result.test_id = attrs["data-testid"];
  }

  const info = layout.get(node.backendDOMNodeId);
  if (info === undefined) return result;

  result.bounds = info.bounds;
  result.visible =
    !node.ignored &&
    info.bounds.width > 0 &&
    info.bounds.height > 0 &&
    info.display !== "none" &&
    info.visibility !== "hidden" &&
    info.visibility !== "collapse" &&
    Number(info.opacity) > 0;

  return result;
}

function collectBackendIds(node: DescribedNode, into = new Set<number>()): Set<number> {
  if (node.backendNodeId !== undefined) into.add(node.backendNodeId);

  for (const child of node.children ?? []) {
    collectBackendIds(child, into);
  }

  return into;
}
