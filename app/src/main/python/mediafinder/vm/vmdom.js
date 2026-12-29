'use strict';
/*
 * vmdom.js — minimal DOM engine for the API Catcher virtual browser.
 * HTML parser + nodes + events + CSS selector subset. Built to execute
 * real-world page JavaScript inside Node's vm, not to render pixels.
 */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAWTEXT_TAGS = new Set(['script', 'style']);
const PLAINTEXT_TAGS = new Set(['textarea', 'title']);

const ENTITY_MAP = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const lower = ent.toLowerCase();
    return lower in ENTITY_MAP ? ENTITY_MAP[lower] : m;
  });
}

// ------------------------------------------------------------------ events
class Event {
  constructor(type, init) {
    this.type = type;
    this.bubbles = !!(init && init.bubbles);
    this.cancelable = !!(init && init.cancelable);
    this.composed = !!(init && init.composed);
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = 0; // NONE
    this.isTrusted = false;
    this.timeStamp = Date.now();
    this.defaultPrevented = false;
    this._propagationStopped = false;
    this._immediateStopped = false;
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this._propagationStopped = true; }
  stopImmediatePropagation() { this._propagationStopped = true; this._immediateStopped = true; }
  composedPath() { return this.target ? [this.target] : []; }
}

class CustomEvent extends Event {
  constructor(type, init) {
    super(type, init);
    this.detail = init && 'detail' in init ? init.detail : null;
  }
}

class MouseEvent extends Event {
  constructor(type, init) {
    super(type, init);
    init = init || {};
    this.view = null;
    this.detail = init.detail || 1;
    this.screenX = init.screenX || 0; this.screenY = init.screenY || 0;
    this.clientX = init.clientX || 0; this.clientY = init.clientY || 0;
    this.pageX = init.pageX || 0; this.pageY = init.pageY || 0;
    this.ctrlKey = !!init.ctrlKey; this.shiftKey = !!init.shiftKey;
    this.altKey = !!init.altKey; this.metaKey = !!init.metaKey;
    this.button = init.button || 0; this.buttons = init.buttons || 0;
    this.relatedTarget = init.relatedTarget || null;
  }
  getModifierState() { return false; }
}

class KeyboardEvent extends Event {
  constructor(type, init) {
    super(type, init);
    init = init || {};
    this.key = init.key || ''; this.code = init.code || '';
    this.location = init.location || 0; this.repeat = !!init.repeat;
    this.ctrlKey = !!init.ctrlKey; this.shiftKey = !!init.shiftKey;
    this.altKey = !!init.altKey; this.metaKey = !!init.metaKey;
    this.isComposing = false;
  }
  getModifierState() { return false; }
  get keyCode() { return (this.constructor._keyCodes && this.constructor._keyCodes[this.key]) || this.key.charCodeAt(0) || 0; }
  get which() { return this.keyCode; }
}
KeyboardEvent._keyCodes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };

class InputEvent extends Event {}
class FocusEvent extends Event {}
class ErrorEvent extends Event {
  constructor(type, init) { super(type, init); init = init || {}; this.message = init.message || ''; this.filename = init.filename || ''; this.lineno = init.lineno || 0; this.error = init.error || null; }
}
class MessageEvent extends Event {
  constructor(type, init) { super(type, init); this.data = init && init.data; this.origin = init && init.origin || ''; this.source = init && init.source || null; this.lastEventId = ''; }
}
class PopStateEvent extends Event {
  constructor(type, init) { super(type, init); this.state = init && 'state' in init ? init.state : null; }
}
class HashChangeEvent extends Event {
  constructor(type, init) { super(type, init); this.oldURL = (init && init.oldURL) || ''; this.newURL = (init && init.newURL) || ''; }
}
class StorageEvent extends Event {
  constructor(type, init) {
    super(type, init); init = init || {};
    this.key = init.key; this.oldValue = init.oldValue; this.newValue = init.newValue;
    this.url = init.url || ''; this.storageArea = init.storageArea || null;
  }
}
class ProgressEvent extends Event {
  constructor(type, init) { super(type, init); init = init || {}; this.lengthComputable = !!init.lengthComputable; this.loaded = init.loaded || 0; this.total = init.total || 0; }
}

class EventTarget {
  constructor() {
    // Map<type, Array<{fn, capture, once}>>
    this._listeners = this._listeners || new Map();
  }
  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return;
    const capture = !!(options && (options.capture === true || options === true));
    const once = !!(options && options.once === true);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const list = this._listeners.get(type);
    if (list.some((l) => l.fn === fn && l.capture === capture)) return;
    list.push({ fn, capture, once });
  }
  removeEventListener(type, fn, options) {
    const capture = !!(options && (options.capture === true || options === true));
    const list = this._listeners.get(type);
    if (!list) return;
    const i = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (i >= 0) list.splice(i, 1);
  }
  _fireEvent(event, phaseTargets) {
    // phaseTargets: ordered array of targets for the current phase
    event._immediateStopped = false;
    for (const target of phaseTargets) {
      const list = target._listeners && target._listeners.get(event.type);
      if (!list || !list.length) continue;
      const capturePhase = event.eventPhase === 1;
      for (const l of list.slice()) {
        if (l.capture !== capturePhase && !(event.eventPhase === 2)) continue;
        if (event._immediateStopped) break;
        event.currentTarget = target;
        try {
          if (typeof l.fn === 'function') l.fn.call(target, event);
          else if (typeof l.fn === 'object' && l.fn && typeof l.fn.handleEvent === 'function') l.fn.handleEvent(event);
        } catch (e) {
          if (this._onListenerError) this._onListenerError(e, event.type, target);
        }
        if (l.once) this.removeEventListener(event.type, l.fn, { capture: l.capture });
      }
      if (event._propagationStopped) break;
    }
  }
  dispatchEvent(event) {
    if (!event || typeof event.type !== 'string') throw new TypeError('dispatchEvent expects an Event');
    event.target = event.target || this;
    // build path: this → ancestors (… → document) → window
    const path = [];
    let n = this;
    while (n) { path.push(n); n = n.parentNode || null; }
    let extra = [];
    if (this.nodeType === 9) {
      extra = this._windowPath ? this._windowPath() : [];
    } else if (this.ownerDocument && this.ownerDocument._windowPath) {
      extra = this.ownerDocument._windowPath();
    }
    const full = path.concat(extra);
    // capture phase (top → target), excluding target
    event.eventPhase = 1;
    this._fireEvent(event, full.slice(0, -1).reverse().filter((t) => (t._listeners && t._listeners.get(event.type) && t._listeners.get(event.type).some((l) => l.capture))));
    if (!event._propagationStopped) {
      // at target
      event.eventPhase = 2;
      this._fireEvent(event, [this]);
    }
    // bubble phase (target's parent → top) if bubbles
    if (!event._propagationStopped && event.bubbles) {
      event.eventPhase = 3;
      this._fireEvent(event, full.slice(1).filter((t) => (t._listeners && t._listeners.get(event.type) && t._listeners.get(event.type).some((l) => !l.capture))));
    }
    event.eventPhase = 0;
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

// ------------------------------------------------------------------ nodes
let _idSeq = 0;

class Node extends EventTarget {
  constructor(nodeType, nodeName) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.parentNode = null;
    this.ownerDocument = null;
    this.childNodes = [];
    this._mutations = null; // doc-level mutation registry (set by document)
  }
  get connected() {
    let n = this;
    while (n) { if (n.nodeType === 9) return true; n = n.parentNode; }
    return false;
  }
  get isConnected() { return this.connected; }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    return sibs[sibs.indexOf(this) + 1] || null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    return i > 0 ? sibs[i - 1] : null;
  }
  get nextElementSibling() {
    let n = this.nextSibling;
    while (n && n.nodeType !== 1) n = n.nextSibling;
    return n;
  }
  get previousElementSibling() {
    let n = this.previousSibling;
    while (n && n.nodeType !== 1) n = n.previousSibling;
    return n;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get root() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n;
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    if (!child) throw new TypeError('insertBefore requires a node');
    if (child.nodeType === 11) { // fragment: splice its children in
      const kids = child.childNodes.slice();
      for (const k of kids) this.insertBefore(k, ref);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (this.ownerDocument) this._adopt(child);
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    this._notifyMutation('childList', { addedNodes: [child], removedNodes: [], target: this });
    return child;
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child);
    if (i < 0) throw new Error('removeChild: node not in this node');
    this.childNodes.splice(i, 1);
    child.parentNode = null;
    this._notifyMutation('childList', { addedNodes: [], removedNodes: [child], target: this });
    return child;
  }
  replaceChild(newChild, oldChild) {
    const i = this.childNodes.indexOf(oldChild);
    if (i < 0) throw new Error('replaceChild: old node not found');
    this.insertBefore(newChild, oldChild);
    this.removeChild(oldChild);
    return oldChild;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceWith(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const n of nodes) parent.insertBefore(n, this);
    parent.removeChild(this);
  }
  before(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const n of nodes) parent.insertBefore(n, this);
  }
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const next = this.nextSibling;
    for (const n of nodes) parent.insertBefore(n, next);
  }
  append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? (this.ownerDocument || makeDocument()).createTextNode(n) : n); }
  prepend(...nodes) {
    const first = this.firstChild;
    for (const n of nodes) this.insertBefore(typeof n === 'string' ? (this.ownerDocument || makeDocument()).createTextNode(n) : n, first);
  }
  cloneNode(deep) {
    const doc = this.ownerDocument;
    const clone = doc ? doc._cloneNode(this, false) : null;
    if (!clone) throw new Error('cloneNode requires ownerDocument');
    if (deep) {
      for (const c of this.childNodes.slice()) clone.appendChild(doc._cloneNode(c, true));
    }
    return clone;
  }
  contains(other) {
    let n = other;
    while (n) { if (n === this) return true; n = n.parentNode; }
    return false;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 4) return this.data;
    let s = '';
    for (const c of this.childNodes) s += c.textContent;
    return s;
  }
  set textContent(v) {
    if (this.nodeType === 3 || this.nodeType === 4) { this.data = String(v); return; }
    for (const c of this.childNodes.slice()) this.removeChild(c);
    if (v !== '' && v != null) this.appendChild((this.ownerDocument || makeDocument()).createTextNode(String(v)));
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  _adopt(node) {
    if (node.ownerDocument === this.ownerDocument) return;
    const setDoc = (n) => {
      n.ownerDocument = this.ownerDocument;
      for (const c of n.childNodes) setDoc(c);
    };
    setDoc(node);
  }
  _notifyMutation(type, record) {
    if (!this.ownerDocument || !this.ownerDocument._mutationObservers) return;
    this.ownerDocument._mutationObservers.forEach((obs) => obs._maybeRecord(this, type, record));
  }
  querySelector(sel) { return querySelectorImpl(this, sel, false)[0] || null; }
  querySelectorAll(sel) { return querySelectorImpl(this, sel, true); }
  getElementsByTagName(name) { return tagQuery(this, name); }
  getElementsByClassName(name) {
    const names = String(name).split(/\s+/).filter(Boolean);
    return elementQuery(this, (el) => names.every((n) => el.classList.contains(n)));
  }
  addEventListener(type, fn, options) {
    super.addEventListener(type, fn, options);
  }
}

class CharacterData extends Node {
  constructor(nodeType, nodeName, data) {
    super(nodeType, nodeName);
    this.data = String(data == null ? '' : data);
    this.length = this.data.length;
  }
  get data() { return this._data; }
  set data(v) { this._data = String(v); this.length = this._data.length; }
  get nodeValue() { return this.data; }
  set nodeValue(v) { this.data = v; }
  get length() { return this._data ? this._data.length : 0; }
  set length(_) { /* read-only */ }
  get wholeText() {
    let s = '';
    let n = this;
    while (n) { s = n.data + s; n = n.previousSibling; }
    return s;
  }
  substringData(offset, count) { return this.data.substr(offset, count); }
  appendData(s) { this.data += s; }
  insertData(offset, s) { this.data = this.data.slice(0, offset) + s + this.data.slice(offset); }
  deleteData(offset, count) { this.data = this.data.slice(0, offset) + this.data.slice(offset + count); }
  replaceData(offset, count, s) { this.data = this.data.slice(0, offset) + s + this.data.slice(offset + count); }
}

class Text extends CharacterData {
  constructor(data) { super(3, '#text', data); }
  splitText(offset) {
    const doc = this.ownerDocument;
    const tail = doc.createTextNode(this.data.slice(offset));
    this.data = this.data.slice(0, offset);
    if (this.parentNode) this.parentNode.insertBefore(tail, this.nextSibling);
    return tail;
  }
  remove() { if (this.parentNode && !this.data) this.parentNode.removeChild(this); else if (this.parentNode) this.parentNode.removeChild(this); }
  get assignedSlot() { return null; }
}

class Comment extends CharacterData {
  constructor(data) { super(8, '#comment', data); }
}

class DocumentFragment extends Node {
  constructor() { super(11, '#document-fragment'); }
  elementChildNodes() { return this.children; }
}

class Attr {
  constructor(name, value, namespace) {
    this._name = name;
    this._value = String(value);
    this.namespaceURI = namespace || null;
    this.ownerElement = null;
    this.specified = true;
  }
  get name() { return this._name; }
  get value() { return this._value; }
  set value(v) { this._value = String(v); if (this.ownerElement) this.ownerElement._attrChanged(this._name, this._value); }
  get nodeName() { return this._name; }
  get nodeType() { return 2; }
}

class CSSStyle {
  constructor() {
    this._props = new Map();
    this._onChange = null;
    return new Proxy(this, {
      get(t, prop) {
        // internals (_props/_onChange) and real members pass through untouched
        if (typeof prop !== 'string' || prop.charCodeAt(0) === 95 /* _ */ || prop in t) return t[prop];
        // camelCase / kebab property access
        const key = kebab(prop);
        return t._props.has(key) ? t._props.get(key) : '';
      },
      set(t, prop, value) {
        // internal members and non-style accessors are assigned directly (never stringified)
        if (typeof prop !== 'string' || prop.charCodeAt(0) === 95 /* _ */ ||
            prop === 'setProperty' || prop === 'getPropertyValue' ||
            prop === 'removeProperty' || prop === 'cssText' || prop === 'length' || prop === 'item' ||
            prop === 'parentRule' || prop === 'constructor') {
          t[prop] = value; return true;
        }
        t._props.set(kebab(prop), String(value));
        if (typeof t._onChange === 'function') t._onChange();
        return true;
      },
    });
  }
  setProperty(name, value, priority) {
    this._props.set(kebab(name), value == null ? '' : String(value) + (priority ? ' !important' : ''));
    if (this._onChange) this._onChange();
  }
  getPropertyValue(name) { return this._props.get(kebab(name)) || ''; }
  removeProperty(name) { const v = this._props.get(kebab(name)) || ''; this._props.delete(kebab(name)); if (this._onChange) this._onChange(); return v; }
  get cssText() {
    let s = '';
    for (const [k, v] of this._props) s += (s ? '; ' : '') + k + ': ' + v;
    return s;
  }
  set cssText(v) {
    this._props.clear();
    String(v).split(';').forEach((decl) => {
      const i = decl.indexOf(':');
      if (i > 0) this._props.set(kebab(decl.slice(0, i).trim()), decl.slice(i + 1).trim());
    });
    if (this._onChange) this._onChange();
  }
  get length() { return this._props.size; }
  item(i) { return [...this._props.keys()][i] || ''; }
  get parentRule() { return null; }
}

function kebab(prop) {
  if (prop.startsWith('--')) return prop;
  return prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

class DOMTokenList {
  constructor(owner, attrName) {
    this._owner = owner;
    this._attr = attrName;
    const self = this;
    return new Proxy(this, {
      get(t, prop) {
        if (prop in t || typeof prop === 'symbol') return t[prop];
        if (typeof prop === 'string' && /^\d+$/.test(prop)) return t._tokens()[+prop];
        return undefined;
      },
    });
  }
  _tokens() {
    const v = this._owner.getAttribute(this._attr);
    return v ? String(v).split(/\s+/).filter(Boolean) : [];
  }
  get length() { return this._tokens().length; }
  item(i) { return this._tokens()[i] || null; }
  contains(token) { return this._tokens().includes(token); }
  add(...tokens) {
    const set = new Set(this._tokens());
    for (const t of tokens) if (t) set.add(t);
    this._owner.setAttribute(this._attr, [...set].join(' '));
  }
  remove(...tokens) {
    const del = new Set(tokens);
    this._owner.setAttribute(this._attr, this._tokens().filter((t) => !del.has(t)).join(' '));
  }
  toggle(token, force) {
    const has = this.contains(token);
    const want = force === undefined ? !has : !!force;
    if (want) this.add(token); else this.remove(token);
    return want;
  }
  replace(oldT, newT) {
    if (!this.contains(oldT)) return false;
    this.remove(oldT); this.add(newT); return true;
  }
  forEach(fn, thisArg) { this._tokens().forEach(fn, thisArg); }
  entries() { return this._tokens().entries(); }
  keys() { return this._tokens().keys(); }
  values() { return this._tokens().values(); }
  [Symbol.iterator]() { return this._tokens()[Symbol.iterator](); }
  toString() { return this._tokens().join(' '); }
  get value() { return this.toString(); }
  set value(v) { this._owner.setAttribute(this._attr, String(v)); }
}

class DOMStringMap {
  constructor(owner) {
    this._owner = owner;
    return new Proxy(this, {
      get(t, prop) {
        if (prop === '_owner' || typeof prop === 'symbol') return t[prop];
        const v = t._owner.getAttribute('data-' + kebab(prop));
        return v == null ? undefined : v;
      },
      set(t, prop, value) {
        if (prop === '_owner' || typeof prop === 'symbol') { t[prop] = value; return true; }
        t._owner.setAttribute('data-' + kebab(prop), String(value));
        return true;
      },
      has(t, prop) {
        if (typeof prop === 'symbol') return prop in t;
        return t._owner.hasAttribute('data-' + kebab(prop));
      },
      deleteProperty(t, prop) {
        t._owner.removeAttribute('data-' + kebab(prop));
        return true;
      },
      ownKeys(t) {
        const attrs = t._owner._attributes;
        return [...attrs.keys()].filter((k) => k.startsWith('data-')).map((k) => k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
      },
      getOwnPropertyDescriptor(t, prop) {
        return { enumerable: true, configurable: true, value: t[prop] };
      },
    });
  }
}

class NodeList extends Array {
  item(i) { return this[i] || null; }
  forEach(fn, thisArg) { for (let i = 0; i < this.length; i++) fn.call(thisArg, this[i], i, this); }
  entries() { return this[Symbol.iterator](); }
  keys() { return this[Symbol.iterator](); }
  values() { return this[Symbol.iterator](); }
}

class HTMLCollection extends Array {
  namedItem(name) {
    for (const el of this) if (el.id === name || el.getAttribute('name') === name) return el;
    return null;
  }
  item(i) { return this[i] || null; }
}

class Element extends Node {
  constructor(namespace, localName) {
    super(1, localName);
    this.namespaceURI = namespace || 'http://www.w3.org/1999/xhtml';
    this._attributes = new Map(); // lowerName → Attr
    this._style = null;
    this._classList = null;
    this._dataset = null;
    this.scrollTop = 0; this.scrollLeft = 0;
    this.scrollHeight = 0; this.scrollWidth = 0;
    this.clientTop = 0; this.clientLeft = 0;
  }
  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  get attributes() {
    const arr = [...this._attributes.values()];
    arr.getNamedItem = (n) => this._attributes.get(String(n).toLowerCase()) || null;
    arr.getNamedItemNS = arr.getNamedItem;
    arr.setNamedItem = (a) => { this._attributes.set(a.name.toLowerCase(), a); a.ownerElement = this; return a; };
    arr.removeNamedItem = (n) => this._attributes.delete(String(n).toLowerCase()) || null;
    arr.item = (i) => arr[i] || null;
    arr.getNamedItemNS = arr.getNamedItem;
    return arr;
  }
  hasAttribute(name) { return this._attributes.has(String(name).toLowerCase()); }
  hasAttributeNS(_ns, name) { return this.hasAttribute(name); }
  getAttribute(name) {
    const a = this._attributes.get(String(name).toLowerCase());
    return a ? a.value : null;
  }
  getAttributeNS(_ns, name) { return this.getAttribute(name); }
  setAttribute(name, value) {
    const lower = String(name).toLowerCase();
    const v = String(value);
    let a = this._attributes.get(lower);
    if (a) { a.value = v; }
    else { a = new Attr(lower, v); a.ownerElement = this; this._attributes.set(lower, a); }
    this._attrChanged(lower, v);
  }
  setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }
  removeAttribute(name) {
    const lower = String(name).toLowerCase();
    if (this._attributes.delete(lower)) this._attrChanged(lower, null);
  }
  removeAttributeNS(_ns, name) { this.removeAttribute(name); }
  toggleAttribute(name, force) {
    const has = this.hasAttribute(name);
    const want = force === undefined ? !has : !!force;
    if (want) this.setAttribute(name, ''); else this.removeAttribute(name);
    return want;
  }
  _attrChanged(name, value) {
    if (name === 'style') this._parseStyle(value);
    if (name === 'class') { /* classList reads lazily */ }
    this._notifyMutation('attributes', { addedNodes: [], removedNodes: [], attributeName: name, target: this });
  }
  _parseStyle(cssText) {
    if (!this._style) this._style = new CSSStyle();
    this._style._props.clear();
    String(cssText || '').split(';').forEach((decl) => {
      const i = decl.indexOf(':');
      if (i > 0) this._style._props.set(kebab(decl.slice(0, i).trim()), decl.slice(i + 1).trim());
    });
  }
  get style() {
    if (!this._style) {
      this._style = new CSSStyle();
      const initial = this.getAttribute('style');
      if (initial) this._parseStyle(initial);
    }
    // _parseStyle (from an inline style attr during parsing) can create _style
    // before this getter runs, so always ensure the sync callback is attached.
    if (typeof this._style._onChange !== 'function') {
      this._style._onChange = () => this.setAttribute('style', this._style.cssText);
    }
    return this._style;
  }
  get classList() {
    if (!this._classList) this._classList = new DOMTokenList(this, 'class');
    return this._classList;
  }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get dataset() {
    if (!this._dataset) this._dataset = new DOMStringMap(this);
    return this._dataset;
  }
  get innerHTML() { return this.childNodes.map(serializeNode).join(''); }
  set innerHTML(html) {
    for (const c of this.childNodes.slice()) this.removeChild(c);
    const frag = parseFragment(String(html), this.ownerDocument);
    for (const c of frag.childNodes.slice()) this.appendChild(c);
  }
  get outerHTML() { return serializeNode(this); }
  set outerHTML(_) { throw new Error('outerHTML setter not supported'); }
  get innerText() { return this.textContent; }
  // ---- layout stubs (no rendering; "visible" ≈ connected & not display:none)
  getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON() { return this; } }; }
  getClientRects() { return [this.getBoundingClientRect()]; }
  get offsetWidth() { return 0; }
  get offsetHeight() { return 0; }
  get offsetTop() { return 0; }
  get offsetLeft() { return 0; }
  get offsetParent() { return this.connected ? (this.ownerDocument ? this.ownerDocument.body : null) : null; }
  get clientWidth() { return 0; }
  get clientHeight() { return 0; }
  scrollIntoView() {}
  scrollTo() {}
  scrollBy() {}
  // ---- traversal helpers used by selectors
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (matchesSelector(n, selector)) return n;
      n = n.parentNode;
    }
    return null;
  }
  // ---- interaction
  click() {
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: null });
    this.dispatchEvent(ev);
    return ev;
  }
  focus() {
    const doc = this.ownerDocument;
    if (doc) {
      const prev = doc.activeElement;
      if (prev && prev !== this) prev.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
      doc.activeElement = this;
      this.dispatchEvent(new FocusEvent('focus', { bubbles: false }));
      this.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    }
  }
  blur() {
    const doc = this.ownerDocument;
    if (doc && doc.activeElement === this) {
      doc.activeElement = doc.body;
      this.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
      this.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    }
  }
  setSelectionRange() {}
  select() {}
  checkVisibility() {
    if (!this.connected) return false;
    const d = this.style.getPropertyValue('display');
    const v = this.style.getPropertyValue('visibility');
    return d !== 'none' && v !== 'hidden';
  }
  animate() { return { cancel() {}, finish() {}, onfinish: null, play() {}, pause() {} }; }
  getAttributeNames() { return [...this._attributes.keys()]; }
}

// form controls
class HTMLInputElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'INPUT');
    this._value = null;
    this.checked = false;
    this.disabled = false;
    this.readOnly = false;
    this.required = false;
    this.type = 'text';
    this.name = '';
    this.placeholder = '';
    this.files = null;
    this.selectionStart = 0; this.selectionEnd = 0;
    this.min = ''; this.max = ''; this.step = ''; this.pattern = '';
    this.multiple = false;
    this.accept = '';
    this.autocomplete = '';
    this.size = 20; this.maxLength = -1;
    this.validationMessage = '';
    this.willValidate = false;
  }
  get value() { return this._value != null ? this._value : (this.getAttribute('value') || ''); }
  set value(v) { this._value = String(v); }
  get defaultValue() { return this.getAttribute('value') || ''; }
  set defaultValue(v) { this.setAttribute('value', v); }
  checkValidity() { return true; }
  reportValidity() { return true; }
  setCustomValidity() {}
  stepUp() {} stepDown() {}
}

class HTMLTextAreaElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'TEXTAREA');
    this._value = null;
    this.disabled = false; this.readOnly = false; this.required = false;
    this.name = ''; this.placeholder = ''; this.rows = 2; this.cols = 20;
    this.maxLength = -1; this.minLength = -1;
    this.wrap = 'soft';
    this.selectionStart = 0; this.selectionEnd = 0;
    this.validationMessage = '';
  }
  get value() { return this._value != null ? this._value : this.textContent; }
  set value(v) { this._value = String(v); }
  get defaultValue() { return this.value; }
  checkValidity() { return true; }
  reportValidity() { return true; }
  select() {}
  setSelectionRange() {}
}

class HTMLButtonElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'BUTTON');
    this.disabled = false; this.type = 'submit'; this.name = ''; this.value = '';
  }
}

class HTMLSelectElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'SELECT');
    this._value = null;
    this.disabled = false; this.name = ''; this.multiple = false; this.required = false;
    this.size = 0; this.selectedIndex = -1;
    this.options = new HTMLCollection();
    this.validationMessage = '';
  }
  get value() {
    if (this._value != null) return this._value;
    const opts = this.querySelectorAll('option');
    const sel = opts.find((o) => o.selected || o.hasAttribute('selected'));
    return sel ? (sel.getAttribute('value') != null ? sel.getAttribute('value') : sel.textContent) : '';
  }
  set value(v) {
    this._value = String(v);
    for (const o of this.querySelectorAll('option')) {
      const ov = o.getAttribute('value') != null ? o.getAttribute('value') : o.textContent;
      o.selected = ov === this._value;
      if (o.selected) this.selectedIndex = [...this.options].indexOf(o);
    }
  }
  add(opt, before) { this.appendChild(opt); this._syncOptions(); }
  remove(optOrIndex) {
    if (typeof optOrIndex === 'number') { const o = this.options[optOrIndex]; if (o) this.removeChild(o); }
    else this.removeChild(optOrIndex);
    this._syncOptions();
  }
  _syncOptions() {
    this.options = new HTMLCollection();
    for (const o of this.querySelectorAll('option')) this.options.push(o);
  }
  checkValidity() { return true; }
  item(i) { return this.options[i] || null; }
  namedItem(n) { for (const o of this.options) if (o.getAttribute('name') === n || o.id === n) return o; return null; }
}

class HTMLOptionElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'OPTION');
    this.selected = false; this.disabled = false; this.index = -1;
    this.value = '';
    this.label = '';
    this.defaultSelected = false;
  }
}

class HTMLFormElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'FORM');
    this.elements = new HTMLCollection();
    this.name = ''; this.method = 'get'; this.action = ''; this.encoding = '';
    this.acceptCharset = ''; this.enctype = ''; this.target = '';
    this.length = 0;
  }
  submit() {
    const ev = new Event('submit', { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
    if (!ev.defaultPrevented && this._onSubmitNavigate) this._onSubmitNavigate(this);
  }
  reset() { this.dispatchEvent(new Event('reset', { bubbles: true })); }
  checkValidity() { return true; }
  reportValidity() { return true; }
  item(i) { return this.elements[i] || null; }
  namedItem(n) { for (const e of this.elements) if (e.name === n) return e; return null; }
}

class HTMLImageElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'IMG');
    this._src = '';
    this.complete = false;
    this.width = 0; this.height = 0;
    this.naturalWidth = 0; this.naturalHeight = 0;
    this.crossOrigin = null; this.loading = 'eager'; this.decoding = 'auto';
    this.alt = ''; this.sizes = '';
    this.currentSrc = '';
    this.referrerPolicy = '';
    this.useMap = ''; this.isMap = false;
    this.x = 0; this.y = 0;
    this._onload = null; this._onerror = null;
  }
  get src() { return this._src; }
  set src(v) {
    this._src = String(v);
    this.currentSrc = this._src;
    if (this._onSrcChange) this._onSrcChange(this._src);
  }
  get srcset() { return this.getAttribute('srcset') || ''; }
  decode() { return Promise.resolve(); }
}

class HTMLCanvasElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'CANVAS');
    this.width = 300; this.height = 150;
  }
  getContext(kind) {
    if (kind === '2d') return make2DStub(this);
    // webgl/webgl2 → null: libs fall back gracefully (no GPU in a VM browser)
    return null;
  }
  toDataURL() { return 'data:,'; }
  toBlob(cb) { if (cb) cb(null); }
  transferControlToOffscreen() { throw new Error('not supported'); }
  captureStream() { throw new Error('not supported'); }
}

function make2DStub(canvas) {
  const noop = () => {};
  const stub = {
    canvas,
    measureText: (t) => ({ width: String(t || '').length * 7, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)), width: w, height: h }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)), width: w, height: h }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createPattern: () => ({}),
    isPointInPath: () => false,
    getLineDash: () => [],
  };
  // every other 2d method is a no-op; every property settable
  return new Proxy(stub, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === 'symbol') return undefined;
      t[prop] = noop;
      return t[prop];
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
}

class HTMLAnchorElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'A');
    this.target = ''; this.download = ''; this.rel = ''; this.ping = ''; this.type = '';
    this._href = '';
  }
  get href() { return this._href || this.getAttribute('href') || ''; }
  set href(v) { this._href = String(v); this.setAttribute('href', v); }
  get origin() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).origin; } catch { return ''; } }
  get protocol() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).protocol; } catch { return ''; } }
  get hostname() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).hostname; } catch { return ''; } }
  get port() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).port; } catch { return ''; } }
  get pathname() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).pathname; } catch { return ''; } }
  get search() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).search; } catch { return ''; } }
  get hash() { try { return new URL(this.href, this.ownerDocument ? this.ownerDocument.URL : undefined).hash; } catch { return ''; } }
}

class HTMLScriptElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'SCRIPT');
    this.src = '';
    this.type = '';
    this.async = false; this.defer = false; this.crossOrigin = null;
    this.noModule = false; this.referrerPolicy = '';
    this.integrity = '';
    this._text = null;
  }
  get text() { return this._text != null ? this._text : this.textContent; }
  set text(v) { this._text = String(v); }
  get htmlFor() { return this.getAttribute('for') || ''; }
}

class HTMLStyleElement extends Element {
  constructor() { super('http://www.w3.org/1999/xhtml', 'STYLE'); }
  get sheet() { return { cssRules: [], insertRule() { return 0; }, deleteRule() {} }; }
  set sheet(_) {}
  set media(v) { this.setAttribute('media', v); }
  get media() { return this.getAttribute('media') || ''; }
  get rel() { return this.getAttribute('rel') || ''; }
  set rel(v) { this.setAttribute('rel', v); }
  disabled = false;
}

class HTMLLinkElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'LINK');
    this.href = ''; this.rel = ''; this.as = ''; this.crossOrigin = null;
    this.disabled = false; this.media = 'all'; this.sizes = ''; this.type = '';
  }
  get sheet() { return null; }
  set sheet(_) {}
}

class HTMLMetaElement extends Element {
  constructor() { super('http://www.w3.org/1999/xhtml', 'META'); }
  get httpEquiv() { return this.getAttribute('http-equiv') || ''; }
  get name() { return this.getAttribute('name') || ''; }
  get content() { return this.getAttribute('content') || ''; }
  set content(v) { this.setAttribute('content', v); }
  get charset() { return this.getAttribute('charset') || ''; }
}

class HTMLIFrameElement extends Element {
  constructor() {
    super('http://www.w3.org/1999/xhtml', 'IFRAME');
    this._src = '';
    this.name = ''; this.sandbox = new DOMTokenList(this, 'sandbox');
    this.allow = ''; this.allowfullscreen = false;
    this.width = ''; this.height = '';
    this.contentWindow = null;
    this.contentDocument = null;
    this.frameBorder = '';
    this.loading = 'eager';
    this.referrerPolicy = '';
  }
  get src() { return this._src; }
  set src(v) { this._src = String(v); this.setAttribute('src', v); if (this._onSrcChange) this._onSrcChange(this._src); }
  get contentWindow() { return this._cw; }
  set contentWindow(v) { this._cw = v; }
  get contentDocument() { return this._cd; }
  set contentDocument(v) { this._cd = v; }
}

function mkTimeRanges() {
  const ranges = [];
  return {
    get length() { return ranges.length; },
    start: (i) => (ranges[i] ? ranges[i][0] : NaN),
    end: (i) => (ranges[i] ? ranges[i][1] : NaN),
    add(start, end) { ranges.push([start, end]); },
  };
}

class TextTrackList extends EventTarget {
  constructor() {
    super();
    this._tracks = [];
    this.length = 0;
    this.onaddtrack = null; this.onremovetrack = null; this.onchange = null;
    this.oncuechange = null;
  }
  item(i) { return this._tracks[i] || null; }
  getTracks() { return this._tracks.slice(); }
  addTrack(t) {
    this._tracks.push(t); this.length = this._tracks.length;
    const ev = new Event('addtrack', {}); ev.track = t;
    this.dispatchEvent(ev);
    if (typeof this.onaddtrack === 'function') this.onaddtrack.call(this, ev);
  }
}

class HTMLMediaElement extends Element {
  constructor(tag) {
    super('http://www.w3.org/1999/xhtml', tag);
    this.textTracks = new TextTrackList();
    this.audioTracks = new TextTrackList();
    this.videoTracks = new TextTrackList();
    this.volume = 1; this.muted = false; this.defaultMuted = false;
    this.paused = true; this.ended = false;
    this.currentTime = 0; this.duration = NaN;
    this.seekable = mkTimeRanges(); this.buffered = mkTimeRanges();
    this.playbackRate = 1; this.defaultPlaybackRate = 1;
    this.readyState = 0; this.networkState = 0;
    this.videoWidth = 0; this.videoHeight = 0;
    this.currentSrc = ''; this._src = '';
    this.crossOrigin = null; this.loop = false; this.autoplay = false;
    this.playsInline = false; this.controls = false; this.preload = 'metadata';
    this.mediaKeys = null; this.sinkId = '';
    this.audioDecodedFrames = 0; this.videoDecodedFrames = 0;
    this.playbackQuality = null;
    this.onplay = null; this.onpause = null; this.onended = null; this.onerror = null;
    this.onloadedmetadata = null; this.oncanplay = null; this.ontimeupdate = null;
    this.onprogress = null; this.onwaiting = null; this.onplaying = null;
    this.onloadeddata = null; this.onseeked = null; this.onseeking = null;
    this.onratechange = null; this.onvolumechange = null; this.onstalled = null;
    this.onemptied = null; this.ondurationchange = null; this.oncanplaythrough = null;
    this.onresize = null;
  }
  get src() { return this._src; }
  set src(v) { this._src = String(v == null ? '' : v); this.currentSrc = this._src; }
  play() { this.paused = false; this._fireMedia('play'); return Promise.resolve(); }
  pause() { this.paused = true; this._fireMedia('pause'); }
  load() { this._fireMedia('loadstart'); }
  canPlayType(type) { return /mpegurl|mp4|webm|quicktime/.test(String(type)) ? 'probably' : ''; }
  addTextTrack() { return null; }
  fastSeek() {}
  requestPictureInPicture() { return Promise.reject(new Error('unsupported')); }
  getVideoEdgeBoundingRect() { return Promise.resolve({ left: 0, top: 0, right: 0, bottom: 0 }); }
  setMediaKeys() { return Promise.resolve(this.mediaKeys); }
  _fireMedia(type) {
    const ev = new Event(type, {});
    try { this.dispatchEvent(ev); } catch { /* ignore */ }
    const h = this['on' + type];
    if (typeof h === 'function') { try { h.call(this, ev); } catch { /* ignore */ } }
  }
}
class HTMLVideoElement extends HTMLMediaElement {
  constructor() { super('VIDEO'); this.playsInline = true; }
}
class HTMLAudioElement extends HTMLMediaElement {
  constructor() { super('AUDIO'); }
}

const TAG_CLASSES = {
  INPUT: HTMLInputElement, TEXTAREA: HTMLTextAreaElement, BUTTON: HTMLButtonElement,
  SELECT: HTMLSelectElement, OPTION: HTMLOptionElement, FORM: HTMLFormElement,
  IMG: HTMLImageElement, CANVAS: HTMLCanvasElement, A: HTMLAnchorElement,
  SCRIPT: HTMLScriptElement, STYLE: HTMLStyleElement, LINK: HTMLLinkElement,
  META: HTMLMetaElement, IFRAME: HTMLIFrameElement,
  VIDEO: HTMLVideoElement, AUDIO: HTMLAudioElement,
};

function createElementFor(tagName, doc) {
  const upper = String(tagName).toUpperCase();
  if (upper === 'SVG') {
    return new Element('http://www.w3.org/2000/svg', 'svg');
  }
  const Klass = TAG_CLASSES[upper] || Element;
  const el = new Klass();
  el.nodeName = upper; // own property; tagName getter reads it
  if (el.ownerDocument === undefined || el.ownerDocument === null) el.ownerDocument = doc || null;
  return el;
}

// ------------------------------------------------------------------ serialize
function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function serializeNode(node) {
  if (!node) return '';
  switch (node.nodeType) {
    case 1: {
      const tag = node.nodeName.toLowerCase();
      let s = '<' + tag;
      for (const [name, attr] of node._attributes) {
        s += ' ' + name + '="' + escapeAttr(attr.value) + '"';
      }
      if (VOID_TAGS.has(tag)) return s + '>';
      s += '>';
      if (tag === 'script' || tag === 'style') s += node.textContent;
      else s += node.childNodes.map(serializeNode).join('');
      return s + '</' + tag + '>';
    }
    case 3: return escapeText(node.data);
    case 8: return '<!--' + node.data + '-->';
    case 11: return node.childNodes.map(serializeNode).join('');
    case 9: return node.childNodes.map(serializeNode).join('');
    default: return '';
  }
}

// ------------------------------------------------------------------ parser
function makeDocument() {
  // lightweight standalone document for fragment parsing / cloneNode support
  const doc = new Document();
  return doc;
}

class Document extends Node {
  constructor() {
    super(9, '#document');
    this._mutationObservers = [];
    this.cookie = '';
    this.referrer = '';
    this.characterSet = 'UTF-8';
    this.contentType = 'text/html';
    this.readyState = 'loading';
    this.hidden = false;
    this.visibilityState = 'visible';
    this.wasDiscarded = false;
    this.timeline = null;
    this._title = '';
    this.location = null; // set by window
    this.defaultView = null;
    this.activeElement = null;
    this._baseUrl = '';
  }
  get documentElement() { return this.childNodes.find((c) => c.nodeType === 1 && c.nodeName === 'HTML') || null; }
  get head() {
    const html = this.documentElement;
    return html ? html.childNodes.find((c) => c.nodeType === 1 && c.nodeName === 'HEAD') || null : null;
  }
  get body() {
    const html = this.documentElement;
    if (!html) return null;
    return html.childNodes.find((c) => c.nodeType === 1 && c.nodeName === 'BODY') || null;
  }
  get title() { return this._title; }
  set title(v) {
    this._title = String(v);
    const head = this.head;
    if (head) {
      let t = head.childNodes.find((c) => c.nodeType === 1 && c.nodeName === 'TITLE');
      if (!t) { t = createElementFor('title', this); head.appendChild(t); }
      t.textContent = this._title;
    }
  }
  get URL() { return (this.location && this.location.href) || this._baseUrl || ''; }
  get documentURI() { return this.URL; }
  get baseURI() {
    const base = this.querySelector && this.querySelector('base[href]');
    if (base) {
      try { return new URL(base.getAttribute('href'), this.URL).href; } catch { /* fall through */ }
    }
    return this.URL;
  }
  get domain() { try { return new URL(this.URL).hostname; } catch { return ''; } }
  createTextNode(text) { const t = new Text(text); t.ownerDocument = this; return t; }
  createComment(text) { const c = new Comment(text); c.ownerDocument = this; return c; }
  createDocumentFragment() { const f = new DocumentFragment(); f.ownerDocument = this; return f; }
  createElement(tagName) {
    const el = createElementFor(tagName, this);
    el.ownerDocument = this;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el instanceof HTMLButtonElement) {
      el._syncFormState && el._syncFormState();
    }
    return el;
  }
  createElementNS(ns, tagName) {
    const local = String(tagName).includes(':') ? tagName.split(':')[1] : tagName;
    const el = ns === 'http://www.w3.org/2000/svg'
      ? Object.assign(new Element(ns, local), { nodeName: local })
      : this.createElement(local);
    el.ownerDocument = this;
    return el;
  }
  createAttribute(name) {
    const a = new Attr(String(name).toLowerCase(), '');
    return a;
  }
  createEvent(type) { return new Event(type); }
  hasFocus() { return true; }
  getElementById(id) {
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (c.getAttribute('id') === id) return c;
          const found = walk(c);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this);
  }
  getElementsByName(name) {
    return elementQuery(this, (el) => el.getAttribute('name') === name);
  }
  getElementsByTagName(name) { return tagQuery(this, name); }
  getElementsByTagNameNS(_ns, name) { return tagQuery(this, name); }
  getElementsByClassName(name) {
    const names = String(name).split(/\s+/).filter(Boolean);
    return elementQuery(this, (el) => names.every((n) => el.classList.contains(n)));
  }
  querySelector(sel) { return querySelectorImpl(this, sel, false)[0] || null; }
  querySelectorAll(sel) { return querySelectorImpl(this, sel, true); }
  write(...chunks) {
    const html = chunks.map((c) => (c && c.nodeType ? serializeNode(c) : String(c))).join('');
    if (!html) return;
    const body = this.body;
    if (body) {
      const frag = parseFragment(html, this);
      for (const c of frag.childNodes.slice()) body.appendChild(c);
    }
  }
  writeln(...chunks) { this.write(...chunks, '\n'); }
  open() { this.childNodes.length = 0; }
  close() { this.readyState = 'interactive'; }
  _cloneNode(node, deep) {
    let clone;
    switch (node.nodeType) {
      case 1: {
        clone = this.createElement(node.nodeName.toLowerCase());
        for (const [name, attr] of node._attributes) clone.setAttribute(name, attr.value);
        if (node instanceof HTMLInputElement) { clone.type = node.type; clone.name = node.name; clone.checked = node.checked; }
        break;
      }
      case 3: clone = this.createTextNode(node.data); break;
      case 8: clone = this.createComment(node.data); break;
      case 11: clone = this.createDocumentFragment(); break;
      default: clone = this.createComment('clone-' + node.nodeType);
    }
    clone.ownerDocument = this;
    return clone;
  }
  // live-ish collections
  get forms() { return tagQuery(this, 'form'); }
  get images() { return tagQuery(this, 'img'); }
  get links() { return elementQuery(this, (el) => el.nodeName === 'A' && el.hasAttribute('href')); }
  get anchors() { return elementQuery(this, (el) => el.nodeName === 'A' && el.hasAttribute('name')); }
  get scripts() { return tagQuery(this, 'script'); }
  get embeds() { return tagQuery(this, 'embed'); }
  get plugins() { return []; }
}

// ------------------------------------------------------------------ parse
function parseHTML(html, doc) {
  html = String(html == null ? '' : html);
  // strip BOM
  if (html.charCodeAt(0) === 0xfeff) html = html.slice(1);
  const document = doc || new Document();
  document._baseUrl = '';
  const htmlEl = createElementFor('html', document);
  htmlEl.ownerDocument = document;
  document.appendChild(htmlEl);

  // head/body are created lazily (like real parsers do implicitly)
  const HEAD_TAGS = new Set(['meta', 'link', 'title', 'style', 'script', 'base', 'noscript']);
  let head = null, body = null;
  const stack = [htmlEl];

  const insertTarget = () => {
    let top = stack[stack.length - 1];
    if (!top) { stack.length = 0; stack.push(htmlEl); top = htmlEl; }
    if (top === htmlEl) {
      if (!body) {
        body = createElementFor('body', document);
        body.ownerDocument = document;
        htmlEl.appendChild(body);
      }
      stack.push(body);
      top = body;
    }
    return top;
  };

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      appendText(insertTarget(), html.slice(i));
      break;
    }
    if (lt > i) appendText(insertTarget(), html.slice(i, lt));
    // comment?
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const data = end < 0 ? html.slice(lt + 4) : html.slice(lt + 4, end);
      const c = document.createComment(data);
      insertTarget().appendChild(c);
      i = end < 0 ? n : end + 3;
      continue;
    }
    // doctype / bogus?
    if (html.startsWith('<!', lt)) {
      const end = html.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // end tag?
    if (html.startsWith('</', lt)) {
      const m = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)\s*>?/.exec(html.slice(lt));
      if (!m) { i = lt + 2; continue; }
      const name = m[1].toLowerCase();
      i = lt + m[0].length;
      // pop until match (implicit closes)
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].nodeName.toLowerCase() === name) {
          stack.length = s;
          break;
        }
      }
      continue;
    }
    // start tag
    const tm = /^<\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt));
    if (!tm) {
      appendText(insertTarget(), '<');
      i = lt + 1;
      continue;
    }
    const tagName = tm[1].toLowerCase();
    // parse attributes
    let j = lt + tm[0].length;
    const attrs = [];
    let selfClose = false;
    while (j < n) {
      // skip whitespace
      while (j < n && /\s/.test(html[j])) j++;
      if (html[j] === '>' ) { j++; break; }
      if (html[j] === '/' && html[j + 1] === '>') { selfClose = true; j += 2; break; }
      // attribute name
      const am = /^[^\s"'>/=]+/.exec(html.slice(j));
      if (!am) { j++; continue; }
      const attrName = am[0].toLowerCase();
      j += am[0].length;
      // optional = value
      let attrValue = '';
      while (j < n && /\s/.test(html[j])) j++;
      if (html[j] === '=') {
        j++;
        while (j < n && /\s/.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          j++;
          const end = html.indexOf(quote, j);
          attrValue = end < 0 ? html.slice(j) : html.slice(j, end);
          j = end < 0 ? n : end + 1;
        } else {
          const vm2 = /^[^\s"'>`]+/.exec(html.slice(j));
          attrValue = vm2 ? vm2[0] : '';
          j += attrValue.length;
        }
      } else {
        attrValue = attrName; // boolean attribute (e.g. disabled, crossorigin)
      }
      attrs.push([attrName, decodeEntities(attrValue)]);
    }
    i = j;

    let el;
    if (tagName === 'html') {
      el = htmlEl; // merge attributes onto the root element
    } else if (tagName === 'head') {
      if (!head) {
        head = createElementFor('head', document);
        head.ownerDocument = document;
        htmlEl.appendChild(head);
      }
      el = head;
      if (stack[stack.length - 1] !== head) stack.push(head);
    } else if (tagName === 'body') {
      if (!body) {
        body = createElementFor('body', document);
        body.ownerDocument = document;
        htmlEl.appendChild(body);
      }
      el = body;
      if (stack[stack.length - 1] !== body) stack.push(body);
    } else {
      let parent = stack[stack.length - 1] || htmlEl;
      if (parent === htmlEl && !body && HEAD_TAGS.has(tagName)) {
        // head-ish content before any <body> → implicit <head>
        if (!head) {
          head = createElementFor('head', document);
          head.ownerDocument = document;
          htmlEl.appendChild(head);
        }
        parent = head;
        if (stack[stack.length - 1] !== head) stack.push(head);
      }
      el = createElementFor(tagName, document);
      el.ownerDocument = document;
      parent.appendChild(el);
      if (el !== head && el !== body) stack.push(el);
    }
    for (const [k, v] of attrs) el.setAttribute(k, v);

    if (RAWTEXT_TAGS.has(tagName) && !selfClose) {
      // consume until closing tag
      const closeRe = new RegExp('</\\s*' + tagName + '\\s*', 'i');
      const rest = html.slice(i);
      const cm = closeRe.exec(rest);
      const text = cm ? rest.slice(0, cm.index) : rest;
      if (tagName === 'script') { el._text = decodeEntitiesRaw(text); el.textContent = text; }
      else el.textContent = decodeEntitiesRaw(text);
      i += cm ? cm.index + cm[0].length : rest.length;
      // closing tag was consumed inline — make sure the stack stays balanced
      if (stack[stack.length - 1] === el) stack.pop();
      continue;
    }
    if (PLAINTEXT_TAGS.has(tagName) && !selfClose) {
      const closeRe = new RegExp('</\\s*' + tagName + '\\s*>', 'i');
      const rest = html.slice(i);
      const cm = closeRe.exec(rest);
      const text = cm ? rest.slice(0, cm.index) : rest;
      el.textContent = decodeEntitiesRaw(text);
      i += cm ? cm.index + cm[0].length : rest.length;
      if (stack[stack.length - 1] === el) stack.pop();
      continue;
    }
    if (VOID_TAGS.has(tagName) || selfClose) {
      // void: already appended; do not push
      if (stack[stack.length - 1] === el) stack.pop();
      continue;
    }
  }

  document.readyState = 'complete';
  return document;
}

function decodeEntitiesRaw(s) { return decodeEntities(s); }

function appendText(parent, text) {
  if (!text) return;
  text = decodeEntities(text);
  const t = parent.ownerDocument ? parent.ownerDocument.createTextNode(text) : new Text(text);
  if (parent.ownerDocument) t.ownerDocument = parent.ownerDocument;
  parent.appendChild(t);
}

function parseFragment(html, doc) {
  const frag = (doc && doc.createDocumentFragment) ? doc.createDocumentFragment() : new DocumentFragment();
  if (doc) frag.ownerDocument = doc;
  // Parse into a FRESH temp document (never the live one — that would mutate
  // the real tree), then move children over; insertBefore/_adopt re-homes them.
  const tmp = parseHTML('<body>' + String(html) + '</body>');
  const body = tmp.body;
  if (body) {
    for (const c of body.childNodes.slice()) {
      frag.appendChild(c); // _adopt() reassigns ownerDocument to frag's doc
    }
  }
  return frag;
}

// ------------------------------------------------------------------ selectors
function elementQuery(root, pred) {
  const out = new NodeList();
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 1) {
        if (pred(c)) out.push(c);
        walk(c);
      }
    }
  };
  walk(root);
  return out;
}

function tagQuery(root, name) {
  const lower = String(name).toLowerCase();
  if (lower === '*') return elementQuery(root, () => true);
  return elementQuery(root, (el) => el.nodeName.toLowerCase() === lower);
}

// --- selector compiler: supports tag #id .class [attr] [attr=val] [attr~=val]
// [attr^=val] [attr$=val] [attr*=val] :not(...) :first-child :last-child :nth-child(an+b)
// combinators: descendant, >, +, ~  |  comma groups
function compileSelectorGroup(group) {
  // group: string like "div > .item:not(.x), #root span"
  const compounds = [];
  let i = 0;
  const s = group;
  const n = s.length;
  let combinator = 'descendant'; // for the *next* compound relative to previous
  let first = true;
  let buf = '';
  const flush = () => {
    if (buf.trim()) { compounds.push({ sel: buf.trim(), combinator: first ? null : combinator }); first = false; }
    buf = '';
  };
  while (i < n) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      if (buf.trim()) {
        // look ahead for explicit combinator
        let j = i;
        while (j < n && /\s/.test(s[j])) j++;
        if (s[j] === '>' || s[j] === '+' || s[j] === '~') {
          flush();
          combinator = s[j];
          i = j + 1;
          continue;
        }
        flush();
        combinator = 'descendant';
        i = j;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '>') { flush(); combinator = 'direct'; i++; continue; }
    if (ch === '+') { flush(); combinator = 'adjacent'; i++; continue; }
    if (ch === '~') { flush(); combinator = 'sibling'; i++; continue; }
    buf += ch;
    i++;
  }
  flush();
  return compounds;
}

function matchSimple(el, sel) {
  // sel: one compound without combinators, e.g. "div.foo#bar[data-x=\"y\"]:not(.z):first-child"
  let i = 0;
  const s = sel;
  const n = s.length;
  let tag = null, id = null;
  const classes = [];
  const attrs = [];
  const pseudos = [];
  while (i < n) {
    const ch = s[i];
    if (ch === '#') {
      const m = /^#([A-Za-z0-9_-]+|\\\S)/.exec(s.slice(i));
      id = m[1]; i += m[0].length;
    } else if (ch === '.') {
      const m = /^\.([A-Za-z0-9_-]+|\\\S)/.exec(s.slice(i));
      classes.push(m[1]); i += m[0].length;
    } else if (ch === '[') {
      let depth = 1;
      let j = i + 1;
      let q = null;
      while (j < n && (depth > 0 || q)) {
        if (q) { if (s[j] === q) q = null; }
        else if (s[j] === '"' || s[j] === "'") q = s[j];
        else if (s[j] === '[') depth++;
        else if (s[j] === ']') depth--;
        if (depth === 0 && !q) break;
        j++;
      }
      attrs.push(s.slice(i + 1, j));
      i = j + 1;
    } else if (ch === ':') {
      if (s.startsWith('::', i)) { i += 2; while (i < n && /[A-Za-z0-9-]/.test(s[i])) i++; continue; }
      let j = i + 1;
      let paren = 0;
      while (j < n) {
        if (s[j] === '(') paren++;
        else if (s[j] === ')') { if (paren === 0) break; paren--; }
        else if (paren === 0 && /[\s>+~]/.test(s[j])) break;
        j++;
      }
      pseudos.push(s.slice(i + 1, j));
      i = j;
    } else if (/[A-Za-z0-9_-]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_-]/.test(s[j])) j++;
      tag = s.slice(i, j);
      i = j;
    } else if (ch === '*') {
      tag = '*'; i++;
    } else {
      i++; // unknown char, skip
    }
  }
  if (tag && tag !== '*' && el.nodeName.toLowerCase() !== tag.toLowerCase()) return false;
  if (id !== null && el.getAttribute('id') !== id) return false;
  for (const c of classes) if (!el.classList.contains(c)) return false;
  for (const a of attrs) if (!matchAttr(el, a)) return false;
  for (const p of pseudos) if (!matchPseudo(el, p)) return false;
  return true;
}

function matchAttr(el, a) {
  a = a.trim();
  // strip optional case-sensitivity flag: [attr="val" i] / [attr="val" s]
  let ignoreCase = false;
  const fm = /\s+([is])$/i.exec(a);
  if (fm) { ignoreCase = fm[1].toLowerCase() === 'i'; a = a.slice(0, fm.index); }
  const m = /^([A-Za-z0-9_\-:]+)(?:([~^$*|]?=)(.*))?$/.exec(a);
  if (!m) return false;
  let [, name, op, rawVal] = m;
  if (ignoreCase) name = name.toLowerCase();
  const has = el.hasAttribute(name);
  if (!op) return has;
  let val = (rawVal || '').trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  }
  let av = el.getAttribute(name) || '';
  if (ignoreCase) { av = av.toLowerCase(); val = val.toLowerCase(); }
  switch (op) {
    case '=': return av === val;
    case '~=': return av.split(/\s+/).includes(val);
    case '^=': return val !== '' && av.startsWith(val);
    case '$=': return val !== '' && av.endsWith(val);
    case '*=': return val !== '' && av.includes(val);
    case '|=': return av === val || av.startsWith(val + '-');
    default: return has;
  }
}

function matchPseudo(el, p) {
  const m = /^([a-zA-Z-]+)(?:\(([^)]*)\))?$/.exec(p);
  if (!m) return true;
  const [, name, arg] = m;
  switch (name.toLowerCase()) {
    case 'not': {
      if (!arg) return true;
      return !arg.split(',').some((part) => matchSimple(el, part.trim()));
    }
    case 'first-child': {
      const sibs = el.parentNode ? el.parentNode.children : [];
      return sibs[0] === el;
    }
    case 'last-child': {
      const sibs = el.parentNode ? el.parentNode.children : [];
      return sibs[sibs.length - 1] === el;
    }
    case 'only-child': {
      const sibs = el.parentNode ? el.parentNode.children : [];
      return sibs.length === 1 && sibs[0] === el;
    }
    case 'empty':
      return el.childNodes.every((c) => c.nodeType !== 1 && c.data === '');
    case 'root':
      return !el.parentNode || el.parentNode.nodeType === 9;
    case 'nth-child': {
      if (!arg) return true;
      const sibs = el.parentNode ? el.parentNode.children : [];
      const idx = sibs.indexOf(el) + 1;
      return matchNth(arg.trim(), idx);
    }
    case 'nth-last-child': {
      if (!arg) return true;
      const sibs = el.parentNode ? el.parentNode.children : [];
      const idx = sibs.length - sibs.indexOf(el);
      return matchNth(arg.trim(), idx);
    }
    case 'checked':
      return el.checked === true || el.hasAttribute('checked');
    case 'disabled':
      return el.disabled === true || el.hasAttribute('disabled');
    case 'required':
      return el.required === true || el.hasAttribute('required');
    case 'selected':
      return el.selected === true || el.hasAttribute('selected');
    case 'contains':
      return (el.textContent || '').includes((arg || '').trim().replace(/^["']|["']$/g, ''));
    case 'has': {
      if (!arg) return false;
      // :has(sel) — any descendant matches
      const sub = querySelectorImpl(el, arg.trim(), true);
      return sub.length > 0;
    }
    case 'scope':
      return false;
    default:
      return true; // unknown pseudo: don't filter
  }
}

function matchNth(arg, idx) {
  if (arg === 'odd') return idx % 2 === 1;
  if (arg === 'even') return idx % 2 === 0;
  const m = /^([+-]?\d*)n\s*([+-]\s*\d+)?$/.exec(arg.replace(/\s/g, ''));
  if (!m) {
    const k = parseInt(arg, 10);
    return idx === k;
  }
  let a = m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : parseInt(m[1], 10);
  let b = m[2] ? parseInt(m[2].replace(/\s/g, ''), 10) : 0;
  if (a === 0) return idx === b;
  if (a > 0) return idx >= b && (idx - b) % a === 0;
  // negative a: iterate downward from b
  return idx <= b && (b - idx) % -a === 0;
}

// True if `el` itself matches `selector` (groups + combinators relative to tree)
function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const groups = String(selector).split(',').map((g) => g.trim()).filter(Boolean);
  for (const g of groups) {
    try {
      if (matchCompounds(el, compileSelectorGroup(g))) return true;
    } catch { /* ignore bad selectors */ }
  }
  return false;
}

function querySelectorImpl(root, selector, all) {
  const groups = String(selector).split(',').map((g) => g.trim()).filter(Boolean);
  const compiled = groups.map(compileSelectorGroup);
  const out = new NodeList();
  const seen = new Set();
  const elements = elementQuery(root, (el) => el.nodeType === 1);
  for (const el of elements) {
    for (const compounds of compiled) {
      if (matchCompounds(el, compounds, root)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
        break;
      }
    }
    if (all === false && out.length) break;
  }
  return out;
}

function matchCompounds(el, compounds, root) {
  // match right-to-left
  let ci = compounds.length - 1;
  let node = el;
  if (!matchSimple(node, compounds[ci].sel)) return false;
  ci--;
  while (ci >= 0) {
    const { sel, combinator } = compounds[ci + 1] ? compounds[ci + 1] : compounds[ci];
    // compounds[ci+1] is the right side; its combinator field tells how to reach the left side
    const comb = compounds[ci + 1].combinator || 'descendant';
    if (comb === 'descendant') {
      let found = null;
      let p = node.parentNode;
      while (p && p.nodeType === 1) {
        if (matchSimple(p, compounds[ci].sel)) { found = p; break; }
        p = p.parentNode;
      }
      if (!found) return false;
      node = found; ci--;
    } else if (comb === 'direct') {
      const p = node.parentNode;
      if (!p || p.nodeType !== 1 || !matchSimple(p, compounds[ci].sel)) return false;
      node = p; ci--;
    } else if (comb === 'adjacent') {
      const prev = node.previousElementSibling;
      if (!prev || !matchSimple(prev, compounds[ci].sel)) return false;
      node = prev; ci--;
    } else if (comb === 'sibling') {
      let found = null;
      let p = node.previousElementSibling;
      while (p) {
        if (matchSimple(p, compounds[ci].sel)) { found = p; break; }
        p = p.previousElementSibling;
      }
      if (!found) return false;
      node = found; ci--;
    } else {
      return false;
    }
  }
  return true;
}

// ------------------------------------------------------------------ exports
module.exports = {
  Event, CustomEvent, MouseEvent, KeyboardEvent, InputEvent, FocusEvent, ErrorEvent,
  MessageEvent, PopStateEvent, HashChangeEvent, StorageEvent, ProgressEvent, EventTarget,
  Node, CharacterData, Text, Comment, DocumentFragment, Attr, Element,
  HTMLInputElement, HTMLTextAreaElement, HTMLButtonElement, HTMLSelectElement,
  HTMLOptionElement, HTMLFormElement, HTMLImageElement, HTMLCanvasElement,
  HTMLAnchorElement, HTMLScriptElement, HTMLStyleElement, HTMLLinkElement,
  HTMLMetaElement, HTMLIFrameElement,
  HTMLMediaElement, HTMLVideoElement, HTMLAudioElement, TextTrackList,
  Document, Document: Document, NodeList, HTMLCollection, DOMTokenList, DOMStringMap, CSSStyle,
  parseHTML, parseFragment, serializeNode, createElementFor, querySelectorImpl, matchesSelector,
  decodeEntities, VOID_TAGS,
};