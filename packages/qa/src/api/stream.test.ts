import { describe, expect, it } from "vitest";

import type { StreamCheck } from "../spec.js";
import type { HttpResult } from "./client.js";
import {
  consumeStream,
  evaluateStreamCheck,
  matchesOrder,
  SseParser,
  type StreamEvent,
} from "./stream.js";

const bytes = (text: string) => new TextEncoder().encode(text);

async function* chunksOf(parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield bytes(part);
}

describe("SseParser", () => {
  it("reads events split across chunks at any point, including inside a field and a CRLF", () => {
    const text = 'event: delta\r\ndata: {"a":1}\r\n\r\nevent: done\ndata: x\n\n';
    for (let cut = 1; cut < text.length; cut += 1) {
      const parser = new SseParser();
      const events = [...parser.push(text.slice(0, cut)), ...parser.push(text.slice(cut))];
      expect(events, `cut at ${cut}`).toEqual([
        { name: "delta", data: '{"a":1}' },
        { name: "done", data: "x" },
      ]);
      expect(parser.rest()).toBe("");
    }
  });

  it("joins multi-line data, keeps ids, defaults the name, and ignores comments", () => {
    const parser = new SseParser();
    expect(
      parser.push(": keep-alive\n\nid: 7\ndata: one\ndata: two\n\n:only a comment\n\n"),
    ).toEqual([{ name: "message", data: "one\ntwo", id: "7" }]);
  });

  it("reports an event that never got its closing blank line", () => {
    const parser = new SseParser();
    expect(parser.push("event: done\ndata: x\n")).toEqual([]);
    expect(parser.rest()).not.toBe("");
  });
});

describe("consumeStream", () => {
  const read = (mode: "sse" | "ndjson" | "chunked", parts: string[]) => {
    let t = 0;
    return consumeStream({
      mode,
      chunks: chunksOf(parts),
      elapsed: () => (t += 10),
      maxBytes: 1_000,
    });
  };

  it("parses JSON data and keeps `[DONE]` as plain text", async () => {
    const { stream } = await read("sse", ['data: {"x":1}\n\n', "data: [DONE]\n\n"]);
    expect(stream.events.map((event) => event.json)).toEqual([{ x: 1 }, undefined]);
    expect(stream.events[1]?.data).toBe("[DONE]");
    expect(stream.events[1]?.at).toBeGreaterThan(stream.events[0]?.at ?? 0);
    expect(stream.incomplete).toBe(false);
  });

  it("reads NDJSON, including a last line with no newline", async () => {
    const { stream } = await read("ndjson", ['{"n":1}\n{"n"', ':2}\n{"done":true}']);
    expect(stream.events.map((event) => event.json)).toEqual([{ n: 1 }, { n: 2 }, { done: true }]);
  });

  it("treats each chunk as an event in chunked mode, and decodes a multibyte character cut in half", async () => {
    const euro = bytes("€");
    const chunks = (async function* () {
      yield euro.subarray(0, 1);
      yield euro.subarray(1);
      yield bytes("ok");
    })();
    const result = await consumeStream({
      mode: "chunked",
      chunks,
      elapsed: () => 1,
      maxBytes: 100,
    });
    expect(result.text).toBe("€ok");
  });

  it("stops at the byte cap and says so", async () => {
    const { truncated, text } = await read("chunked", ["x".repeat(800), "y".repeat(800)]);
    expect(truncated).toBe(true);
    expect(text.length).toBe(1_000);
  });
});

describe("matchesOrder", () => {
  it("supports *, + and ? and anchors the whole sequence", () => {
    const pattern = ["start", "delta*", "done"];
    expect(matchesOrder(["start", "done"], pattern)).toBe(true);
    expect(matchesOrder(["start", "delta", "delta", "done"], pattern)).toBe(true);
    expect(matchesOrder(["delta", "start", "done"], pattern)).toBe(false);
    expect(matchesOrder(["start", "delta", "done", "extra"], pattern)).toBe(false);
    expect(matchesOrder(["start", "done"], ["start", "delta+", "done"])).toBe(false);
    expect(matchesOrder(["start", "done"], ["start", "ping?", "done"])).toBe(true);
    // a name is never read as a pattern
    expect(matchesOrder(["a.b"], ["a.b"])).toBe(true);
    expect(matchesOrder(["axb"], ["a.b"])).toBe(false);
  });
});

function response(
  events: Array<Partial<StreamEvent> & { name: string }>,
  extra: Partial<HttpResult> = {},
): HttpResult {
  return {
    status: 200,
    headers: {},
    bodyText: "",
    truncated: false,
    ttfbMs: 1,
    ms: 100,
    stream: {
      mode: "sse",
      incomplete: false,
      events: events.map((event, index) => ({ data: "", at: (index + 1) * 10, ...event })),
    },
    ...extra,
  };
}

const run = (check: StreamCheck, result: HttpResult) => evaluateStreamCheck(check, result);
const message = (outcome: ReturnType<typeof run>) => (outcome.ok ? "" : outcome.message);

describe("evaluateStreamCheck", () => {
  const good = response([
    { name: "start", json: { id: 1 }, data: '{"id":1}' },
    { name: "delta", json: { t: "ab" }, data: '{"t":"ab"}' },
    { name: "delta", json: { t: "cd" }, data: '{"t":"cd"}' },
    { name: "done", data: "{}" },
    { name: "message", data: "[DONE]" },
  ]);

  it("passes a well-formed stream against every property", () => {
    expect(
      run(
        {
          min_events: 5,
          max_events: 5,
          event_order: ["start", "delta+", "done"],
          terminal: "[DONE]",
          no_error_event: true,
          ttfb_ms: 50,
          total_ms: 500,
          gap_ms: 50,
          assemble: { path: "t", equals: "abcd" },
        },
        good,
      ),
    ).toEqual({ ok: true });
  });

  it("fails each property with a reason that names it", () => {
    expect(message(run({ min_events: 9 }, good))).toMatch(/5 events, expected at least 9/);
    expect(message(run({ max_events: 2 }, good))).toMatch(/expected at most 2/);
    expect(message(run({ event_order: ["start", "done"] }, good))).toMatch(
      /order start, delta x2, done/,
    );
    expect(message(run({ terminal: "finished" }, good))).toMatch(/did not end with "finished"/);
    expect(message(run({ ttfb_ms: 5 }, good))).toMatch(/first event took 10ms/);
    expect(message(run({ total_ms: 50 }, good))).toMatch(/took 100ms/);
    expect(message(run({ gap_ms: 5 }, good))).toMatch(/stalled/);
  });

  it("a slow first event is time to first byte, not a stall between events", () => {
    const slowStart = response([
      { name: "delta", data: "a", at: 2000 },
      { name: "delta", data: "b", at: 2050 },
      { name: "done", data: "[DONE]", at: 2100 },
    ]);
    expect(run({ gap_ms: 100 }, slowStart)).toEqual({ ok: true });
    expect(message(run({ ttfb_ms: 100 }, slowStart))).toMatch(/first event took 2000ms/);
  });

  it("finds an error event by name or by an error key, and can name events from JSON", () => {
    const byName = response([{ name: "error", data: "boom" }]);
    expect(message(run({ no_error_event: true }, byName))).toMatch(
      /event 1 of the stream is an error/,
    );

    const byKey = response([
      { name: "message", json: { error: { code: 1 } }, data: '{"error":{}}' },
    ]);
    expect(message(run({ no_error_event: true }, byKey))).toMatch(/is an error/);

    const typed = response([
      { name: "message", json: { type: "response.created" }, data: "" },
      { name: "message", json: { type: "response.completed" }, data: "" },
    ]);
    expect(
      run({ name_path: "type", event_order: ["response.created", "response.completed"] }, typed),
    ).toEqual({ ok: true });
  });

  it("an empty stream fails terminal and ttfb instead of passing vacuously", () => {
    expect(message(run({ terminal: "[DONE]" }, response([])))).toMatch(/missing \(no events\)/);
    expect(message(run({ ttfb_ms: 100 }, response([])))).toMatch(/no events/);
  });

  it("fails a stream cut mid-event and one that hit the size cap", () => {
    const cut = response([{ name: "start" }]);
    if (cut.stream) cut.stream.incomplete = true;
    expect(message(run({ min_events: 1 }, cut))).toMatch(/middle of an event/);
    expect(message(run({ min_events: 0 }, response([], { truncated: true })))).toMatch(/1 MiB/);
  });

  it("asks for request.stream when the response was not read as a stream", () => {
    const plain = { ...good };
    delete plain.stream;
    expect(message(run({ min_events: 1 }, plain))).toMatch(/set request.stream/);
  });

  describe("assemble", () => {
    const deltas = (parts: string[]) =>
      response(
        parts.map((text) => ({
          name: "delta",
          json: { c: text },
          data: JSON.stringify({ c: text }),
        })),
      );

    it("joins the text and checks it, including JSON against a schema", () => {
      const result = deltas(['{"city":', '"Paris"}']);
      expect(run({ assemble: { path: "c", contains: "Paris", min_length: 5 } }, result)).toEqual({
        ok: true,
      });
      expect(
        run(
          {
            assemble: {
              path: "c",
              json_schema: {
                type: "object",
                required: ["city"],
                properties: { city: { type: "string" } },
              },
            },
          },
          result,
        ),
      ).toEqual({ ok: true });
    });

    it("reports invalid JSON and a schema violation separately, and strips a markdown fence", () => {
      const schema = { type: "object", required: ["temp"] };
      expect(
        message(run({ assemble: { path: "c", json_schema: schema } }, deltas(["not ", "json"]))),
      ).toMatch(/not valid JSON/);
      expect(
        message(run({ assemble: { path: "c", json_schema: schema } }, deltas(['{"a":1}']))),
      ).toMatch(/does not conform.*temp/);
      expect(
        run(
          { assemble: { path: "c", json_schema: schema } },
          deltas(["```json\n", '{"temp":1}', "\n```"]),
        ),
      ).toEqual({ ok: true });
    });

    it("fails when no event has the path, rather than passing on empty text", () => {
      expect(message(run({ assemble: { path: "nope", min_length: 0 } }, deltas(["x"])))).toMatch(
        /nothing to assemble/,
      );
    });

    it("path $ joins the raw data of plain-text events", () => {
      const result = response([
        { name: "message", data: "Hel" },
        { name: "message", data: "lo" },
      ]);
      expect(run({ assemble: { path: "$", equals: "Hello" } }, result)).toEqual({ ok: true });
    });
  });
});
