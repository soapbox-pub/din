// @ts-check
// Session preload for web pages - browser tabs (private and Tor ones too) and
// installed web apps - drawing a JSON response as a document to read:
// indented, colored, its objects and arrays folding, its web addresses links.
//
// Chromium shows one as it came, with a "Pretty-print" box that's never
// ticked by itself and colors nothing. What decides is the response's content
// type (application/json, text/json, anything+json), as it does there, and
// only a page of its own is redrawn: a frame's JSON is something its page may
// be reading. The response's own text stays in the page's <pre>, a press of
// Raw away.
//
// Only what's laid out changes. A number is written as it came, never as
// JavaScript would round it, and what's selected and copied is JSON still.
//
// Every value is a few elements, so a response over COLOR_LIMIT characters or
// COLOR_VALUES values is indented as one piece of text, uncolored; over
// FORMAT_LIMIT it's shown as it came until Formatted is pressed. One over
// SHOW_LIMIT, or that isn't valid, is left as Chromium shows it.
//
// It's drawn from the isolated world, with a constructed stylesheet and no
// markup made from strings: the response's Content-Security-Policy, often
// default-src 'none', stops neither, and nothing in it is read as HTML.
//
// Where the response has a JSON Schema, the properties it describes say what
// they are when pointed at (below, and electron/json-schema.mts, which finds
// and fetches it).
//
// Registered with session.registerPreloadScript in main.mts, so it runs
// alongside each guest's own preload.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { ipcRenderer } = require('electron');

const COLOR_LIMIT = 2_000_000;
const COLOR_VALUES = 75_000;
const FORMAT_LIMIT = 20_000_000;
const SHOW_LIMIT = 50_000_000;
/** Objects inside objects past this are laid out as text: elements nested as deep overflow Blink's stack. */
const COLOR_DEPTH = 100;
/** An array of plain values stays on one line up to this many characters, as a Nostr event's tags read best. */
const INLINE_WIDTH = 80;
const CHUNK_LINES = 200;

const CSS = `
:root { color-scheme: light dark; }
.json-formatter-container { display: none !important; }
body.din-json {
  margin: 0;
  background: light-dark(#fff, #121212);
  color: light-dark(#24292f, #d6dae0);
  font: 13px/20px ui-monospace, monospace;
}
.din-json > pre { margin: 0; padding: 8px 16px 24px 32px; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.din-json [data-view][hidden] { display: none; }
.din-json-bar {
  position: sticky; top: 0; z-index: 1;
  display: flex; align-items: center; gap: 4px;
  padding: 6px 12px;
  background: light-dark(#f6f7f8, #1b1c1e);
  border-bottom: 1px solid light-dark(#dfe2e6, #2e3034);
  font: 13px/20px system-ui, sans-serif;
  user-select: none;
}
.din-json-bar button {
  all: unset; box-sizing: border-box; padding: 4px 12px; border-radius: 14px;
  color: light-dark(#4b535d, #b3b9c2); cursor: default;
}
.din-json-bar button:hover { background: light-dark(#0000000f, #ffffff14); }
.din-json-bar button[aria-pressed=true] { background: light-dark(#0000001a, #ffffff24); color: light-dark(#16191d, #fff); }
.din-json-bar button[hidden] { display: none; }
.din-json-bar span { flex: 1; }
.din-json button:focus-visible, .din-json a:focus-visible { outline: 2px solid light-dark(#0a5bd3, #8ab8ff); outline-offset: 1px; }
.din-json-line {
  position: relative;
  padding-left: calc(var(--depth, 0) * 2ch + 2ch);
  text-indent: calc(var(--depth, 0) * -2ch - 2ch);
}
/* Laid out as it's scrolled to, so a long response is there at once. */
.din-json-inside:not([hidden]), .din-json-chunk { content-visibility: auto; contain-intrinsic-height: auto calc(var(--lines) * 20px); }
.din-json-line:hover { background: light-dark(#0000000a, #ffffff0d); }
.din-json-key { color: light-dark(#0b4fae, #8ab8ff); }
.din-json-string { color: light-dark(#1a6b35, #8fd6a0); }
.din-json-number { color: light-dark(#99430a, #f0b27a); }
.din-json-word { color: light-dark(#8429a8, #d5a3f0); }
.din-json-string a { color: inherit; text-decoration: underline; text-decoration-color: light-dark(#1a6b3566, #8fd6a066); }
.din-json-string a:hover { text-decoration-color: currentColor; }
.din-json-fold {
  all: unset; position: absolute; top: 0; left: calc(var(--depth, 0) * 2ch - 20px);
  width: 20px; height: 20px; border-radius: 4px; text-indent: 0; text-align: center; user-select: none;
}
.din-json-fold::before {
  content: ''; display: inline-block; width: 5px; height: 5px; margin-bottom: 3px;
  border: solid light-dark(#6b7480, #8d95a0); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
}
.din-json-fold:hover::before { border-color: currentColor; }
.din-json-fold[aria-expanded=false]::before { margin-bottom: 1px; transform: rotate(-45deg); }
.din-json-line[data-folded]::after { content: ' \\2026  ' attr(data-folded); color: light-dark(#616a75, #979fa9); }
.din-json-bar a { padding: 4px 12px; border-radius: 14px; color: light-dark(#4b535d, #b3b9c2); text-decoration: none; cursor: default; }
.din-json-bar a:hover { background: light-dark(#0000000f, #ffffff14); }
.din-json-bar a[hidden] { display: none; }
.din-json-described { text-decoration: underline dotted light-dark(#0b4fae99, #8ab8ff99); text-underline-offset: 4px; border-radius: 3px; }
.din-json-described:hover, .din-json-described[aria-describedby] { background: light-dark(#0b4fae1a, #8ab8ff26); }
.din-json-described:focus-visible { outline: 2px solid light-dark(#0a5bd3, #8ab8ff); outline-offset: 1px; }
.din-json-deprecated { text-decoration: line-through; }
.din-json-tip {
  position: fixed; z-index: 2; box-sizing: border-box;
  width: max-content; max-width: min(360px, calc(100vw - 16px)); max-height: min(320px, calc(100vh - 16px)); overflow: auto;
  padding: 12px; border-radius: 12px; border: 1px solid light-dark(#d5d9de, #3a3d42);
  background: light-dark(#fff, #212327); color: light-dark(#24292f, #e2e5ea); box-shadow: 0 4px 16px #0003;
  font: 13px/20px system-ui, sans-serif; overflow-wrap: anywhere;
}
.din-json-tip[hidden] { display: none; }
.din-json-tip-title { font-weight: 600; }
.din-json-tip-facts { font-size: 12px; color: light-dark(#59626d, #a3aab4); }
.din-json-tip-deprecated { color: light-dark(#a3380b, #ffab85); }
.din-json-tip-text { white-space: pre-line; }
.din-json-tip-facts + .din-json-tip-text { margin-top: 4px; }
.din-json-tip-rows { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; align-items: baseline; }
* + .din-json-tip-rows { margin-top: 8px; }
.din-json-tip-label { color: light-dark(#59626d, #a3aab4); }
.din-json-tip-code { font: 12px ui-monospace, monospace; }
@media print { .din-json-bar, .din-json-fold, .din-json-tip { display: none; } .din-json-described { text-decoration: none; } }
`;

/**
 * Valid JSON's parts, one match each: a string, a mark, or a number or word.
 */
const TOKENS = /"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s[\]{},:"]+/g;

/** Characters that draw as nothing, or turn the text around them: they stay as the escapes they came as. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}]/u;

/**
 * A string as it's shown: "https:\/\/" and "\u00e9" as what they stand for,
 * which is the same JSON.
 * @param {string} token
 */
function readable(token) {
  if (!token.includes('\\')) return token;
  const value = JSON.parse(token);
  return UNSEEN.test(value.replace(/[\n\r\t]/g, '')) ? token : JSON.stringify(value);
}

/**
 * The array opening at `tokens[at]` as one line, when it holds only plain
 * values and is short enough (an empty object or array too), and where it
 * ends.
 * @param {string[]} tokens
 * @param {number} at
 */
function inlineEnd(tokens, at) {
  if (tokens[at + 1] === '}' || tokens[at + 1] === ']') return at + 1;
  if (tokens[at] !== '[') return -1;
  let width = 2;
  for (let i = at + 1; width <= INLINE_WIDTH; i++) {
    if (tokens[i] === ']') return i;
    if (tokens[i] === '[' || tokens[i] === '{') return -1;
    width += tokens[i] === ',' ? 2 : tokens[i].length;
  }
  return -1;
}

/**
 * JSON indented, as text.
 * @param {string[]} tokens
 */
function indent(tokens) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  const line = () => `\n${'  '.repeat(Math.min(depth, COLOR_DEPTH))}`;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{' || token === '[') {
      const end = inlineEnd(tokens, i);
      if (end >= 0) {
        for (; i <= end; i++) out.push(tokens[i] === ',' ? ', ' : readable(tokens[i]));
        i--;
      } else {
        depth++;
        out.push(token, line());
      }
    } else if (token === '}' || token === ']') {
      depth--;
      out.push(line(), token);
    } else if (token === ',') {
      out.push(token, line());
    } else {
      out.push(token === ':' ? ': ' : readable(token));
    }
  }
  return out.join('');
}

/**
 * Text in elements of CHUNK_LINES lines each, for the page to lay out only
 * those in sight.
 * @param {string} text
 */
function chunks(text) {
  const root = document.createDocumentFragment();
  for (let from = 0; from < text.length; ) {
    let to = from;
    let lines = 0;
    while (lines < CHUNK_LINES && to < text.length) {
      const next = text.indexOf('\n', to);
      to = next < 0 ? text.length : next + 1;
      lines++;
    }
    const chunk = document.createElement('div');
    chunk.className = 'din-json-chunk';
    chunk.style.cssText = '--lines:' + lines;
    chunk.textContent = text.slice(from, to);
    root.append(chunk);
    from = to;
  }
  return root;
}

/**
 * @param {string} name
 * @param {string} [text]
 */
function span(name, text) {
  const element = document.createElement('span');
  element.className = `din-json-${name}`;
  if (text !== undefined) element.textContent = text;
  return element;
}

/**
 * A string, number, true, false or null, colored; a web address a link.
 * @param {string} token
 */
function scalar(token) {
  if (token[0] !== '"') return span(/^[-\d]/.test(token) ? 'number' : 'word', token);
  const text = readable(token);
  if (!/^"https?:/i.test(text)) return span('string', text);
  const address = JSON.parse(token);
  if (/\s/.test(address) || !URL.canParse(address)) return span('string', text);
  const link = document.createElement('a');
  link.href = address;
  link.rel = 'noreferrer';
  link.textContent = text.slice(1, -1);
  const string = span('string');
  string.append('"', link, '"');
  return string;
}

/**
 * Folds an object or array, or opens it.
 * @param {Element} fold
 * @param {boolean} open
 */
function setOpen(fold, open) {
  const line = /** @type {HTMLElement} */ (fold.parentElement);
  const inside = /** @type {HTMLElement} */ (line.nextElementSibling);
  fold.setAttribute('aria-expanded', String(open));
  if (open) {
    inside.removeAttribute('hidden');
    delete line.dataset.folded;
  } else {
    // Find in page looks inside, and opens it (beforematch).
    inside.setAttribute('hidden', 'until-found');
    const count = inside.dataset.count;
    line.dataset.folded = `${count} ${count === '1' ? 'item' : 'items'}`;
  }
}

/**
 * JSON as elements: a line each, what's in an object or array in an element
 * after the line it opens on. Null when it's nested too deep. Each key goes
 * into `keys`, with its value's place.
 * @param {string[]} tokens
 * @param {{ element: HTMLElement, place: Place, name: string }[]} keys
 */
function draw(tokens, keys) {
  const root = document.createDocumentFragment();
  /** @type {{ inside: HTMLElement, count: number, place: Place, array: boolean }[]} */
  const open = [];
  /** The latest key's value's. @type {Place | null} */
  let keyed = null;
  /** @type {DocumentFragment | HTMLElement} */
  let parent = root;
  /** @type {HTMLElement | null} */
  let line = null;
  const current = () => {
    if (!line) {
      line = document.createElement('div');
      line.className = 'din-json-line';
      if (open.length) line.append('  '.repeat(open.length));
      parent.append(line);
    }
    return line;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '{' || token === '[') {
      const end = inlineEnd(tokens, i);
      if (end >= 0) {
        for (; i <= end; i++) {
          current().append(tokens[i] === ',' ? ', ' : /^[[\]{}]/.test(tokens[i]) ? tokens[i] : scalar(tokens[i]));
        }
        i--;
        continue;
      }
      if (open.length >= COLOR_DEPTH) return null;
      const fold = document.createElement('button');
      fold.className = 'din-json-fold';
      fold.setAttribute('aria-expanded', 'true');
      fold.setAttribute('aria-label', token === '{' ? 'Object' : 'Array');
      current().prepend(fold);
      current().append(token);
      const inside = document.createElement('div');
      inside.className = 'din-json-inside';
      parent.append(inside);
      const around = open.at(-1);
      const place = !around ? { up: null, step: '' } : around.array ? { up: around.place, step: around.count - 1 } : keyed;
      open.push({ inside, count: 1, place: /** @type {Place} */ (place), array: token === '[' });
      parent = inside;
      line = null;
    } else if (token === '}' || token === ']') {
      const closed = /** @type {{ inside: HTMLElement, count: number }} */ (open.pop());
      closed.inside.dataset.count = String(closed.count);
      closed.inside.style.cssText = '--depth:' + (open.length + 1) + ';--lines:' + closed.count;
      parent = open.at(-1)?.inside ?? root;
      line = null;
      current().append(token);
    } else if (token === ',') {
      current().append(token);
      line = null;
      const inside = open.at(-1);
      if (inside) inside.count++;
    } else if (token === ':') {
      current().append(': ');
    } else if (tokens[i + 1] === ':') {
      const element = span('key', readable(token));
      const name = JSON.parse(token);
      keyed = { up: open[open.length - 1].place, step: name };
      keys.push({ element, place: keyed, name });
      current().append(element);
    } else {
      current().append(scalar(token));
    }
  }
  return root;
}

/**
 * @param {string} label
 * @param {() => void} press
 */
function button(label, press) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', press);
  return element;
}

// --- What its schema says of it --------------------------------------------
//
// A schema is a stranger's, as the JSON is, and JSON Schema can ask for a lot
// of whoever reads it. So this isn't a validator: it follows the JSON down
// through the few keywords that say which description is whose (properties,
// items, $ref and the like), and shows the description's own words as text.
// Regular expressions are never run, a $ref only ever goes where main lets it
// (json-schema.mts), each schema is taken once per value however they refer to
// each other, and STEPS bounds the whole of it.

/** Schemas looked at for a page, all told; past it, what's found so far is shown. */
const STEPS = 1_000_000;
/** Rounds of fetching what's referred to, each a file deeper. */
const ROUNDS = 6;
const TEXT_LENGTH = 1_000;
const TITLE_LENGTH = 100;
const ALLOWED_SHOWN = 8;
const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

/**
 * A place in the JSON: a key or an index in the place it's inside of. The
 * whole of it is the one with no `up`.
 * @typedef {{ up: Place | null, step: string | number }} Place
 */
/** @typedef {Record<string, unknown>} Schema */
/** @typedef {{ url: string, root: Schema }} File */
/**
 * A schema for a value, and whether it may be another's: one of an anyOf's or
 * oneOf's that all fit.
 * @typedef {{ schema: Schema, file: File, maybe: boolean }} Applied
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * An object's own property: a schema's "__proto__" is only ever its own.
 * @param {unknown} object
 * @param {string | number} name
 * @returns {unknown}
 */
const own = (object, name) =>
  typeof object === 'object' && object !== null && Object.hasOwn(object, name)
    ? /** @type {Record<string, unknown>} */ (object)[name]
    : undefined;

/** Words already made fit to show, by length: a list's items all have the same. @type {Map<number, Map<string, string>>} */
const cleaned = new Map();

/**
 * A schema's words as text to show: nothing unseen or that turns the text
 * around it, and no longer than `max`.
 * @param {unknown} value
 * @param {number} max
 */
function words(value, max) {
  if (typeof value !== 'string') return '';
  let known = cleaned.get(max);
  if (!known) cleaned.set(max, (known = new Map()));
  const before = known.get(value);
  if (before !== undefined) return before;
  const text = value
    .slice(0, max * 2)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/gu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const result = text.length > max || value.length > max * 2 ? `${text.slice(0, max).trimEnd()}…` : text;
  known.set(value, result);
  return result;
}

/**
 * Whether a value is of a type.
 * @param {unknown} value
 * @param {unknown} type
 */
function isType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isObject(value);
  if (type === 'integer') return Number.isInteger(value);
  return typeof value === type;
}

/**
 * Whether one of an anyOf's schemas may be the value's, by its type and the
 * constants that tell such schemas apart.
 * @param {Schema} schema
 * @param {unknown} value
 */
function mayFit(schema, value) {
  const type = own(schema, 'type');
  if (typeof type === 'string' && !isType(value, type)) return false;
  if (Array.isArray(type) && !type.slice(0, TYPES.length).some((one) => isType(value, one))) return false;
  const properties = own(schema, 'properties');
  if (!isObject(value) || !isObject(properties)) return true;
  return !Object.keys(value).slice(0, 100).some((name) => {
    const constant = own(own(properties, name), 'const');
    return constant !== undefined && typeof constant !== 'object' && constant !== value[name];
  });
}

/** Follows a page's JSON through its schema's files. */
class Schemas {
  /**
   * @param {unknown} json
   * @param {File} root
   * @param {string} fragment the part of it that's the JSON's schema ("#/$defs/info"), or "" for all of it
   */
  constructor(json, root, fragment) {
    this.json = json;
    this.root = root;
    this.fragment = fragment;
    this.steps = STEPS;
    /** Every file by the addresses it goes by; null for one that couldn't be had. @type {Map<string, File | null>} */
    this.files = new Map();
    /** Files referred to and not had yet. @type {Set<string>} */
    this.wanted = new Set();
    /** @type {Map<Place, Applied[]>} */
    this.places = new Map();
    /** @type {Map<Place, unknown>} */
    this.values = new Map();
  }

  /** Starts over, with the files that have come since. */
  restart() {
    this.steps = STEPS / ROUNDS;
    this.wanted.clear();
    this.places.clear();
  }

  /**
   * @param {string} address
   * @param {File | null} file
   */
  add(address, file) {
    this.files.set(address, file);
    if (!file) return;
    this.files.set(file.url, file);
    // What it calls itself, for its references to itself by that name. Never fetched.
    const id = own(file.root, '$id');
    if (typeof id === 'string' && URL.canParse(id, file.url)) {
      const named = new URL(id, file.url);
      named.hash = '';
      if (!this.files.has(named.href)) this.files.set(named.href, file);
    }
  }

  /**
   * What a $ref means, if its file is here; asks for the file if not.
   * @param {string} ref
   * @param {File} file
   * @returns {{ schema: Schema, file: File } | null}
   */
  refer(ref, file) {
    if (ref.length > 2_048 || !URL.canParse(ref, file.url)) return null;
    const url = new URL(ref, file.url);
    const fragment = url.hash.slice(1);
    url.hash = '';
    const target = ref.startsWith('#') ? file : this.files.get(url.href);
    if (target === undefined) this.wanted.add(url.href);
    if (!target) return null;
    /** @type {unknown} */
    let at = target.root;
    if (fragment.startsWith('/')) {
      let pointer;
      try {
        pointer = decodeURIComponent(fragment);
      } catch {
        return null;
      }
      const steps = pointer.split('/');
      if (steps.length > 32) return null;
      for (const step of steps.slice(1)) at = own(at, step.replaceAll('~1', '/').replaceAll('~0', '~'));
    } else if (fragment) {
      const named = [own(at, '$defs'), own(at, 'definitions')]
        .flatMap((group) => (isObject(group) ? Object.values(group) : []))
        .slice(0, 1_000);
      this.steps -= named.length;
      at = named.find((one) => own(one, '$anchor') === fragment || own(one, '$id') === `#${fragment}`);
    }
    return isObject(at) ? { schema: at, file: target } : null;
  }

  /**
   * Schemas with all they bring in: what they refer to, and are made of.
   * Each once, the nearest first, its own words before those it refers to.
   * @param {Applied[]} applied
   * @param {unknown} value
   */
  spread(applied, value) {
    /** @type {Map<Schema, Applied>} */
    const seen = new Map();
    const queue = [...applied];
    for (let i = 0; i < queue.length && this.steps > 0; i++) {
      this.steps--;
      const { schema, file, maybe } = queue[i];
      const before = seen.get(schema);
      if (before && (!before.maybe || maybe)) continue;
      seen.set(schema, queue[i]);
      const ref = own(schema, '$ref');
      const target = typeof ref === 'string' ? this.refer(ref, file) : null;
      if (target) queue.push({ ...target, maybe });
      for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
        const list = own(schema, keyword);
        if (!Array.isArray(list)) continue;
        const parts = [];
        for (const part of list.slice(0, 100)) {
          this.steps--;
          if (!isObject(part)) continue;
          if (keyword === 'allOf') {
            parts.push({ schema: part, file });
            continue;
          }
          // Whether it fits takes a look at the value.
          this.steps -= 10;
          const partRef = own(part, '$ref');
          const referred = typeof partRef === 'string' ? this.refer(partRef, file) : null;
          if (mayFit(part, value) && (!referred || mayFit(referred.schema, value))) parts.push({ schema: part, file });
        }
        for (const part of parts) queue.push({ ...part, maybe: maybe || (keyword !== 'allOf' && parts.length > 1) });
      }
    }
    return [...seen.values()];
  }

  /**
   * @param {Place} place
   * @returns {unknown}
   */
  value(place) {
    if (!place.up) return this.json;
    if (!this.values.has(place)) this.values.set(place, own(this.value(place.up), place.step));
    return this.values.get(place);
  }

  /**
   * The schemas for the value at a place.
   * @param {Place} place
   * @returns {Applied[]}
   */
  at(place) {
    const known = this.places.get(place);
    if (known) return known;
    const { up, step } = place;
    /** @type {Applied[]} */
    let applied = [];
    if (!up) {
      // A part that isn't there says nothing, rather than the whole file something wrong.
      const start = this.refer(this.fragment || '#', this.root);
      if (start) applied = [{ ...start, maybe: false }];
    } else {
      for (const { schema, file, maybe } of this.at(up)) {
        /** @type {unknown} */
        let child;
        if (typeof step === 'string') {
          child = own(own(schema, 'properties'), step);
          // A pattern might have been this one's, and isn't tried.
          if (child === undefined && !own(schema, 'patternProperties')) child = own(schema, 'additionalProperties');
        } else {
          const items = own(schema, 'items');
          const tuple = Array.isArray(items) ? items : own(schema, 'prefixItems');
          child = Array.isArray(tuple) && step < tuple.length ? tuple[step] : Array.isArray(items) ? own(schema, 'additionalItems') : items;
        }
        if (isObject(child)) applied.push({ schema: child, file, maybe });
      }
    }
    const all = applied.length ? this.spread(applied, this.value(place)) : applied;
    this.places.set(place, all);
    return all;
  }
}

/**
 * What a keyword says, by the first schema that's surely the value's to have
 * it; or by those that may be, when they all say the same.
 * @template T
 * @param {Applied[]} applied
 * @param {(schema: Schema) => T | undefined} read
 * @returns {T | undefined}
 */
function said(applied, read) {
  /** @type {Set<T>} */
  const maybe = new Set();
  for (const one of applied) {
    const value = read(one.schema);
    if (value === undefined) continue;
    if (!one.maybe) return value;
    maybe.add(value);
  }
  return maybe.size === 1 ? [...maybe][0] : undefined;
}

/**
 * @param {Applied[]} applied
 * @param {string} keyword
 * @param {number} max
 */
const text = (applied, keyword, max) => said(applied, (schema) => words(own(schema, keyword), max) || undefined);

/**
 * @param {Applied[]} applied
 * @param {string} keyword
 */
const flag = (applied, keyword) => said(applied, (schema) => own(schema, keyword) === true || undefined) === true;

/**
 * @param {Applied[]} applied
 * @param {string} name
 */
function titleOf(applied, name) {
  const title = text(applied, 'title', TITLE_LENGTH);
  const plain = (/** @type {string} */ value) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return title && plain(title) !== plain(name) ? title : undefined;
}

/**
 * A plain value as JSON, or undefined.
 * @param {unknown} value
 * @param {number} max
 */
function plainValue(value, max) {
  if (value === undefined || (typeof value === 'object' && value !== null)) return undefined;
  if (typeof value !== 'string') return String(value);
  return `"${words(value, max)}"`;
}

/** @param {Applied[]} applied */
function allowedValues(applied) {
  return said(applied, (schema) => {
    const values = own(schema, 'enum') ?? (own(schema, 'const') === undefined ? undefined : [own(schema, 'const')]);
    return Array.isArray(values) && values.length ? values : undefined;
  });
}

/**
 * Its types in words: "array of strings", "integer or null".
 * @param {Applied[]} applied
 */
function typeOf(applied) {
  const types = said(applied, (schema) => {
    const type = own(schema, 'type');
    const known = (Array.isArray(type) ? type.slice(0, TYPES.length) : [type]).filter((one) => TYPES.includes(one));
    return known.length ? known.join(' or ') : undefined;
  });
  if (!types) return undefined;
  const items = said(applied, (schema) => {
    const type = own(own(schema, 'items'), 'type');
    return typeof type === 'string' && TYPES.includes(type) && type !== 'null' ? type : undefined;
  });
  return items ? types.replace(/\barray\b/, `array of ${items}s`) : types;
}

/**
 * "1 – 100", "at least 1" or "at most 100", from a pair of keywords.
 * @param {Applied[]} applied
 * @param {string} low
 * @param {string} high
 */
function between(applied, low, high) {
  const bound = (/** @type {string} */ keyword) =>
    said(applied, (schema) => {
      const value = own(schema, keyword);
      // Past what a number holds exactly it's a type's own limit (int64's), written wrong.
      return typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
    });
  const from = bound(low);
  const to = bound(high);
  const written = (/** @type {number} */ value) => value.toLocaleString('en', { maximumFractionDigits: 20 });
  if (from !== undefined && to !== undefined) return from === to ? written(from) : `${written(from)} – ${written(to)}`;
  if (from !== undefined) return `at least ${written(from)}`;
  return to === undefined ? undefined : `at most ${written(to)}`;
}

/** Whether there's more to say of a key than its type, for it to be marked. @param {Applied[]} applied @param {string} name */
const isDescribed = (applied, name) =>
  Boolean(text(applied, 'description', TEXT_LENGTH) || titleOf(applied, name) || allowedValues(applied) || flag(applied, 'deprecated'));

/**
 * @param {string} name
 * @param {Applied[]} applied its value's
 * @param {Applied[]} around those of the object it's in
 */
function describe(name, applied, around) {
  const tip = document.createDocumentFragment();
  /** @param {string} kind @param {string} [content] */
  const part = (kind, content) => {
    const element = document.createElement('div');
    element.className = `din-json-tip-${kind}`;
    if (content !== undefined) element.textContent = content;
    return element;
  };
  const title = titleOf(applied, name);
  if (title) tip.append(part('title', title));

  const required = around.some(({ schema, maybe }) => {
    const names = own(schema, 'required');
    return !maybe && Array.isArray(names) && names.slice(0, 1_000).includes(name);
  });
  const facts = [
    typeOf(applied),
    text(applied, 'format', 40),
    required && 'required',
    flag(applied, 'readOnly') && 'read only',
    flag(applied, 'writeOnly') && 'write only',
  ].filter((fact) => typeof fact === 'string');
  const deprecated = flag(applied, 'deprecated');
  if (facts.length || deprecated) {
    const line = part('facts', facts.join(' · '));
    if (deprecated) {
      if (facts.length) line.append(' · ');
      line.append(span('tip-deprecated', 'deprecated'));
    }
    tip.append(line);
  }

  const description = text(applied, 'description', TEXT_LENGTH);
  if (description) tip.append(part('text', description));

  const rows = part('rows');
  /** @param {string} label @param {string | HTMLElement | undefined} content */
  const row = (label, content) => {
    if (content) rows.append(span('tip-label', label), content instanceof HTMLElement ? content : span('tip-value', content));
  };
  const allowed = allowedValues(applied);
  if (allowed) {
    const values = span('tip-value');
    const shown = allowed.slice(0, ALLOWED_SHOWN).flatMap((value) => plainValue(value, 40) ?? []);
    shown.forEach((value, i) => values.append(i ? ', ' : '', span('tip-code', value)));
    if (allowed.length > shown.length) values.append(shown.length ? ` and ${allowed.length - shown.length} more` : '');
    if (shown.length) row(allowed.length === 1 ? 'Always' : 'One of', values);
  }
  row('Range', between(applied, 'minimum', 'maximum'));
  row('Above', between(applied, 'exclusiveMinimum', '')?.replace('at least ', ''));
  row('Below', between(applied, '', 'exclusiveMaximum')?.replace('at most ', ''));
  row('Characters', between(applied, 'minLength', 'maxLength'));
  row('Items', between(applied, 'minItems', 'maxItems'));
  const standard = said(applied, (schema) => plainValue(own(schema, 'default'), 80));
  if (standard) row('Default', span('tip-code', standard));
  if (rows.childElementCount) tip.append(rows);
  return tip;
}

/**
 * Shows what's known of a key by it, while it's pointed at or has the
 * keyboard's focus.
 * @param {HTMLElement} formatted
 * @param {(key: HTMLElement) => DocumentFragment} content
 */
function setupTip(formatted, content) {
  const tip = document.createElement('div');
  tip.className = 'din-json-tip';
  tip.id = 'din-json-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  /** @type {HTMLElement | null} */
  let shown = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;

  const hide = () => {
    clearTimeout(timer);
    tip.hidden = true;
    shown?.removeAttribute('aria-describedby');
    shown = null;
  };
  /** @param {HTMLElement} key */
  const show = (key) => {
    clearTimeout(timer);
    if (shown === key) return;
    hide();
    tip.replaceChildren(content(key));
    tip.hidden = false;
    tip.scrollTop = 0;
    shown = key;
    key.setAttribute('aria-describedby', tip.id);
    const at = key.getClientRects()[0] ?? key.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    const below = at.bottom + 4;
    const fits = below + height <= innerHeight - 8 || at.top - 4 - height < 8;
    tip.style.left = `${Math.max(8, Math.min(at.left, document.documentElement.clientWidth - width - 8))}px`;
    tip.style.top = `${fits ? Math.min(below, Math.max(8, innerHeight - height - 8)) : at.top - 4 - height}px`;
  };
  /** @param {EventTarget | null} target */
  const keyAt = (target) =>
    target instanceof Element ? /** @type {HTMLElement | null} */ (target.closest('.din-json-described')) : null;

  formatted.addEventListener('pointerover', (event) => {
    const key = keyAt(event.target);
    if (!key) return;
    clearTimeout(timer);
    if (key !== shown) timer = setTimeout(() => show(key), shown ? 100 : 300);
  });
  // Time to reach the tooltip, whose words can be selected.
  const leave = () => {
    clearTimeout(timer);
    timer = setTimeout(hide, 200);
  };
  formatted.addEventListener('pointerout', (event) => {
    if (keyAt(event.target)) leave();
  });
  tip.addEventListener('pointerenter', () => clearTimeout(timer));
  tip.addEventListener('pointerleave', leave);

  // One stop for Tab, and the arrows from key to key.
  formatted.addEventListener('focusin', (event) => {
    const key = keyAt(event.target);
    if (key?.matches(':focus-visible')) show(key);
  });
  formatted.addEventListener('focusout', hide);
  formatted.addEventListener('keydown', (event) => {
    const key = keyAt(event.target);
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!key || !step || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const keys = /** @type {NodeListOf<HTMLElement>} */ (formatted.querySelectorAll('.din-json-described'));
    let i = [...keys].indexOf(key) + step;
    while (keys[i] && !keys[i].checkVisibility()) i += step;
    const next = keys[i];
    if (!next) return;
    key.removeAttribute('tabindex');
    next.tabIndex = 0;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hide();
  });
  window.addEventListener('scroll', (event) => {
    if (event.target === tip || !shown) return;
    // The arrows scroll to the key they show.
    const at = shown.getBoundingClientRect();
    if (shown === document.activeElement && at.top >= 0 && at.bottom <= innerHeight) {
      const key = shown;
      hide();
      show(key);
    } else {
      hide();
    }
  }, { capture: true, passive: true });
  window.addEventListener('blur', hide);
  window.addEventListener('resize', hide);
  return hide;
}

/**
 * Marks the keys the page's schema describes, if it has one.
 * @param {unknown} json
 * @param {{ element: HTMLElement, place: Place, name: string }[]} keys
 * @param {HTMLElement} formatted
 * @param {HTMLAnchorElement} link to the schema, shown once there is one
 */
async function explain(json, keys, formatted, link) {
  const named = own(json, '$schema');
  /** @param {{ url: string, text: string } | null} got @returns {File | null} */
  const read = (got) => {
    try {
      const root = got && JSON.parse(got.text);
      return got && isObject(root) ? { url: got.url, root } : null;
    } catch {
      return null;
    }
  };
  const got = await ipcRenderer.invoke('json-schema:open', typeof named === 'string' && !Array.isArray(json) ? named : null);
  const root = read(got);
  if (!root) return;
  const schemas = new Schemas(json, root, got.fragment);
  schemas.add(root.url, root);
  link.href = root.url + got.fragment;
  link.hidden = false;

  /** @type {Map<HTMLElement, { place: Place, name: string }>} */
  const described = new Map();
  let started = false;
  for (let round = 0; round < ROUNDS; round++) {
    schemas.restart();
    for (const { element, place, name } of keys) {
      if (schemas.steps <= 0) break;
      const applied = schemas.at(place);
      if (!applied.length || !isDescribed(applied, name)) continue;
      element.classList.add('din-json-described');
      element.classList.toggle('din-json-deprecated', flag(applied, 'deprecated'));
      described.set(element, { place, name });
    }
    if (described.size && !started) {
      started = true;
      setupTip(formatted, (element) => {
        const { place, name } = /** @type {{ place: Place, name: string }} */ (described.get(element));
        schemas.steps = STEPS / ROUNDS;
        return describe(name, schemas.at(place), place.up ? schemas.at(place.up) : []);
      });
    }
    if (!schemas.wanted.size) break;
    // Main answers for only so many.
    await Promise.all(
      [...schemas.wanted].map(async (address, i) => {
        schemas.add(address, i < 20 ? read(await ipcRenderer.invoke('json-schema:ref', address)) : null);
      }),
    );
  }
  const first = formatted.querySelector('.din-json-described');
  if (first instanceof HTMLElement && !formatted.querySelector('.din-json-described[tabindex]')) first.tabIndex = 0;
}

// --- The page ---------------------------------------------------------------

/** Draws the page's JSON, if it's valid and not too large; false when it's left as it is. */
function show() {
  const raw = document.body?.querySelector('pre');
  const source = raw?.textContent;
  if (!raw || !source || source.length > SHOW_LIMIT) return false;
  /** @type {unknown} */
  let json;
  try {
    json = JSON.parse(source);
  } catch {
    return false;
  }
  const tokens = () => /** @type {string[]} */ (source.match(TOKENS) ?? []);

  const formatted = document.createElement('pre');
  /** @type {{ element: HTMLElement, place: Place, name: string }[]} */
  const keys = [];
  let foldable = false;
  let drawn = false;
  const format = () => {
    drawn = true;
    const parts = tokens();
    const elements = source.length <= COLOR_LIMIT && parts.length / 2 <= COLOR_VALUES ? draw(parts, keys) : null;
    if (!elements) keys.length = 0;
    formatted.append(elements ?? chunks(indent(parts)));
    foldable = folds().length > 0;
  };
  formatted.dataset.view = '';
  raw.dataset.view = '';

  const bar = document.createElement('div');
  bar.className = 'din-json-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'JSON');

  const folds = () => [...formatted.querySelectorAll('.din-json-inside .din-json-fold')];
  /** @param {boolean} open */
  const foldAll = (open) => folds().forEach((fold) => setOpen(fold, open));
  const collapse = button('Collapse all', () => foldAll(false));
  const expand = button('Expand all', () => {
    foldAll(true);
    // The outermost too, which Collapse all leaves open.
    formatted.querySelectorAll('.din-json-fold').forEach((fold) => setOpen(fold, true));
  });
  /** @param {boolean} asRaw */
  const view = (asRaw) => {
    if (!asRaw && !drawn) format();
    raw.hidden = !asRaw;
    formatted.hidden = asRaw;
    showFormatted.setAttribute('aria-pressed', String(!asRaw));
    showRaw.setAttribute('aria-pressed', String(asRaw));
    collapse.hidden = expand.hidden = asRaw || !foldable;
  };
  const showFormatted = button('Formatted', () => view(false));
  const showRaw = button('Raw', () => view(true));

  // By the copy command: navigator.clipboard is only for https pages.
  const copy = button('Copy', () => {
    /** @param {ClipboardEvent} event */
    const put = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      event.clipboardData?.setData('text/plain', raw.hidden ? indent(tokens()) : source);
    };
    window.addEventListener('copy', put, { capture: true, once: true });
    const copied = document.execCommand('copy');
    window.removeEventListener('copy', put, { capture: true });
    if (!copied) return;
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  });

  const schema = document.createElement('a');
  schema.textContent = 'Schema';
  schema.rel = 'noreferrer';
  schema.hidden = true;

  bar.append(showFormatted, showRaw, document.createElement('span'), schema, collapse, expand, copy);
  view(source.length > FORMAT_LIMIT);

  formatted.addEventListener('click', (event) => {
    const fold = event.target instanceof Element ? event.target.closest('.din-json-fold') : null;
    if (fold) setOpen(fold, fold.getAttribute('aria-expanded') === 'false');
  });
  formatted.addEventListener('beforematch', (event) => {
    // It's sent for one of them, though those around it may be folded too.
    let inside = event.target instanceof Element ? event.target.closest('.din-json-inside') : null;
    while (inside) {
      const fold = inside.previousElementSibling?.querySelector('.din-json-fold');
      if (fold) setOpen(fold, true);
      inside = inside.parentElement?.closest('.din-json-inside') ?? null;
    }
  });

  document.body.classList.add('din-json');
  document.body.prepend(bar, formatted);
  if (keys.length) explain(json, keys, formatted, schema).catch(() => {});
  return true;
}

if (window === window.top && /^(?:application|text)\/(?:[^;]+\+)?json$/i.test(document.contentType)) {
  // From the start, so Chromium's own bar isn't seen first.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  document.adoptedStyleSheets.push(sheet);
  const start = () => {
    if (!show()) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet);
  };
  // A page that may run no scripts (Content-Security-Policy: sandbox) gets its
  // preloads only once Din runs something in it, when it's loaded already
  // (startPreloads in main.mts).
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
