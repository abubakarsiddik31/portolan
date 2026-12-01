import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Cookie = { name: string; domain: string; path: string; [key: string]: unknown };
type Origin = { origin: string; localStorage: Array<{ name: string; value: string }> };

/** A browser session in Playwright's `storageState` format. */
export type SessionState = { cookies: Cookie[]; origins: Origin[] };

/** True when a session holds no cookie and no localStorage entry, so it cannot be signed in. */
export function isEmptySession(state: SessionState): boolean {
  return (
    state.cookies.length === 0 && state.origins.every((origin) => origin.localStorage.length === 0)
  );
}

/**
 * The saved session updated with what the browser holds now.
 *
 * An app that rotates its refresh token on every use leaves the saved file
 * useless after one load, so the browser's newer cookies and localStorage
 * replace the saved ones. Nothing is dropped: a cookie the browser no longer
 * has, after a sign-out op for example, keeps its saved value, so a run that
 * signs out cannot wipe a session that still works.
 */
export function mergeSession(saved: SessionState, current: SessionState): SessionState {
  const cookieKey = (cookie: Cookie): string =>
    `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`;
  const cookies = new Map(saved.cookies.map((cookie) => [cookieKey(cookie), cookie]));
  for (const cookie of current.cookies) cookies.set(cookieKey(cookie), cookie);

  const origins = new Map(
    saved.origins.map((origin) => [
      origin.origin,
      new Map(origin.localStorage.map((item) => [item.name, item.value])),
    ]),
  );
  for (const origin of current.origins) {
    const items = origins.get(origin.origin) ?? new Map<string, string>();
    for (const item of origin.localStorage) items.set(item.name, item.value);
    origins.set(origin.origin, items);
  }

  return {
    cookies: [...cookies.values()],
    origins: [...origins].map(([origin, items]) => ({
      origin,
      localStorage: [...items].map(([name, value]) => ({ name, value })),
    })),
  };
}

/**
 * Write a session so it is never readable by anyone else, not even briefly:
 * the file is created 0600 in a 0700 directory and renamed into place, so a
 * reader sees the old session or the new one, never a partial write.
 */
export function writeSessionFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${body}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  chmodSync(path, 0o600);
}

/** Merge the browser's current session into the file it was loaded from. */
export function saveSessionBack(path: string, current: SessionState): void {
  let saved: SessionState = { cookies: [], origins: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionState>;
    saved = { cookies: parsed.cookies ?? [], origins: parsed.origins ?? [] };
  } catch {
    // A missing or unreadable file is replaced by the browser's session.
  }
  const merged = mergeSession(saved, current);
  if (isEmptySession(merged)) return;
  writeSessionFile(path, JSON.stringify(merged, null, 2));
}
