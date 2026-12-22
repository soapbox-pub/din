// uBlock Origin's `header=` filters, which Ghostery's engine drops: a network
// filter that blocks a request only once its response has a header (or one
// whose value matches), as uBO does in its onHeadersReceived. uBO's generic
// defenses against Ad-Shield are of this kind, since Ad-Shield moves its
// script to a new domain every few days and only its servers' answers give
// it away: a 302 to a `stg.` host, an `x-xcxurl` header. Without them the
// engine blocked html-load.cc and let the next mirror through
// (joy.sweetmetal.biz on nexusmods.com), which put every ad back.
//
// The worker (adblock-worker.mts) takes the rules out of the lists, with
// their `!#if` directives applied, and keeps them beside the engine; the main
// process (adblock.mts, for the in-memory sessions) and the extension's
// background page (adblock-extension/background.js, through engine.js) match
// responses against them. Nothing here loads Ghostery's engine itself: its
// NetworkFilter is passed in, so the main process holds none of its code until
// a browser tab wants it.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import type { NetworkFilter, Request } from '@ghostery/adblocker';

/** A `header=` filter: the filter without it, and the header it wants. */
export interface HeaderRule {
  filter: string;
  /** The option's value, as uBO writes it: `name`, `name:value`, `name:~value`, `name:/re/i`. */
  header: string;
}

/**
 * The `header=` (or `responseheader=`) option among a filter's options, which
 * may itself hold commas: escaped in a plain value (`vary:a\,b`), bare in a
 * regexp (`via:/, 1\.1 google$/`).
 */
const HEADER_OPTION = /(^|,)(?:response)?header=([^,:]+(?::~?(?:\/(?:\\.|[^\\/])*\/i?(?=,|$)|(?:\\,|[^,])*))?)(?=,|$)/;

/** Where a network filter's options start: the first `$` an option follows. */
function optionsStart(line: string): number {
  for (let at = line.indexOf('$', 1); at !== -1; at = line.indexOf('$', at + 1)) {
    if (/^~?[a-z0-9_-]+(?:=|,|$)/i.test(line.slice(at + 1))) return at;
  }
  return -1;
}

/** A cosmetic filter's separator (`##`, `#@#`, `#?#`, `#$#`, `#%#`, …). */
const COSMETIC = /#[@?$%]*#/;

/**
 * Whether Ghostery's engine would misread a network filter: it takes the last
 * `$` in a line as where the options start, and when that `$` is followed by
 * `/` it reads the whole line as the pattern, with no options at all. A `$` in
 * an option's value, as in uBO's `header=etag:/^W\/"…"$/` and
 * `ipaddress=/^…$/`, so turns a filter meant for one script on a few servers,
 * from other sites only (`3p`), into a regexp that blocks a script of that
 * shape anywhere, first-party too: in December 2026 one in uBlock filters –
 * Privacy blocked YouTube's webcomponents-sd.js, X's bundles and GitHub's
 * assets, and those sites never finished loading.
 */
function misreadByEngine(line: string): boolean {
  if (line === '' || line.startsWith('!') || line.startsWith('[') || COSMETIC.test(line)) return false;
  const at = optionsStart(line);
  return at !== -1 && line.indexOf('$', at + 1) !== -1;
}

/**
 * A list without the network filters Ghostery's engine would misread. The
 * engine doesn't do what makes them need a `$` in an option anyway (it drops
 * filters with `header=` or `ipaddress=`), and the `header=` ones are matched
 * apart, from extractHeaderRules.
 */
export function withoutMisreadFilters(text: string): string {
  return text
    .split('\n')
    .filter((line) => !misreadByEngine(line.trim()))
    .join('\n');
}

/**
 * The `header=` filters in a list, with its `!#if` directives evaluated
 * against `env` as the engine evaluates them (`evaluate` is Ghostery's
 * evaluatePreprocessor). Exceptions (`@@…$header=`) aren't taken: the lists
 * have none.
 */
export function extractHeaderRules(
  text: string,
  env: Map<string, boolean>,
  evaluate: (expression: string, env: Map<string, boolean>) => boolean,
): HeaderRule[] {
  const rules: HeaderRule[] = [];
  /** Whether each open `!#if`'s current branch is taken. */
  const branches: boolean[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('!#if ')) {
      branches.push(evaluate(line.slice(5).replace(/\s/g, ''), env));
      continue;
    }
    if (line === '!#else') {
      if (branches.length > 0) branches.push(!branches.pop());
      continue;
    }
    if (line === '!#endif') {
      branches.pop();
      continue;
    }
    if (line === '' || line.startsWith('!') || line.startsWith('@@') || !line.includes('header=')) continue;
    if (branches.includes(false)) continue;
    const at = optionsStart(line);
    if (at === -1) continue;
    const options = line.slice(at + 1);
    const found = HEADER_OPTION.exec(options);
    if (!found) continue;
    const rest = (options.slice(0, found.index) + options.slice(found.index + found[0].length))
      .split(',')
      .filter(Boolean)
      .join(',');
    // What's left must still parse as uBO meant it (see misreadByEngine): an
    // ipaddress=/…$/ beside the header would make it block everywhere.
    if (rest.includes('$')) continue;
    rules.push({
      filter: rest ? `${line.slice(0, at)}$${rest}` : line.slice(0, at),
      header: found[2].replace(/\\,/g, ','),
    });
  }
  return rules;
}

interface HeaderTest {
  name: string;
  not: boolean;
  /** Null when only the header's presence counts. */
  re: RegExp | null;
}

/** A `header=` value as uBO's parseHeaderValue reads it, or null if it's malformed. */
function parseHeaderTest(value: string): HeaderTest | null {
  const colon = value.indexOf(':');
  const name = (colon === -1 ? value : value.slice(0, colon)).trim().toLowerCase();
  if (!name) return null;
  let rest = colon === -1 ? '' : value.slice(colon + 1);
  const not = rest.startsWith('~');
  if (not) rest = rest.slice(1);
  if (rest === '') return { name, not, re: null };
  try {
    const regexp = /^\/(.+)\/(i)?$/.exec(rest);
    if (regexp) return { name, not, re: new RegExp(regexp[1], regexp[2] ?? '') };
    // A plain value is a case-insensitive pattern anywhere in the header,
    // with * and ? as wildcards.
    const source = rest
      .split(/(?<!\\)([*?])/)
      .map((part) => (part === '*' ? '.*' : part === '?' ? '.?' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('');
    return { name, not, re: new RegExp(source, 'i') };
  } catch {
    return null;
  }
}

/** Whether a response's headers are what a test wants, as uBO's FilterOnHeaders.match. */
function headersPass(test: HeaderTest, header: (name: string) => string | undefined): boolean {
  const value = header(test.name);
  if (value === undefined) return test.not;
  if (!test.re) return true;
  return test.re.test(value) !== test.not;
}

/** The `header=` filters, ready to match responses. */
export class HeaderFilters {
  private readonly rules: { filter: NetworkFilter; test: HeaderTest }[] = [];

  constructor(rules: HeaderRule[], NetworkFilterClass: typeof NetworkFilter) {
    for (const rule of rules) {
      if (typeof rule?.filter !== 'string' || typeof rule.header !== 'string') continue;
      // Filters with options the engine doesn't know (method=, strict1p, an
      // all-negated to=) don't parse, and are left out as it leaves them out.
      const filter = NetworkFilterClass.parse(rule.filter, true);
      const test = parseHeaderTest(rule.header);
      if (filter && !filter.isException() && test) this.rules.push({ filter, test });
    }
  }

  get size(): number {
    return this.rules.length;
  }

  /**
   * The filter that blocks a response, by the request and a lookup of its
   * response headers by lowercase name, or null.
   */
  match(request: Request, header: (name: string) => string | undefined): NetworkFilter | null {
    for (const { filter, test } of this.rules) {
      if (filter.match(request) && headersPass(test, header)) return filter;
    }
    return null;
  }
}

/** A header lookup over response headers as Chromium's webRequest gives them. */
export function chromeHeaders(headers: { name: string; value?: string }[] | undefined): (name: string) => string | undefined {
  return (name) => headers?.find((h) => h.name.toLowerCase() === name)?.value;
}

/** A header lookup over response headers as Electron's session.webRequest gives them. */
export function electronHeaders(headers: Record<string, string[]> | undefined): (name: string) => string | undefined {
  const byName = new Map<string, string>();
  for (const [name, values] of Object.entries(headers ?? {})) byName.set(name.toLowerCase(), values.join(', '));
  return (name) => byName.get(name);
}
