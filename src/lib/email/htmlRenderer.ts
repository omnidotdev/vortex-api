/**
 * The HTML renderer that seeded email-building code steps run with.
 *
 * Those steps build an email's HTML from event data that merchants, creators,
 * and buyers control (store names, product titles, notes), so every value they
 * place in markup must be escaped. Rather than each step escaping field by
 * field (one missed field is HTML injection in outbound mail), the steps write
 * their markup with the `html` tag below, which escapes every interpolated
 * value by default:
 *
 * - `html\`<p>${value}</p>\`` escapes `value` (text and attribute safe)
 * - a nested `html\`...\`` fragment, or an array of them, is inserted as-is,
 *   since its own values were escaped when it was built. Fragments are class
 *   instances, which event data (parsed JSON) can never forge
 * - `raw(markup)` is the explicit opt-in for trusted, pre-built HTML; keep it
 *   to markup the step writes itself, never event data
 * - `url(value)` keeps only an http or https URL (or returns ''), for `href`
 *   values, since escaping alone does not stop a `javascript:` link
 * - `line(value)` flattens text to one line (no CR, LF, or other control
 *   characters), for subjects and any other header-bound value
 *
 * A template returns a fragment; a step converts the finished document with
 * `String(...)` before returning it. The source runs inside the worker's code
 * sandbox (QuickJS), so it is plain ES2020 with no imports
 */
export const HTML_RENDERER_SOURCE = [
  "class HtmlFragment { constructor(markup) { this.markup = markup; } toString() { return this.markup; } }",
  "const toText = (value) => { try { return String(value == null ? '' : value); } catch (e) { return ''; } };",
  "const escapeHtml = (value) => toText(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;');",
  "const renderHtmlValue = (value) => value == null || value === false ? '' : value instanceof HtmlFragment ? value.markup : Array.isArray(value) ? value.map(renderHtmlValue).join('') : escapeHtml(value);",
  "const html = (strings, ...values) => new HtmlFragment(strings.reduce((out, part, i) => out + part + (i < values.length ? renderHtmlValue(values[i]) : ''), ''));",
  "const raw = (markup) => new HtmlFragment(toText(markup));",
  "const url = (value) => { const t = typeof value === 'string' ? value.trim() : ''; return /^https?:\\/\\//i.test(t) && !/[\\u0000-\\u001f\\u007f\\s]/.test(t) ? t : ''; };",
  "const line = (value) => toText(value).replace(/[\\u0000-\\u001f\\u007f\\u2028\\u2029]+/g, ' ').replace(/\\s+/g, ' ').trim();",
].join("\n");

type CodeStep = { id: string; code?: { source?: string } };
type Definition = { steps: CodeStep[] };

/**
 * Give a seeded workflow's email-building code steps the HTML renderer, by
 * prefixing it to each named step's source. Only the listed steps get it, so a
 * step that does not build HTML stays as written
 */
export const withHtmlRenderer = <T extends Definition>(
  definition: T,
  stepIds: readonly string[] = ["build-emails"],
): T => {
  const steps = definition.steps.map((step) => {
    if (!stepIds.includes(step.id) || typeof step.code?.source !== "string") {
      return step;
    }

    return {
      ...step,
      code: {
        ...step.code,
        source: `${HTML_RENDERER_SOURCE}\n${step.code.source}`,
      },
    };
  });

  for (const id of stepIds) {
    if (!definition.steps.some((s) => s.id === id && s.code)) {
      throw new Error(`withHtmlRenderer: no code step "${id}"`);
    }
  }

  return { ...definition, steps };
};
