/**
 * A page's accessibility tree, mirrored in its <din-page> for a screen reader.
 *
 * A page Din draws itself is rendered in no window anyone reads, so
 * whatever a screen reader would find in it is copied into the element's
 * shadow root: an element for each node of Chromium's tree, with its role,
 * name and states, out of sight (and out of the pointer's way) but not out
 * of the accessibility tree (the focused one where it is in the page, for
 * a magnifier or the screen reader's highlight). Main sends the tree while a screen reader runs,
 * and again as it changes (electron/offscreen-pages.mts, axStart); the page's
 * focus is followed here, so the screen reader says where the keyboard is,
 * and what the screen reader does here (activating a link, moving the
 * focus) is done to the page.
 */

/** A node of the page's tree, as main sends it. */
export interface AxNode {
  id: number;
  /** Chromium's role: an ARIA one (`link`), or its own (`StaticText`, `RootWebArea`). */
  role: string;
  name: string;
  value?: string;
  description?: string;
  props: Record<string, string | number | boolean>;
  children: number[];
  /** Its DOM node in the page, to act on. */
  dom?: number;
  /** Where it is, in the element's CSS pixels: given for the focused node, for a magnifier or the screen reader's highlight to follow. */
  box?: { x: number; y: number; width: number; height: number };
}

export interface AxTree {
  root: number | null;
  nodes: AxNode[];
}

/** Chromium's own roles as ARIA's, where they have one. */
const ROLES: Record<string, string> = {
  RootWebArea: 'document',
  image: 'img',
  Iframe: 'group',
  IframePresentational: 'group',
  DescriptionList: 'list',
  DescriptionListTerm: 'term',
  DescriptionListDetail: 'definition',
  Section: 'region',
  SectionWithoutName: '',
  LabelText: '',
  Canvas: 'img',
  Abbr: '',
  Ruby: '',
  Pre: '',
  Video: 'group',
  Audio: 'group',
};

/** Roles that sit in a line of text rather than making one (span, not div). */
const INLINE = new Set([
  'link', 'strong', 'emphasis', 'code', 'mark', 'img', 'image', 'time', 'subscript', 'superscript', 'insertion',
  'deletion', 'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'LabelText', 'Abbr',
]);

/** The protocol's properties, as ARIA's attributes. */
const STATES: Record<string, string> = {
  checked: 'aria-checked',
  expanded: 'aria-expanded',
  selected: 'aria-selected',
  pressed: 'aria-pressed',
  disabled: 'aria-disabled',
  required: 'aria-required',
  invalid: 'aria-invalid',
  readonly: 'aria-readonly',
  multiline: 'aria-multiline',
  level: 'aria-level',
  valuemin: 'aria-valuemin',
  valuemax: 'aria-valuemax',
  valuetext: 'aria-valuetext',
  hasPopup: 'aria-haspopup',
  modal: 'aria-modal',
  autocomplete: 'aria-autocomplete',
  orientation: 'aria-orientation',
  busy: 'aria-busy',
  live: 'aria-live',
  atomic: 'aria-atomic',
  relevant: 'aria-relevant',
  multiselectable: 'aria-multiselectable',
  setsize: 'aria-setsize',
  posinset: 'aria-posinset',
};

/** Roles whose value is a number on a range. */
const RANGES = new Set(['slider', 'progressbar', 'spinbutton', 'scrollbar', 'meter']);

/** The attributes the mirror sets on an element, to take off the ones a node no longer has. */
const owned = new WeakMap<Element, Set<string>>();

export class PageMirror {
  #root: ShadowRoot;
  #host: HTMLElement;
  #act: (dom: number, action: 'click' | 'focus') => void;
  #mayFocus: () => boolean;
  #container: HTMLElement | null = null;
  /** Each node's element (or text), kept from one tree to the next so focus and the screen reader's place stay. */
  #nodes = new Map<number, Node>();
  #focused: AxNode | null = null;
  /** Following the page's focus here, which isn't the screen reader moving it. */
  #following = false;

  constructor(host: HTMLElement, root: ShadowRoot, options: {
    act: (dom: number, action: 'click' | 'focus') => void;
    /** Whether the mirror may take the focus to follow the page's (not while an input method's field has it). */
    mayFocus: () => boolean;
  }) {
    this.#host = host;
    this.#root = root;
    this.#act = options.act;
    this.#mayFocus = options.mayFocus;
  }

  /** The node the page's focus is on, as of the last tree. */
  get focused(): AxNode | null {
    return this.#focused;
  }

  /** Whether there's a tree (a screen reader is running). */
  get active(): boolean {
    return this.#container !== null;
  }

  update(tree: AxTree): void {
    const byId = new Map<number, AxNode>();
    for (const node of Array.isArray(tree?.nodes) ? tree.nodes : []) if (typeof node?.id === 'number') byId.set(node.id, node);
    const root = typeof tree?.root === 'number' ? byId.get(tree.root) : undefined;
    if (!root) {
      this.#container?.remove();
      this.#container = null;
      this.#nodes.clear();
      this.#focused = null;
      return;
    }
    const container = this.#container ?? this.#makeContainer();
    const seen = new Set<number>();
    let focused: AxNode | null = null;
    const build = (node: AxNode): Node => {
      seen.add(node.id);
      if (node.props?.focused === true) focused = node;
      if (node.role === 'StaticText') {
        const known = this.#nodes.get(node.id);
        const text = known instanceof Text ? known : document.createTextNode('');
        this.#nodes.set(node.id, text);
        if (text.data !== node.name) text.data = node.name;
        return text;
      }
      const tag = node.role === 'LineBreak' ? 'br' : INLINE.has(node.role) ? 'span' : 'div';
      const known = this.#nodes.get(node.id);
      const el = known instanceof HTMLElement && known.localName === tag ? known : document.createElement(tag);
      this.#nodes.set(node.id, el);
      const children = node.children.flatMap((id) => {
        const child = byId.get(id);
        return child && !seen.has(id) ? [build(child)] : [];
      });
      if (!sameChildren(el, children)) el.replaceChildren(...children);
      dress(el, node);
      // The focused one where it is; the rest lie where they fall, unseen.
      const box = node.box;
      if (box && [box.x, box.y, box.width, box.height].every(Number.isFinite)) {
        Object.assign(el.style, { position: 'absolute', left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
      } else if (el.style.position) {
        el.removeAttribute('style');
      }
      return el;
    };
    const top = build(root);
    if (container.firstChild !== top || container.childNodes.length !== 1) container.replaceChildren(top);
    for (const id of [...this.#nodes.keys()]) if (!seen.has(id)) this.#nodes.delete(id);
    this.#focused = focused;
    this.#follow();
  }

  /** Put the focus on the page's focused node's element, while the page has the keyboard. */
  #follow(): void {
    const node = this.#focused;
    const el = node ? this.#nodes.get(node.id) : null;
    if (!(el instanceof HTMLElement) || document.activeElement !== this.#host || !this.#mayFocus()) return;
    if (this.#root.activeElement === el) return;
    this.#following = true;
    try {
      el.focus({ preventScroll: true });
    } finally {
      this.#following = false;
    }
  }

  #makeContainer(): HTMLElement {
    const container = document.createElement('div');
    // Over the page, unseen and out of the pointer's way: in the
    // accessibility tree (unlike display: none or visibility: hidden), with
    // the focused node where it is in the page.
    Object.assign(container.style, {
      position: 'absolute',
      inset: '0px',
      overflow: 'hidden',
      opacity: '0',
      pointerEvents: 'none',
    });
    // The screen reader activating a node (a click on it), or moving the
    // focus onto one: done to the page.
    container.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dom = domOf(e.target);
      if (dom !== null) this.#act(dom, 'click');
    }, true);
    container.addEventListener('focusin', (e) => {
      if (this.#following) return;
      const dom = domOf(e.target);
      if (dom !== null) this.#act(dom, 'focus');
    });
    this.#root.appendChild(container);
    this.#container = container;
    return container;
  }
}

function domOf(target: EventTarget | null): number | null {
  const el = target instanceof Element ? target.closest('[data-dom]') : null;
  const dom = Number(el?.getAttribute('data-dom'));
  return Number.isInteger(dom) && dom > 0 ? dom : null;
}

function sameChildren(el: Node, children: Node[]): boolean {
  const now = el.childNodes;
  if (now.length !== children.length) return false;
  for (let i = 0; i < children.length; i++) if (now[i] !== children[i]) return false;
  return true;
}

/** Give an element its node's role, name and states, and take away what it no longer has. */
function dress(el: HTMLElement, node: AxNode): void {
  const attrs = new Map<string, string>();
  const role = node.role in ROLES ? ROLES[node.role] : /^[a-z]/.test(node.role) ? node.role : '';
  if (role && role !== 'generic' && role !== 'none' && role !== 'presentation' && node.role !== 'LineBreak') attrs.set('role', role);
  if (node.dom !== undefined) attrs.set('data-dom', String(node.dom));
  if (node.props.focusable === true) attrs.set('tabindex', '-1');
  for (const [prop, value] of Object.entries(node.props)) {
    const attr = STATES[prop];
    if (!attr) continue;
    // What's said only when it's so.
    if ((prop === 'invalid' && value === 'false') || (typeof value === 'boolean' && !value && prop !== 'checked' && prop !== 'expanded' && prop !== 'selected' && prop !== 'pressed')) continue;
    attrs.set(attr, String(value));
  }
  if (node.value && RANGES.has(node.role) && Number.isFinite(Number(node.value))) attrs.set('aria-valuenow', node.value);
  else if (node.value && !attrs.has('aria-valuetext') && RANGES.has(node.role)) attrs.set('aria-valuetext', node.value);
  if (node.description) attrs.set('aria-description', node.description);
  // A name that isn't the node's own text (a button's label, an image's
  // alt, the page's title) is said as its label.
  const name = node.name.trim();
  if (name && (el.textContent ?? '').replace(/\s+/g, ' ').trim() !== name.replace(/\s+/g, ' ')) attrs.set('aria-label', node.name);
  const before = owned.get(el);
  if (before) for (const attr of before) if (!attrs.has(attr)) el.removeAttribute(attr);
  for (const [attr, value] of attrs) if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
  owned.set(el, new Set(attrs.keys()));
}
