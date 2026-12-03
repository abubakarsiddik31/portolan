import type { ApiAuth } from "../environments.js";
import { QaError } from "../errors.js";

/** Values shorter than this are not scrubbed: they would blank ordinary text. */
const MIN_SECRET_LENGTH = 4;

/**
 * The credential headers for one profile.
 *
 * The values come from `QA_*` environment variables the operator set; the case
 * and the agent only ever name a profile. Every value is added to `secrets` so
 * the runner scrubs it, in any spelling, from results and evidence.
 */
export function authHeaders(
  auth: ApiAuth,
  env: NodeJS.ProcessEnv,
  secrets: Set<string>,
): Record<string, string> {
  const read = (name: string): string => {
    const value = env[name];
    if (value === undefined || value.length === 0) {
      throw new QaError("auth_missing", `environment variable ${name} is not set`, {
        next: [`export ${name}=<value> before running qa`],
      });
    }
    if (value.length >= MIN_SECRET_LENGTH) secrets.add(value);
    return value;
  };

  switch (auth.type) {
    case "bearer":
      return { authorization: `Bearer ${read(auth.env)}` };

    case "header":
      return { [auth.name.toLowerCase()]: read(auth.env) };

    case "basic": {
      const user = read(auth.user_env);
      const password = read(auth.password_env);
      secrets.add(`${user}:${password}`);
      return { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` };
    }
  }
}
