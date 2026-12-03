import { QaError } from "../errors.js";
import type { HttpMethod } from "../spec.js";
import { isMutating } from "../spec.js";
import { consumeStream, type StreamMode, type StreamResult } from "./stream.js";

/** A response body is read up to this many bytes; the rest is dropped. */
export const MAX_BODY_BYTES = 1_048_576;

export type HttpResult = {
  status: number;
  /** Header names are lowercased. */
  headers: Record<string, string>;
  bodyText: string;
  /** The parsed body, when the response is JSON and parses. */
  json?: unknown;
  /** True when the body was longer than `MAX_BODY_BYTES`. */
  truncated: boolean;
  /** The events, when the request asked to read a stream. */
  stream?: StreamResult;
  /** Time until the response headers arrived. */
  ttfbMs: number;
  /** Time until the whole body was read. */
  ms: number;
};

export type SendInput = {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Read the response as events and keep when each arrived. */
  stream?: StreamMode;
  /** Whether the request may change server state. Defaults to the method's. */
  mutating?: boolean;
  /** For tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/**
 * Send one request and read the response.
 *
 * Redirects are not followed: a 3xx is a response a test may assert on, and
 * following it could carry a credential to another origin.
 *
 * A transport failure is classified by whether the request may have been
 * processed. A refused connection never reached the server (`harness_error`).
 * A timeout or reset on a mutating request may have changed state, so it is
 * `unknown_outcome` and is never retried.
 */
export async function sendRequest(input: SendInput): Promise<HttpResult> {
  const now = input.now ?? (() => performance.now());
  const doFetch = input.fetchImpl ?? fetch;
  const started = now();
  const mutating = input.mutating ?? isMutating(input.method);

  let response: Response;
  try {
    response = await doFetch(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    throw transportError(error, input, mutating);
  }

  const ttfbMs = now() - started;
  let body: { text: string; truncated: boolean; stream?: StreamResult };
  try {
    body =
      input.stream !== undefined && input.method !== "HEAD" && response.body !== null
        ? await consumeStream({
            mode: input.stream,
            chunks: response.body as unknown as AsyncIterable<Uint8Array>,
            elapsed: () => now() - started,
            maxBytes: MAX_BODY_BYTES,
          })
        : await readBody(response, input.method);
  } catch (error) {
    throw transportError(error, input, mutating);
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) headers[name.toLowerCase()] = value;

  const json = parseJson(body.text, headers["content-type"]);

  return {
    status: response.status,
    headers,
    bodyText: body.text,
    ...(json.ok ? { json: json.value } : {}),
    truncated: body.truncated,
    ...(body.stream !== undefined ? { stream: body.stream } : {}),
    ttfbMs,
    ms: now() - started,
  };
}

async function readBody(
  response: Response,
  method: HttpMethod,
): Promise<{ text: string; truncated: boolean }> {
  if (method === "HEAD" || response.body === null) return { text: "", truncated: false };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_BODY_BYTES) {
      chunks.push(value.subarray(0, MAX_BODY_BYTES - size));
      size = MAX_BODY_BYTES;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }

  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

function parseJson(
  text: string,
  contentType: string | undefined,
): { ok: true; value: unknown } | { ok: false } {
  if (text.length === 0) return { ok: false };
  const type = (contentType ?? "").toLowerCase();
  if (!type.includes("json")) return { ok: false };

  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ERR_INVALID_URL"]);

function transportError(error: unknown, input: SendInput, mutating: boolean): QaError {
  const origin = originOf(input.url);
  const code = errorCode(error);
  const where = `${input.method} ${input.url}`;

  if (code !== undefined && NEVER_SENT.has(code)) {
    return new QaError("harness_error", `could not connect to ${origin}: ${code}`, { code });
  }
  // fetch refuses some ports outright, before any request is made.
  if (causeMessage(error) === "bad port") {
    return new QaError(
      "harness_error",
      `fetch refuses to connect to ${origin}: that port is blocked`,
    );
  }

  const timedOut =
    error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

  if (mutating) {
    return new QaError(
      "unknown_outcome",
      `${where} ${timedOut ? `timed out after ${input.timeoutMs}ms` : `failed (${code ?? "no response"})`}; the server may have processed it, so it is not retried`,
      { ...(code !== undefined ? { code } : {}) },
    );
  }

  if (timedOut) {
    return new QaError("timeout", `${where} timed out after ${input.timeoutMs}ms`);
  }

  return new QaError("op_failed", `${where} failed (${code ?? "no response"})`, {
    ...(code !== undefined ? { code } : {}),
  });
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function causeMessage(error: unknown): string | undefined {
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause instanceof Error ? cause.message : undefined;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
