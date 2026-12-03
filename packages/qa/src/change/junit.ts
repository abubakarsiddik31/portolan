/**
 * A small, tolerant JUnit XML reader. pytest (`--junitxml`), vitest (`--reporter=junit`),
 * Playwright (`--reporter=junit`), Schemathesis and most others write the same shape:
 * `<testcase>` elements, each with an optional `<failure>`, `<error>` or `<skipped>`.
 *
 * Counts come from the test cases, not from the suite's own attributes, because a suite
 * that reports `tests="0"` while listing cases (or the reverse) is common and a tool that
 * ran nothing must never read as a pass.
 */

export type JunitCase = {
  name: string;
  classname?: string;
  status: "pass" | "fail" | "error" | "skip";
  message?: string;
};

export type JunitResult = {
  cases: JunitCase[];
  counts: { tests: number; passed: number; failed: number; errors: number; skipped: number };
};

const TAG = /<(\/?)(testcase|failure|error|skipped)\b([^>]*?)(\/?)>/g;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function attributes(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(ATTRIBUTE)) {
    found[match[1] as string] = decode((match[3] ?? match[4] ?? "") as string);
  }
  return found;
}

function decode(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

export function parseJunit(xml: string): JunitResult {
  // Text inside CDATA (stack traces) may hold angle brackets; drop it before scanning tags.
  const clean = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const cases: JunitCase[] = [];
  let open: JunitCase | undefined;

  for (const match of clean.matchAll(TAG)) {
    const closing = match[1] === "/";
    const tag = match[2] as string;
    const attrs = attributes(match[3] ?? "");
    const selfClosing = match[4] === "/";

    if (tag === "testcase") {
      if (closing) {
        open = undefined;
        continue;
      }
      const item: JunitCase = {
        name: attrs.name ?? "(unnamed)",
        ...(attrs.classname !== undefined ? { classname: attrs.classname } : {}),
        status: "pass",
      };
      cases.push(item);
      open = selfClosing ? undefined : item;
      continue;
    }

    if (closing || open === undefined) continue;
    // The first problem wins: a case with both a failure and an error is a failure.
    if (open.status === "pass" || open.status === "skip") {
      open.status = tag === "failure" ? "fail" : tag === "error" ? "error" : "skip";
      const message = attrs.message ?? attrs.type;
      if (message !== undefined && tag !== "skipped") open.message = message.slice(0, 300);
    }
  }

  const counts = { tests: cases.length, passed: 0, failed: 0, errors: 0, skipped: 0 };
  for (const item of cases) {
    if (item.status === "pass") counts.passed += 1;
    else if (item.status === "fail") counts.failed += 1;
    else if (item.status === "error") counts.errors += 1;
    else counts.skipped += 1;
  }
  return { cases, counts };
}

/**
 * The status a result earns: a failure or error anywhere fails it; zero tests, or only
 * skipped ones, is an error (nothing ran, so nothing was shown); otherwise a pass.
 */
export function junitStatus(result: JunitResult): "pass" | "fail" | "error" {
  if (result.counts.failed > 0 || result.counts.errors > 0) return "fail";
  if (result.counts.passed === 0) return "error";
  return "pass";
}
