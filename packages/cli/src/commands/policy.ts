import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type PolicyAllowInput = {
  site: string;
  policiesDir: string;
  /** Hosts or host:port patterns to add to `allow`. */
  hosts: string[];
};

/** Add hosts to a site policy's `allow` list, creating the file when absent. */
export function runPolicyAllow(input: PolicyAllowInput): { path: string; added: string[] } {
  if (input.hosts.length === 0) {
    throw new Error("policy allow needs at least one host, e.g. localhost:8000");
  }

  const path = join(input.policiesDir, `${input.site}.json`);
  const policy: { site: string; allow: string[]; [key: string]: unknown } = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { site: input.site, allow: [] };

  const added = input.hosts.filter((host) => !policy.allow.includes(host));
  policy.allow = [...policy.allow, ...added];

  mkdirSync(input.policiesDir, { recursive: true });
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  return { path, added };
}

export type PolicyAllowWriteInput = {
  site: string;
  policiesDir: string;
  /** Capability ids or exact control labels whose writes may be recorded. */
  controls: string[];
};

/**
 * Opt controls in to having their writes recorded and verified. A control
 * that sends a write is otherwise excluded as one by `map record --gaps`.
 */
export function runPolicyAllowWrite(input: PolicyAllowWriteInput): {
  path: string;
  added: string[];
} {
  if (input.controls.length === 0) {
    throw new Error('policy allow-write needs a capability id or label, e.g. "New Title"');
  }

  const path = join(input.policiesDir, `${input.site}.json`);
  // Creating a policy here would start one with no allowed hosts, which
  // blocks every request the MCP runtime makes for the site.
  if (!existsSync(path)) {
    throw new Error(
      `no policy for "${input.site}" at ${path}; create it first with portolan init --site ${input.site} --url <app url> (or policy allow <host>)`,
    );
  }
  const policy = JSON.parse(readFileSync(path, "utf8")) as {
    site: string;
    allow: string[];
    writes?: unknown;
    [key: string]: unknown;
  };
  if (policy.writes !== undefined && !Array.isArray(policy.writes)) {
    throw new Error(`${path}: "writes" must be an array of control labels or capability ids`);
  }

  const writes = (policy.writes ?? []) as string[];
  const added: string[] = [];
  for (const control of input.controls) {
    const known = [...writes, ...added].some(
      (entry) => entry.toLowerCase() === control.toLowerCase(),
    );
    if (!known) added.push(control);
  }
  policy.writes = [...writes, ...added];

  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  return { path, added };
}

/** The hosts egress refused during a crawl, taken from the draft's tasks. */
export function blockedHosts(messages: string[]): string[] {
  const hosts = new Set<string>();

  for (const message of messages) {
    const match = /egress blocked: \w+ (\S+) \(not_allowed\)/.exec(message);
    if (match?.[1] === undefined) continue;
    try {
      hosts.add(new URL(match[1]).host);
    } catch {
      // Not a URL; nothing to suggest.
    }
  }

  return [...hosts];
}
