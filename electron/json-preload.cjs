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
// FORMAT_LIMIT it's left as Chromium shows it, as is one that isn't valid.
//
// It's drawn from the isolated world, with a constructed stylesheet and no
// markup made from strings: the response's Content-Security-Policy, often
// default-src 'none', stops neither, and nothing in it is read as HTML.
//
// Registered with session.registerPreloadScript in main.mts, so it runs
// alongside each guest's own preload.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const COLOR_LIMIT = 2_000_000;
const COLOR_VALUES = 75_000;
const FORMAT_LIMIT = 20_000_000;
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
@media print { .din-json-bar, .din-json-fold { display: none; } }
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
 * after the line it opens on. Null when it's nested too deep.
 * @param {string[]} tokens
 */
function draw(tokens) {
  const root = document.createDocumentFragment();
  /** @type {{ inside: HTMLElement, count: number }[]} */
  const open = [];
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
      open.push({ inside, count: 1 });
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
    } else {
      current().append(tokens[i + 1] === ':' ? span('key', readable(token)) : scalar(token));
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

/** Draws the page's JSON, if it's valid and not too large; false when it's left as it is. */
function show() {
  const raw = document.body?.querySelector('pre');
  const source = raw?.textContent;
  if (!raw || !source || source.length > FORMAT_LIMIT) return false;
  try {
    JSON.parse(source);
  } catch {
    return false;
  }
  /** @type {string[]} */
  const tokens = source.match(TOKENS) ?? [];

  const formatted = document.createElement('pre');
  const values = tokens.length / 2;
  const elements = source.length <= COLOR_LIMIT && values <= COLOR_VALUES ? draw(tokens) : null;
  formatted.append(elements ?? chunks(indent(tokens)));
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
  const foldable = folds().length > 0;

  /** @param {boolean} asRaw */
  const view = (asRaw) => {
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
      event.clipboardData?.setData('text/plain', raw.hidden ? indent(tokens) : source);
    };
    window.addEventListener('copy', put, { capture: true, once: true });
    const copied = document.execCommand('copy');
    window.removeEventListener('copy', put, { capture: true });
    if (!copied) return;
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  });

  bar.append(showFormatted, showRaw, document.createElement('span'), collapse, expand, copy);
  view(false);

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
  return true;
}

if (window === window.top && /^(?:application|text)\/(?:[^;]+\+)?json$/i.test(document.contentType)) {
  // From the start, so Chromium's own bar isn't seen first.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  document.adoptedStyleSheets.push(sheet);
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      if (!show()) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet);
    },
    { once: true },
  );
}
