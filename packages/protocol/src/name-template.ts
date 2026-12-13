/**
 * A control name with data in it, as a template: `Active 1` is `Active {count}`
 * and `Delete a@x.com` is `Delete {email}`. A leading number (`30 days`) is a
 * label and stays, so the date-range pills remain distinct controls.
 */
export function templateName(name: string): string {
  return name
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "{email}")
    .replace(/\((\d+)\)/g, "({count})")
    .replace(/^(.*\S) \d+$/, "$1 {count}");
}

/**
 * A control name with its data removed, for naming an op or state after it:
 * `All 122` is `All`, `Inbox (12)` is `Inbox` and `Delete a@x.com` is
 * `Delete`. The count belongs in the op's result, not its name, so the name
 * survives the data changing. A leading number (`30 days`) stays.
 */
export function stableLabel(name: string): string {
  return templateName(name)
    .replace(/\s*\(\{count\}\)/g, "")
    .replace(/\s*\{(count|email)\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Verbs that name a control which removes or loses data. One list for the
 * capability rules, the crawler's link filter and the compiler's effect, so
 * they cannot drift apart.
 */
export const DESTRUCTIVE_VERBS = [
  "delete",
  "remove",
  "destroy",
  "revoke",
  "discard",
  "clear",
  "reset",
  "purge",
  "erase",
  "wipe",
] as const;

/**
 * What `clear` or `reset` acts on when it only changes the view, not data:
 * `Clear filters` and `Reset zoom` are safe to click.
 */
const VIEW_STATE = "(?:all\\s+)?(?:filters?|search|selection|sort(?:ing)?|query|form|zoom|view)\\b";

/** Regex source matching a destructive verb as a word in a control label. */
export const DESTRUCTIVE_LABEL = `\\b(?:${DESTRUCTIVE_VERBS.map((verb) =>
  verb === "clear" || verb === "reset" ? `${verb}(?!\\s+${VIEW_STATE})` : verb,
).join("|")})\\b`;

/** True when a control label names a destructive action (`Discard`, `Clear history`). */
export function isDestructiveLabel(name: string): boolean {
  return new RegExp(DESTRUCTIVE_LABEL, "i").test(name);
}

/** The regular expression source a template stands for, anchored at both ends. */
export function templateRegex(template: string): string {
  const body = template
    .replace(/[.*+?^$()|[\]\\]/g, "\\$&")
    .replace(/\{count\}/g, "\\d+")
    .replace(/\{email\}/g, "\\S+@\\S+\\.\\S+");
  return `^${body}$`;
}

/** True when a concrete name fits a template (or equals a plain name, ignoring case). */
export function nameFitsTemplate(template: string, name: string): boolean {
  if (!template.includes("{")) return template.toLowerCase() === name.toLowerCase();
  return new RegExp(templateRegex(template), "i").test(name);
}
