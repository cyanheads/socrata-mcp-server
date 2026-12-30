/**
 * @fileoverview Scalar values shared by Discovery, SODA and views responses.
 * @module services/socrata/upstream-values
 */

/** A string with non-whitespace content, else undefined — an optional upstream label. */
export function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Validate an upstream HTTP(S) URL for safe emission in output and Markdown
 * links. Rejects non-strings, CR/LF/TAB characters (which WHATWG `URL.parse`
 * silently strips), non-http(s) schemes, schemeless forms (`https:host`), and
 * any userinfo or credentials (`user:pass@`, `user@`, `:@`) in the authority.
 */
export function validHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\r\n\t]/.test(value)) return;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return;
  if (parsed.username !== '' || parsed.password !== '') return;
  const authority = trimmed.slice(parsed.protocol.length + 2).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) return;
  return trimmed;
}

/** Parse an upstream numeric value (number or non-blank numeric string); undefined otherwise. */
export function toFiniteNumber(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}
