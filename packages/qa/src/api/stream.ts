import type { CheckOutcome } from "../checks.js";
import type { StreamCheck } from "../spec.js";
import type { HttpResult } from "./client.js";
import { getPath, parseJsonValue } from "./json.js";
import { validateAgainst } from "./validate.js";

export type StreamMode = "sse" | "ndjson" | "chunked";

/** One event of a streamed response. */
export type StreamEvent = {
  /** The SSE `event:` field, `message` when it has none; `chunk` for a raw chunk. */
  name: string;
  data: string;
  /** The data parsed as JSON, when it is JSON. */
  json?: unknown;
  id?: string;
  /** Milliseconds from sending the request until this event was complete. */
  at: number;
};

export type StreamResult = {
  mode: StreamMode;
  events: StreamEvent[];
  /** Text left over that never became an event: the stream was cut mid-event. */
  incomplete: boolean;
};

/** More events than this are dropped, so a runaway stream cannot fill memory. */
export const MAX_EVENTS = 20_000;

type Raw = { name: string; data: string; id?: string };

/**
 * An incremental Server-Sent Events parser. Chunks may split an event, a line, or
 * a `\r\n` anywhere, so it buffers until a blank line closes an event.
 */
export class SseParser {
  private buffer = "";

  push(text: string): Raw[] {
    this.buffer += text;
    // A `\r` at the very end may be half of `\r\n`: wait for the next chunk.
    const hold = this.buffer.endsWith("\r") ? "\r" : "";
    const normalized = (hold === "" ? this.buffer : this.buffer.slice(0, -1))
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");

    const blocks = normalized.split("\n\n");
    this.buffer = (blocks.pop() ?? "") + hold;

    return blocks.flatMap((block) => {
      const event = parseBlock(block);
      return event === undefined ? [] : [event];
    });
  }

  /** What is left in the buffer: an event that never got its closing blank line. */
  rest(): string {
    return this.buffer.trim();
  }
}

function parseBlock(block: string): Raw | undefined {
  let name: string | undefined;
  let id: string | undefined;
  const data: string[] = [];

  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") name = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  }

  // A block of comments alone is a keep-alive, not an event.
  if (name === undefined && data.length === 0) return undefined;
  return { name: name ?? "message", data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
}

/** Split text into complete lines; the unfinished tail stays in `rest`. */
class LineSplitter {
  private rest = "";

  push(text: string): string[] {
    const lines = (this.rest + text).split("\n");
    this.rest = lines.pop() ?? "";
    return lines.map((line) => line.replace(/\r$/, "")).filter((line) => line.trim() !== "");
  }

  tail(): string {
    return this.rest.trim();
  }
}

function withJson(raw: Raw, at: number): StreamEvent {
  const text = raw.data.trim();
  let json: unknown;
  if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"')) {
    try {
      json = JSON.parse(text);
    } catch {
      // `[DONE]` and plain text are not JSON, and that is fine.
    }
  }
  return { ...raw, at, ...(json !== undefined ? { json } : {}) };
}

/**
 * Read a response body as events, stamping each with when it arrived.
 *
 * `read` yields the body's chunks; this stays free of `fetch` so a test can feed
 * it chunks split in awkward places.
 */
export async function consumeStream(input: {
  mode: StreamMode;
  chunks: AsyncIterable<Uint8Array>;
  elapsed: () => number;
  maxBytes: number;
}): Promise<{ text: string; truncated: boolean; stream: StreamResult }> {
  const decoder = new TextDecoder();
  const events: StreamEvent[] = [];
  const sse = new SseParser();
  const lines = new LineSplitter();
  const parts: string[] = [];
  let size = 0;
  let truncated = false;

  const add = (raw: Raw): void => {
    if (events.length < MAX_EVENTS) events.push(withJson(raw, input.elapsed()));
  };

  for await (const chunk of input.chunks) {
    let bytes = chunk;
    if (size + bytes.byteLength > input.maxBytes) {
      bytes = bytes.subarray(0, input.maxBytes - size);
      truncated = true;
    }
    size += bytes.byteLength;

    const text = decoder.decode(bytes, { stream: true });
    parts.push(text);

    if (input.mode === "sse") for (const raw of sse.push(text)) add(raw);
    else if (input.mode === "ndjson") {
      for (const line of lines.push(text)) add({ name: "message", data: line });
    } else if (text !== "") add({ name: "chunk", data: text });

    if (truncated) break;
  }

  const last = decoder.decode();
  if (last !== "") parts.push(last);

  let incomplete = false;
  if (input.mode === "sse") incomplete = sse.rest() !== "";
  else if (input.mode === "ndjson") {
    // A final line with no newline is still a line.
    const tail = lines.tail();
    if (tail !== "") add({ name: "message", data: tail });
  }

  return {
    text: parts.join(""),
    truncated,
    stream: { mode: input.mode, events, incomplete },
  };
}

/** The name an event goes by: its SSE name, or a JSON field when the stream has none. */
function nameOf(event: StreamEvent, namePath: string | undefined): string {
  if (namePath !== undefined && event.json !== undefined) {
    const found = getPath(event.json, namePath);
    if (found.found && (typeof found.value === "string" || typeof found.value === "number")) {
      return String(found.value);
    }
  }
  return event.name;
}

function isErrorEvent(event: StreamEvent, name: string): boolean {
  if (name.toLowerCase() === "error") return true;
  const json = event.json;
  return (
    json !== null &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    Object.hasOwn(json, "error") &&
    (json as Record<string, unknown>).error !== null
  );
}

/** Does the sequence of names match a pattern like `["start", "delta*", "done"]`? */
export function matchesOrder(names: string[], pattern: string[]): boolean {
  const token = (name: string): string => `<${name.replace(/[<>,]/g, "_")}>`;
  const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const source = pattern
    .map((item) => {
      const quantifier = /[*+?]$/.exec(item)?.[0] ?? "";
      const base = quantifier === "" ? item : item.slice(0, -1);
      return `(?:${literal(token(base))})${quantifier}`;
    })
    .join("");

  return new RegExp(`^${source}$`).test(names.map(token).join(""));
}

/** Evaluate one stream check against a response read with `request.stream`. */
export function evaluateStreamCheck(check: StreamCheck, response: HttpResult): CheckOutcome {
  const stream = response.stream;
  if (stream === undefined) {
    return {
      ok: false,
      message:
        'the request did not read a stream: set request.stream to "sse", "ndjson" or "chunked"',
    };
  }

  const fail = (message: string, expected?: unknown, actual?: unknown): CheckOutcome => ({
    ok: false,
    message,
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
  });

  const events = stream.events;
  const names = events.map((event) => nameOf(event, check.name_path));
  const summary = { events: events.length, names: names.slice(0, 12), ms: Math.round(response.ms) };

  if (stream.incomplete) {
    return fail("the stream ended in the middle of an event", "complete events only", summary);
  }
  if (response.truncated) {
    return fail("the stream was longer than the 1 MiB the runner reads", undefined, summary);
  }

  if (check.min_events !== undefined && events.length < check.min_events) {
    return fail(
      `the stream had ${events.length} events, expected at least ${check.min_events}`,
      check.min_events,
      summary,
    );
  }
  if (check.max_events !== undefined && events.length > check.max_events) {
    return fail(
      `the stream had ${events.length} events, expected at most ${check.max_events}`,
      check.max_events,
      summary,
    );
  }

  if (check.no_error_event === true) {
    const index = events.findIndex((event, i) => isErrorEvent(event, names[i] as string));
    if (index !== -1) {
      return fail(
        `event ${index + 1} of the stream is an error: ${(events[index] as StreamEvent).data.slice(0, 200)}`,
        "no error event",
        { index, name: names[index] },
      );
    }
  }

  // A closing sentinel such as `data: [DONE]` marks the end; it is not an event to order.
  const last = events[events.length - 1];
  const sentinel =
    check.terminal !== undefined &&
    last !== undefined &&
    last.data.trim() === check.terminal &&
    names[names.length - 1] !== check.terminal;
  const ordered = sentinel ? names.slice(0, -1) : names;

  if (check.event_order !== undefined && !matchesOrder(ordered, check.event_order)) {
    return fail(
      `the events came in the order ${compact(ordered)}, expected ${check.event_order.join(", ")}`,
      check.event_order,
      ordered.slice(0, 40),
    );
  }

  if (check.terminal !== undefined) {
    const lastName = names[names.length - 1];
    const ended =
      last !== undefined && (lastName === check.terminal || last.data.trim() === check.terminal);
    if (!ended) {
      return fail(
        `the stream did not end with "${check.terminal}"; the last event was ${last === undefined ? "missing (no events)" : `"${lastName}"`}`,
        check.terminal,
        last === undefined ? null : { name: lastName, data: last.data.slice(0, 120) },
      );
    }
  }

  if (check.ttfb_ms !== undefined) {
    const first = events[0];
    if (first === undefined || first.at > check.ttfb_ms) {
      return fail(
        first === undefined
          ? "the stream had no events, so there was no first event"
          : `the first event took ${Math.round(first.at)}ms, over the ${check.ttfb_ms}ms limit`,
        { ttfb_ms: check.ttfb_ms },
        first === undefined ? null : { ms: Math.round(first.at) },
      );
    }
  }

  if (check.total_ms !== undefined && response.ms > check.total_ms) {
    return fail(
      `the stream took ${Math.round(response.ms)}ms to finish, over the ${check.total_ms}ms limit`,
      { total_ms: check.total_ms },
      { ms: Math.round(response.ms) },
    );
  }

  if (check.gap_ms !== undefined) {
    // The wait for the first event is time to first byte, which `ttfb_ms` checks; a gap
    // is a stall between events.
    let previous = events[0]?.at ?? 0;
    for (const [index, event] of events.entries()) {
      const gap = event.at - previous;
      if (gap > check.gap_ms) {
        return fail(
          `the stream stalled for ${Math.round(gap)}ms before event ${index + 1}, over the ${check.gap_ms}ms limit`,
          { gap_ms: check.gap_ms },
          { gap_ms: Math.round(gap), event: index + 1 },
        );
      }
      previous = event.at;
    }
  }

  if (check.assemble !== undefined) return assembled(check.assemble, events);
  return { ok: true };
}

function assembled(
  spec: NonNullable<StreamCheck["assemble"]>,
  events: StreamEvent[],
): CheckOutcome {
  let text = "";
  let pieces = 0;

  for (const event of events) {
    if (spec.path === "$") {
      text += event.data;
      pieces += 1;
      continue;
    }
    if (event.json === undefined) continue;
    const found = getPath(event.json, spec.path);
    if (found.found && typeof found.value === "string") {
      text += found.value;
      pieces += 1;
    }
  }

  const shown = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const fail = (message: string, expected?: unknown): CheckOutcome => ({
    ok: false,
    message,
    ...(expected !== undefined ? { expected } : {}),
    actual: { text: shown, pieces },
  });

  if (pieces === 0)
    return fail(`no event had text at ${spec.path}, so there was nothing to assemble`);
  if (spec.min_length !== undefined && text.length < spec.min_length) {
    return fail(
      `the assembled text is ${text.length} characters, expected at least ${spec.min_length}`,
      spec.min_length,
    );
  }
  if (spec.equals !== undefined && text !== spec.equals) {
    return fail("the assembled text is not what was expected", spec.equals);
  }
  if (spec.contains !== undefined && !text.includes(spec.contains)) {
    return fail(`the assembled text does not contain "${spec.contains}"`, spec.contains);
  }
  if (spec.matches !== undefined && !new RegExp(spec.matches).test(text)) {
    return fail(`the assembled text does not match ${spec.matches}`, spec.matches);
  }

  if (spec.json_schema !== undefined) {
    const parsed = parseJsonValue(text);
    if (!parsed.ok) {
      return fail(
        `the assembled text is not valid JSON: ${parsed.reason}`,
        "JSON that conforms to the schema",
      );
    }
    const result = validateAgainst(spec.json_schema, parsed.value);
    if (!result.ok) {
      return {
        ok: false,
        message: `the assembled JSON does not conform to the schema: ${result.issues
          .map((issue) => `${issue.path} ${issue.message}`)
          .join("; ")}`,
        expected: "JSON that conforms to the schema",
        actual: result.issues,
      };
    }
  }

  return { ok: true };
}

/** `start, delta x40, done`: a long run of one name is shown once. */
function compact(names: string[]): string {
  const runs: { name: string; count: number }[] = [];
  for (const name of names) {
    const last = runs[runs.length - 1];
    if (last?.name === name) last.count += 1;
    else runs.push({ name, count: 1 });
  }
  return runs.map((run) => (run.count > 1 ? `${run.name} x${run.count}` : run.name)).join(", ");
}
