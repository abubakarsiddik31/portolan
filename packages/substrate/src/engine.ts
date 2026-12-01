import type { AuthSource } from "./auth.js";

export type NavigateResult = {
  url: string;
  title: string;
  status: number | null;
};

export type Bounds = {
  /** CSS pixels, in document coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
};

export type SemanticNode = {
  nodeId: string;
  role: string;
  name: string;
  /** CDP backend node id, used to dispatch an action. */
  backendNodeId?: number;
  /** The author's stable automation hook, when the node has one. */
  test_id?: string;
  /** DOM attributes for this node, when it has a layout box. */
  attributes?: Record<string, string>;
  ignored: boolean;
  /**
   * For a button, link, menuitem or tab with no accessible name: what its icon
   * says it is ("trash", "pencil"), read from the DOM. A guess, so it never
   * replaces `name`. See `iconName`.
   */
  icon?: string;
  /** False when ignored, unstyled, zero-sized, or hidden by CSS. */
  visible: boolean;
  bounds?: Bounds;
  properties: Record<string, string | number | boolean>;
  childIds: string[];
};

export type Snapshot = {
  /** Document epoch. Increments on every committed main-frame navigation. */
  doc: number;
  /** Mutation counter. Increments on every dispatched action. */
  v: number;
  url: string;
  title: string;
  nodes: SemanticNode[];
  /**
   * Visible `<canvas>` elements. Chrome leaves them out of the accessibility
   * tree, so a chart drawn on one is otherwise invisible to an agent.
   */
  canvas?: number;
  /**
   * Visible chart-sized `<svg>` drawings that are not in the accessibility
   * tree: chart libraries draw them `aria-hidden`.
   */
  svg?: number;
};

export type NetworkEffect = {
  kind: "network";
  method: string;
  url: string;
  status?: number;
  resource_type?: string;
  mime_type?: string;
  /** Parsed JSON request body, when the request had one. */
  request_body?: unknown;
  /** Parsed JSON response body, when the response had one. */
  response_body?: unknown;
  /**
   * How the request authenticated: the header and where the page keeps its
   * token. The token itself is never recorded.
   */
  auth?: AuthSource;
};

export type NavigationEffect = {
  kind: "navigation";
  from: string;
  to: string;
  doc: number;
};

export type ValueEffect = {
  kind: "value";
  backendNodeId: number;
  value: string;
};

export type Effect = NetworkEffect | NavigationEffect | ValueEffect;

export type Action =
  | { do: "click" | "check" | "uncheck"; backendNodeId: number }
  | { do: "fill" | "select"; backendNodeId: number; value: string }
  | { do: "press"; key: string; backendNodeId?: number };

export type DownloadInfo = {
  /** Server-local path the download was saved to. */
  path: string;
  /** The filename the site suggested. */
  filename: string;
};

export type DispatchResult = {
  ok: true;
  doc: number;
  v: number;
  url: string;
  title: string;
  effects: Effect[];
  download?: DownloadInfo;
};

export type EngineErrorCode =
  | "navigation_failed"
  | "not_found"
  | "not_interactive"
  | "disabled"
  | "option_not_found"
  | "file_input_not_found"
  | "evaluate_failed";

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: EngineErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options);
    this.name = "EngineError";
    this.code = code;
    this.details = options?.details ?? {};
  }
}

/**
 * The four-method browser adapter.
 *
 * This is the only place the runtime touches a rendering engine. Chromium is
 * the first implementation; Lightpanda or a remote CDP endpoint can implement
 * the same interface without changing the runtime.
 *
 * `snapshot` returns the accessibility tree merged with layout: role, name,
 * document bounds, and visibility. Ranking and refs are the next layer.
 *
 * `navigate` and `dispatch` resolve after the action's *direct* effects: a
 * committed navigation, captured response bodies, a started download. They
 **do not** wait out SPA hydration or fetch-rendered content — tier ops
 * navigate per call and hold a p50 budget. Waiting for a quiet page is the
 * substrate's job; see the quiescence contract on {@link Substrate}. A
 * snapshot taken immediately after these calls may therefore be early; take
 * it through the substrate verbs unless you want the raw page.
 */
export interface Engine {
  /** Navigate and resolve once the navigation has committed. */
  navigate(url: string): Promise<NavigateResult>;
  snapshot(): Promise<Snapshot>;
  /** Dispatch an action and resolve once its direct effects are captured. */
  dispatch(action: Action): Promise<DispatchResult>;
  /** Set files on a file input, or on the nearest file input to a trigger. */
  setFiles(backendNodeId: number, files: string[]): Promise<void>;
  /** The current value of a form control, or undefined when it has none. */
  readValue(backendNodeId: number): Promise<string | undefined>;
  evaluate<T>(expression: string): Promise<T>;
  /** A PNG of the viewport, when the engine can capture one. */
  screenshot?(): Promise<Uint8Array>;
  /**
   * The API calls (XHR and fetch) the page made since the last call: what
   * loading it asked the site's backend for. Bodies are parsed JSON.
   */
  drainApiCalls?(): Promise<NetworkEffect[]>;
  close(): Promise<void>;
}
