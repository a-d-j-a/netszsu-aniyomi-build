'use strict';
/*
 * vmbrowser.js — the API Catcher virtual browser.
 * Runs real page JavaScript inside Node's vm against a compact DOM
 * (vmdom.js), with every network call routed through the capture proxy
 * (vmnet.js). Exposes a Playwright-compatible Page API:
 *
 *   const { VMBrowser } = require('./vmbrowser');
 *   const browser = new VMBrowser({ proxyPort: 8888 });
 *   const page = await browser.newPage();
 *   await page.goto('https://example.com', { waitUntil: 'network-idle' });
 *   await page.click('a'); await page.fill('#q', 'x');
 *   console.log(await page.title());
 *
 * No layout/paint: "visible" ≈ connected. No canvas/WebGL. Purpose:
 * execute site logic + capture its APIs — milliseconds to boot, ~tens of MB.
 */

const vm = require('vm');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const DOM = require('./vmdom.js');
const NET = require('./vmnet.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ helpers
function safeStringify(v, depth) {
  depth = depth || 0;
  const seen = new Set();
  const ser = (x) => {
    if (x === null) return 'null';
    if (x === undefined) return 'undefined';
    const t = typeof x;
    if (t === 'string') return x.length > 400 ? x.slice(0, 400) + '…' : x;
    if (t === 'number' || t === 'boolean') return String(x);
    if (t === 'function') return '[Function ' + (x.name || 'anonymous') + ']';
    if (t === 'symbol') return x.toString();
    if (x instanceof Error) return (x.name || 'Error') + ': ' + x.message;
    if (seen.has(x)) return '[Circular]';
    seen.add(x);
    if (depth > 3) return Array.isArray(x) ? '[Array]' : '[Object]';
    if (Array.isArray(x)) return '[' + x.slice(0, 20).map(ser).join(', ') + (x.length > 20 ? ', …' : '') + ']';
    if (x.nodeType === 1) return '<' + String(x.nodeName).toLowerCase() + (x.id ? '#' + x.id : '') + '>';
    try {
      const keys = Object.keys(x).slice(0, 25);
      return '{' + keys.map((k) => k + ': ' + ser(x[k])).join(', ') + (Object.keys(x).length > 25 ? ', …' : '') + '}';
    } catch { return '[Object]'; }
  };
  try { return ser(v); } catch { return '[Unserializable]'; }
}

// "{a, b as c, as as d}" -> "{a, b: c, as: d}" — parse each part so a binding
// literally named `as` (minified vendors do this) isn't mangled by a blind replace.
function fixImportNamed(clause) {
  const inner = clause.slice(1, -1);
  const parts = inner.split(',').map((s) => s.trim()).filter(Boolean);
  return '{' + parts.map((p) => {
    const m = /^(.+?)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p);
    return m ? m[1].trim() + ': ' + m[2] : p;
  }).join(', ') + '}';
}

// ---------------------------------------------------------------------------
// String/comment-aware code mask: returns a Uint8Array (same length as src)
// where 0 = ordinary code, 1 = inside a string/template-literal/comment/regex.
// Minified bundles carry import/export-looking text inside string literals
// (library deprecation warnings quote source code), so blind regex transforms
// corrupt them. The mask lets transformESM touch real code positions only.
const REGEX_KEYWORDS = new Set(['return', 'case', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'do', 'else', 'yield', 'await']);

function computeCodeMask(src) {
  const n = src.length;
  const mask = new Uint8Array(n); // 0 = code
  const stack = []; // template-interpolation frames {braceDepth}
  let mode = 'code';
  let lastSig = '';   // last significant char seen in code context (whitespace doesn't update)
  let word = '';      // identifier/keyword currently being scanned
  let prevWord = '';  // last completed word (survives whitespace, for `return /re/` vs `a / b`)
  const isIdChar = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '$';
  const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  const regexAllowed = () => {
    if (word) return REGEX_KEYWORDS.has(word); // ident/keyword right before `/` → division unless keyword
    if (prevWord) return REGEX_KEYWORDS.has(prevWord); // word ended, then whitespace
    if (!lastSig) return true;
    return !isIdChar(lastSig) && lastSig !== ')' && lastSig !== ']' && lastSig !== '}';
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (mode === 'code') {
      if (isIdChar(c)) { word += c; i++; continue; }
      if (isSpace(c)) { if (word) { prevWord = word; word = ''; } i++; continue; }
      if (c === "'" || c === '"') { mask[i] = 1; mode = c === "'" ? 'sq' : 'dq'; word = ''; prevWord = ''; lastSig = c; i++; continue; }
      if (c === '`') { mask[i] = 1; mode = 'tpl'; word = ''; prevWord = ''; lastSig = '`'; i++; continue; }
      if (c === '/' && src[i + 1] === '/') { mask[i] = 1; mask[i + 1] = 1; mode = 'line'; word = ''; prevWord = ''; i += 2; continue; }
      if (c === '/' && src[i + 1] === '*') { mask[i] = 1; mask[i + 1] = 1; mode = 'block'; word = ''; prevWord = ''; i += 2; continue; }
      if (c === '/' && regexAllowed()) {
        mask[i] = 1; word = ''; prevWord = ''; lastSig = '/'; i++;
        let cls = false;
        while (i < n) {
          const r = src[i];
          mask[i] = 1;
          if (r === '\\') { mask[i + 1] = 1; i += 2; continue; }
          if (r === '\n') break; // unterminated — bail, treat rest as code
          if (cls) { if (r === ']') cls = false; }
          else if (r === '[') cls = true;
          else if (r === '/') break;
          i++;
        }
        i++;
        while (i < n && /[gimsuyd]/.test(src[i])) { mask[i] = 1; i++; }
        continue;
      }
      if (c === '{' && stack.length) { stack[stack.length - 1].braceDepth++; word = ''; prevWord = ''; lastSig = c; i++; continue; }
      if (c === '}' && stack.length && stack[stack.length - 1].braceDepth === 0) {
        stack.pop(); mask[i] = 1; mode = 'tpl'; word = ''; prevWord = ''; lastSig = '}'; i++; continue;
      }
      word = ''; prevWord = ''; lastSig = c; i++; continue;
    }
    if (mode === 'sq' || mode === 'dq') {
      const q = mode === 'sq' ? "'" : '"';
      mask[i] = 1;
      if (c === '\\') { mask[i + 1] = 1; i += 2; continue; }
      if (c === q || c === '\n') mode = 'code'; // newline: unterminated string, recover
      i++; continue;
    }
    if (mode === 'tpl') {
      mask[i] = 1;
      if (c === '\\') { mask[i + 1] = 1; i += 2; continue; }
      if (c === '`') { mode = 'code'; lastSig = '`'; i++; continue; }
      if (c === '$' && src[i + 1] === '{') { mask[i + 1] = 1; stack.push({ braceDepth: 0 }); mode = 'code'; lastSig = ''; i += 2; continue; }
      i++; continue;
    }
    if (mode === 'line') { mask[i] = 1; if (c === '\n') { mode = 'code'; mask[i] = 0; } i++; continue; }
    // mode === 'block'
    mask[i] = 1;
    if (c === '*' && src[i + 1] === '/') { mask[i + 1] = 1; i += 2; mode = 'code'; continue; }
    i++;
  }
  return mask;
}

function transformESM(code, moduleUrl) {
  const mask = computeCodeMask(code);
  const isCode = (off) => mask[off] === 0;
  const edits = []; // {start, end, text} — applied back-to-front
  let tmpSeq = 0;

  // Static imports — including minified no-whitespace forms Vite/Rollup emit:
  //   import{a as b}from"./x.js"   import*as n from"./y.js"   import d,{e as f}from"./z.js"
  // `as` renames become `:` so the clause works as a destructuring pattern.
  code.replace(/\bimport\s*(\{[^}]*\}|\*\s*as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*\s*,\s*\{[^}]*\}|[A-Za-z_$][\w$]*)\s*from\s*(['"])([^'"]+)\2\s*;?/g, (m, clause, q, spec, off) => {
    if (!isCode(off)) return m; // import-lookalike inside a string/comment — leave alone
    const tmp = '__acm' + (++tmpSeq);
    clause = clause.trim();
    let decl = 'const ' + tmp + ' = await __ac_importNS(' + JSON.stringify(spec) + ')';
    if (clause.startsWith('*')) {
      decl += ', ' + clause.replace(/^\*\s*as\s*/, '') + ' = ' + tmp;
    } else if (clause.startsWith('{')) {
      decl += ', ' + fixImportNamed(clause) + ' = ' + tmp;
    } else {
      const brace = clause.indexOf('{');
      if (brace < 0) {
        decl += ', ' + clause + ' = ' + tmp + '.default';
      } else {
        const def = clause.slice(0, brace).replace(/,\s*$/, '').trim();
        const named = fixImportNamed(clause.slice(brace));
        if (def) decl += ', ' + def + ' = ' + tmp + '.default';
        decl += ', ' + named + ' = ' + tmp;
      }
    }
    edits.push({ start: off, end: off + m.length, text: decl + ';' });
    return m;
  });
  // side-effect import 'spec'
  code.replace(/\bimport\s*(['"])([^'"]+)\1\s*;?/g, (m, q, spec, off) => {
    if (isCode(off)) edits.push({ start: off, end: off + m.length, text: 'await __ac_importNS(' + JSON.stringify(spec) + ');' });
    return m;
  });
  // dynamic import(...)
  code.replace(/\bimport\s*\(/g, (m, off) => {
    if (isCode(off)) edits.push({ start: off, end: off + m.length, text: '__ac_importDynamic(' });
    return m;
  });
  // export * from 'spec'
  code.replace(/export\s+\*\s+from\s*(['"])([^'"]+)\1\s*;?/g, (m, q, spec, off) => {
    if (isCode(off)) edits.push({ start: off, end: off + m.length, text: 'Object.assign(__acExports, await __ac_importNS(' + JSON.stringify(spec) + '));' });
    return m;
  });
  // export default EXPR
  code.replace(/export\s+default\s+/g, (m, off) => {
    if (isCode(off)) edits.push({ start: off, end: off + m.length, text: '__acExports.default = ' });
    return m;
  });
  // export { a, b as c };
  code.replace(/export\s*\{([^}]*)\}\s*;?/g, (m, inner, off) => {
    if (!isCode(off)) return m;
    const parts = inner.split(',').map((s) => s.trim()).filter(Boolean);
    const assigns = parts.map((p) => {
      const am = /^([$\w]+)\s+as\s+([$\w]+)$/.exec(p);
      if (am) return '__acExports[' + JSON.stringify(am[2]) + '] = ' + am[1] + ';';
      return '__acExports[' + JSON.stringify(p) + '] = ' + p + ';';
    });
    edits.push({ start: off, end: off + m.length, text: assigns.join(' ') });
    return m;
  });
  // export const/let/var/function/class X  → strip keyword, register name below
  code.replace(/export\s+(?=(?:const|let|var|function|class)\b)/g, (m, off) => {
    if (isCode(off)) edits.push({ start: off, end: off + m.length, text: '' });
    return m;
  });

  // drop overlapping edits (keep earliest), apply back-to-front so offsets hold
  edits.sort((a, b) => a.start - b.start);
  let out = code;
  let lastEnd = -1;
  for (let k = edits.length - 1; k >= 0; k--) {
    const e = edits[k];
    if (e.end > lastEnd) { out = out.slice(0, e.start) + e.text + out.slice(e.end); lastEnd = e.end; }
  }
  return out;
}

// Names declared via `export const/let/var/function/class X` — registered into
// __acExports at the end of module execution (declarations are top-level).
function collectExportedNames(code) {
  const names = [];
  const mask = computeCodeMask(code);
  const re = /export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = re.exec(code))) if (mask[m.index] === 0) names.push(m[1]);
  return names;
}

// ------------------------------------------------------------------ Page
class Page extends EventEmitter {
  constructor(browser, opts) {
    super();
    opts = opts || {};
    this._browser = browser;
    this._net = browser.net;
    this._pageId = 'p' + (++Page._seq) + '-' + Date.now().toString(36);
    this._depth = opts.depth || 0;
    this._url = 'about:blank';
    this._gen = 0;
    this._closed = false;
    this._inflight = new Set();
    this._timers = new Map(); // id → Timeout
    this._timerSeq = 0;
    this._sockets = new Set();
    this._wsSet = new Set();
    this._modules = new Map(); // url → {exports, loading:Promise}
    this._modulesLoading = new Set();
    this._currentScript = null;
    this._scrollX = 0;
    this._scrollY = 0;
    this._historyEntries = [];
    this._historyIdx = -1;
    this._title = '';
    this._opener = opts.opener || null;
    this._iframeEl = opts.iframeEl || null;

    this._jar = this._net.jarFor(this._pageId);
    // per-page XHR/WebSocket subclasses so static deps stay page-scoped
    const PageXHR = class XHR extends NET.XMLHttpRequest {};
    PageXHR.init({
      net: this._net, jar: this._jar, DOMParser: DOMParsedWrapper, pageId: this._pageId,
      resolve: (u) => this._resolveUrl(u),
    });
    const PageWS = class WS extends NET.WebSocket {};
    PageWS.init({ net: this._net, pageId: this._pageId, page: this });
    this._PageXHR = PageXHR;
    this._PageWS = PageWS;
    this._net.setTracker(this._pageId, this._track.bind(this));

    this._doc = DOM.parseHTML('<!doctype html><html><head></head><body></body></html>');
    this._buildWindow();
    this._doc.defaultView = this._window; // must be the window, like real browsers
    this._ctx = vm.createContext(this._window);
    vm.runInContext('globalThis.window = globalThis; globalThis.self = globalThis; globalThis.top = globalThis; globalThis.parent = globalThis; globalThis.frames = globalThis;', this._ctx);
    // frame tree: inside an iframe, parent/top must be the ANCESTOR windows,
    // not self — otherwise postMessage handshakes (embed tokens) never arrive.
    if (opts.opener) {
      let topPage = opts.opener;
      let guard = 0;
      while (topPage._opener && !topPage._opener._closed && guard++ < 8) topPage = topPage._opener;
      if (topPage !== this) {
        this._window.parent = topPage._window;
        this._window.top = topPage._window;
        this._window.frames = { length: 1, 0: topPage._window };
      }
    }
  }

  // ------------------------------------------------------------- window
  _buildWindow() {
    const self = this;
    const netRef = this._net;
    const pageRef = this;
    const w = {};

    // --- core identity
    w.window = w; w.self = w; w.top = w; w.parent = w;
    w.closed = false;
    w.name = '';
    w.frameElement = this._iframeEl || null;
    w.origin = 'null';
    w.isSecureContext = true;
    w.crossOriginIsolated = false;
    w.devicePixelRatio = 1;
    w.innerWidth = 1280; w.innerHeight = 900;
    w.outerWidth = 1280; w.outerHeight = 900;
    w.screenX = 0; w.screenY = 0; w.screenLeft = 0; w.screenTop = 0;
    w.screen = {
      width: 1920, height: 1080, availWidth: 1920, availHeight: 1040,
      colorDepth: 24, pixelDepth: 24,
      orientation: { type: 'landscape-primary', angle: 0, addEventListener() {}, removeEventListener() {}, onchange: null },
      lockOrientation: () => Promise.resolve(),
    };

    // --- location / history
    const loc = new LocationLite(this);
    w.location = loc;
    w.History = HistoryLite;
    const history = new HistoryLite(this);
    w.history = history;
    this._historyEntries.push({ state: null, url: 'about:blank' });
    this._historyIdx = 0;

    // --- document
    w.document = this._doc;
    this._doc.location = loc;

    // --- DOM classes
    w.Node = DOM.Node;
    w.Element = DOM.Element;
    w.HTMLElement = DOM.Element;
    w.HTMLAllCollection = DOM.HTMLCollection;
    w.NodeList = DOM.NodeList;
    w.DOMTokenList = DOM.DOMTokenList;
    w.Text = DOM.Text;
    w.Comment = DOM.Comment;
    w.DocumentFragment = DOM.DocumentFragment;
    w.Attr = DOM.Attr;
    w.Event = DOM.Event;
    w.EventTarget = DOM.EventTarget;
    w.CustomEvent = DOM.CustomEvent;
    w.MouseEvent = DOM.MouseEvent;
    w.KeyboardEvent = DOM.KeyboardEvent;
    w.InputEvent = DOM.InputEvent;
    w.FocusEvent = DOM.FocusEvent;
    w.ErrorEvent = DOM.ErrorEvent;
    w.MessageEvent = DOM.MessageEvent;
    w.PopStateEvent = DOM.PopStateEvent;
    w.HashChangeEvent = DOM.HashChangeEvent;
    w.StorageEvent = DOM.StorageEvent;
    w.ProgressEvent = DOM.ProgressEvent;
    for (const name of ['HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLSelectElement',
      'HTMLOptionElement', 'HTMLFormElement', 'HTMLImageElement', 'HTMLCanvasElement', 'HTMLAnchorElement',
      'HTMLScriptElement', 'HTMLStyleElement', 'HTMLLinkElement', 'HTMLMetaElement', 'HTMLIFrameElement',
      'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAudioElement', 'TextTrackList']) {
      w[name] = DOM[name];
    }
    w.Document = DOM.Document;
    w.DOMParser = DOMParsedWrapper;
    w.XMLSerializer = class { serializeToString(n) { return DOM.serializeNode(n); } };

    // --- network
    w.fetch = this._net.makeFetch(this._pageId, (u) => this._resolveUrl(u));
    w.Headers = NET.HeadersLite;
    w.Response = NET.ResponseLite;
    w.Request = class RequestLite {
      constructor(input, init) {
        init = init || {};
        this.url = typeof input === 'string' ? input : (input && input.url) || String(input);
        this.method = init.method || 'GET';
        this.headers = new NET.HeadersLite(init.headers);
        this.body = init.body != null ? init.body : null;
        this.signal = init.signal || null;
        this.mode = init.mode || 'cors';
        this.credentials = init.credentials || 'same-origin';
        this.redirect = init.redirect || 'follow';
      }
    };
    w.XMLHttpRequest = this._PageXHR;
    w.WebSocket = this._PageWS;
    w.Blob = NET.BlobLite;
    w.File = class FileLite extends NET.BlobLite {
      constructor(parts, name, options) {
        super(parts, options);
        this.name = String(name);
        this.lastModified = Date.now();
      }
    };
    w.FileReader = NET.FileReaderLite;
    w.FormData = class FormDataLite {
      constructor(form) { this._entries = []; this._form = form || null; }
      append(k, v) { this._entries.push([String(k), v]); }
      get(k) { const e = this._entries.find(([kk]) => kk === k); return e ? e[1] : null; }
      getAll(k) { return this._entries.filter(([kk]) => kk === k).map(([, v]) => v); }
      has(k) { return this._entries.some(([kk]) => kk === k); }
      set(k, v) { this._entries = this._entries.filter(([kk]) => kk !== k); this._entries.push([String(k), v]); }
      delete(k) { this._entries = this._entries.filter(([kk]) => kk !== k); }
      forEach(fn, thisArg) { for (const [k, v] of this._entries) fn.call(thisArg, v, k, this); }
      keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
      values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
      entries() { return this._entries[Symbol.iterator](); }
      [Symbol.iterator]() { return this._entries[Symbol.iterator](); }
      toString() { return new URLSearchParams(this._entries).toString(); }
    };

    // --- timers
    w.setTimeout = (fn, ms, ...args) => this._setTimer(fn, ms == null ? 0 : Math.max(0, Number(ms) || 0), args, false);
    w.clearTimeout = (id) => this._clearTimer(id);
    w.setInterval = (fn, ms, ...args) => this._setTimer(fn, Math.max(1, Number(ms) || 1), args, true);
    w.clearInterval = (id) => this._clearTimer(id);
    w.queueMicrotask = (fn) => { try { fn(); } catch (e) { this._pageError(e); } };
    w.requestAnimationFrame = (fn) => this._setTimer(fn, 16, [], false, true);
    w.cancelAnimationFrame = (id) => this._clearTimer(id);
    w.requestIdleCallback = (fn) => this._setTimer(fn, 0, [], false);
    w.cancelIdleCallback = (id) => this._clearTimer(id);

    // --- storage
    w.localStorage = new StorageLite(this, 'localStorage');
    w.sessionStorage = new StorageLite(this, 'sessionStorage');
    w.Storage = StorageLite;

    // --- navigator
    w.navigator = {
      userAgent: this._net.userAgent,
      appVersion: '5.0 (' + this._net.userAgent.replace(/^Mozilla\/ /, '') + ')',
      platform: 'Win32',
      product: 'Netscape',
      vendor: 'Google Inc.',
      language: 'en-US',
      languages: ['en-US', 'en'],
      cookieEnabled: true,
      onLine: true,
      hardwareConcurrency: 4,
      maxTouchPoints: 0,
      deviceMemory: 8,
      doNotTrack: null,
      webdriver: false,
      javaEnabled: () => false,
      sendBeacon: (url, data) => this._net.sendBeacon(this._pageId, url, data),
      geolocation: {
        getCurrentPosition(ok) { if (ok) ok({ coords: { latitude: 0, longitude: 0, accuracy: 1000, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() }); },
        watchPosition() { return 1; }, clearWatch() {},
      },
      permissions: { query: () => Promise.resolve({ state: 'denied', onchange: null }), request: () => Promise.resolve({ state: 'denied' }) },
      clipboard: { writeText: () => Promise.resolve(), readText: () => Promise.resolve('') },
      mediaDevices: { enumerateDevices: () => Promise.resolve([]), getUserMedia: () => Promise.reject(new Error('not supported')) },
      userAgentData: {
        brands: [{ brand: 'Chromium', version: '125' }, { brand: 'Google Chrome', version: '125' }, { brand: 'Not.A/Brand', version: '8' }],
        mobile: false, platform: 'Windows',
        getHighEntropyValues: () => Promise.resolve({ architecture: 'x86', bitness: '64', model: '', platform: 'Windows', platformVersion: '15.0', fullVersionList: [] }),
        uaFullVersion: '125.0.0.0',
      },
      connection: { effectiveType: '4g', downlink: 10, rtt: 50, saveData: false, addEventListener() {}, removeEventListener() {} },
      plugins: Object.assign([], { length: 0, item: () => null, namedItem: () => null, refresh() {} }),
      mimeTypes: Object.assign([], { length: 0, item: () => null, namedItem: () => null }),
      mediaCapabilities: undefined,
      serviceWorker: undefined,
      getGamepads: () => [],
      virtualKeyboard: undefined,
      storage: { estimate: () => Promise.resolve({ usageDetails: {}, quota: 1e9, usage: 0 }) },
      schedules: undefined,
    };

    // --- observers / media
    w.matchMedia = (query) => ({
      matches: false, media: String(query), onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
      dispatchEvent: () => false,
      media: String(query),
    });
    w.IntersectionObserver = class IntersectionObserverLite {
      constructor(cb, options) {
        this._cb = cb; this._options = options || {}; this._targets = new Set();
        this.thresholds = this._options.threshold ? [].concat(this._options.threshold) : [0];
      }
      observe(el) {
        this._targets.add(el);
        setTimeout(() => {
          if (this._cb) {
            try {
              this._cb([{
                target: el, isIntersecting: true, intersectionRatio: 1,
                boundingClientRect: el.getBoundingClientRect(), intersectionRect: el.getBoundingClientRect(),
                rootBounds: null, time: performance.now(),
              }], this);
            } catch (e) { this._pageError(e); }
          }
        }, 0);
      }
      unobserve(el) { this._targets.delete(el); }
      disconnect() { this._targets.clear(); }
      takeRecords() { return []; }
    };
    w.MutationObserver = class MutationObserverLite {
      constructor(cb) { this._cb = cb; this._nodes = new Set(); this._options = {}; this._active = false; this._doc = null; }
      observe(node, options) {
        this._nodes.add(node);
        this._options = options || {};
        const doc = node && (node.nodeType === 9 ? node : node.ownerDocument);
        this._doc = doc;
        if (doc && doc._mutationObservers && !doc._mutationObservers.includes(this)) doc._mutationObservers.push(this);
        this._active = true;
      }
      disconnect() {
        this._nodes.clear(); this._active = false;
        if (this._doc && this._doc._mutationObservers) {
          const i = this._doc._mutationObservers.indexOf(this);
          if (i >= 0) this._doc._mutationObservers.splice(i, 1);
        }
      }
      takeRecords() { return []; }
      _maybeRecord(targetNode, type, record) {
        if (!this._active) return;
        const observes = this._options;
        let interested = false;
        if (type === 'childList' && (observes.childList || observes.subtree)) {
          let n = targetNode;
          while (n) { if (this._nodes.has(n)) { interested = true; break; } n = n.parentNode; }
        } else if (type === 'attributes' && (observes.attributes || observes.subtree)) {
          let n = record && record.target;
          while (n) { if (this._nodes.has(n)) { interested = true; break; } n = n.parentNode; }
        }
        if (!interested) return;
        const rec = type === 'attributes'
          ? { type: 'attributes', target: record.target, attributeName: record.attributeName, oldValue: null, newValue: record.target.getAttribute(record.attributeName) }
          : { type: 'childList', target: record.target, addedNodes: record.addedNodes, removedNodes: record.removedNodes, previousSibling: null, nextSibling: null };
        setImmediate(() => {
          if (!this._active) return;
          try { this._cb([rec], this); } catch (e) { this._pageError(e); }
        });
      }
    };
    w.ResizeObserver = class ResizeObserverLite {
      constructor(cb) { this._cb = cb; }
      observe(el) {
        setTimeout(() => {
          try { this._cb([{ target: el, contentRect: { width: 0, height: 0, top: 0, left: 0 }, borderBoxSize: [], contentBoxSize: [] }], this); } catch (e) { this._pageError(e); }
        }, 0);
      }
      unobserve() {} disconnect() {}
    };
    w.getComputedStyle = (el) => (el && el.style) || {};

    // --- MessageChannel/MessagePort (React's scheduler prefers these)
    w.MessageChannel = class MessageChannelLite {
      constructor() {
        this.port1 = new w.MessagePort();
        this.port2 = new w.MessagePort();
        this.port1._other = this.port2;
        this.port2._other = this.port1;
      }
    };
    w.MessagePort = class MessagePortLite extends DOM.EventTarget {
      constructor() {
        super();
        this._other = null;
        this.onmessage = null;
        this._started = false;
        this._listeners = new Map();
      }
      postMessage(msg) {
        const other = this._other;
        if (!other) return;
        setImmediate(() => {
          const ev = new DOM.MessageEvent('message', { data: msg, origin: '', source: this });
          ev.ports = [other];
          other.dispatchEvent(ev);
          if (other.onmessage) {
            try { other.onmessage.call(other, ev); } catch (e) { this._pageErrorish(e); }
          }
        });
      }
      _pageErrorish(e) { try { this._onErr && this._onErr(e); } catch { /* ignore */ } }
      start() { this._started = true; }
      close() { this._other = null; }
      ref() {}
      unref() {}
    };

    // --- extra event/constructor surface (bundles do `x instanceof Y` checks)
    w.DOMException = typeof DOMException !== 'undefined' ? DOMException : class DOMExceptionLite extends Error {
      constructor(message, name) { super(message); this.name = name || 'Error'; }
    };
    w.PointerEvent = class PointerEventLite extends DOM.MouseEvent {
      constructor(type, init) {
        super(type, init);
        init = init || {};
        this.pointerId = init.pointerId || 0;
        this.pointerType = init.pointerType || '';
        this.width = init.width || 1; this.height = init.height || 1;
        this.pressure = init.pressure || 0; this.tiltX = 0; this.tiltY = 0;
        this.isPrimary = init.isPrimary !== false;
      }
    };
    w.WheelEvent = class WheelEventLite extends DOM.MouseEvent {
      constructor(type, init) { super(type, init); init = init || {}; this.deltaX = init.deltaX || 0; this.deltaY = init.deltaY || 0; this.deltaZ = init.deltaZ || 0; this.deltaMode = init.deltaMode || 0; }
    };
    w.TouchEvent = class TouchEventLite extends DOM.Event {
      constructor(type, init) { super(type, init); this.touches = []; this.targetTouches = []; this.changedTouches = []; }
    };
    w.DragEvent = class DragEventLite extends DOM.MouseEvent {
      constructor(type, init) { super(type, init); this.dataTransfer = (init && init.dataTransfer) || null; }
    };
    w.ClipboardEvent = class ClipboardEventLite extends DOM.Event {
      constructor(type, init) { super(type, init); this.clipboardData = (init && init.clipboardData) || null; }
    };
    w.AnimationEvent = class AnimationEventLite extends DOM.Event {
      constructor(type, init) { super(type, init); this.animationName = (init && init.animationName) || ''; this.elapsedTime = 0; }
    };
    w.TransitionEvent = w.AnimationEvent;
    w.SubmitEvent = class SubmitEventLite extends DOM.Event {
      constructor(type, init) { super(type, init); this.submitter = (init && init.submitter) || null; }
    };
    w.CloseEvent = class CloseEventLite extends DOM.Event {
      constructor(type, init) { super(type, init); this.code = (init && init.code) || 1000; this.reason = (init && init.reason) || ''; this.wasClean = !!(init && init.wasClean); }
    };
    w.UIEvent = DOM.Event;
    w.SVGElement = DOM.Element;
    w.Window = function Window() {};
    w.Navigator = class NavigatorLite {};
    w.Screen = class ScreenLite {};
    w.Image = class ImageLite extends DOM.HTMLImageElement {
      constructor(w2, h2) {
        super();
        if (w2 != null) this.width = w2;
        if (h2 != null) this.height = h2;
      }
      get src() { return this._src; }
      set src(v) {
        this._src = String(v);
        this.currentSrc = this._src;
        const self = this;
        if (this._src && !this._src.startsWith('data:')) {
          netRef.fetchResource(pageRef._resolveUrl(this._src), { pageId: pageRef._pageId }).then(() => {
            self.complete = true;
            const ev = new DOM.Event('load');
            self.dispatchEvent(ev);
            if (self.onload) self.onload.call(self, ev);
          }).catch(() => {
            self.complete = true;
            const ev = new DOM.Event('error');
            self.dispatchEvent(ev);
            if (self.onerror) self.onerror.call(self, ev);
          });
        } else {
          this.complete = true;
        }
      }
    };
    w.Audio = class AudioLite {
      constructor(src) { this.src = src || ''; this.volume = 1; this.muted = false; this.paused = true; this.currentTime = 0; this.duration = NaN; this.loop = false; this.readyState = 0; this.onplay = null; this.onpause = null; this.onended = null; this.onerror = null; this.onloadedmetadata = null; this.oncanplay = null; }
      play() { this.paused = false; if (this.onplay) this.onplay(); return Promise.resolve(); }
      pause() { this.paused = true; if (this.onpause) this.onpause(); }
      load() {}
      clone() { return new w.Audio(this.src); }
      addEventListener() {} removeEventListener() {} dispatchEvent() { return true; }
      canPlayType() { return ''; }
    };
    w.Notification = class NotificationLite {
      static permission = 'denied';
        static requestPermission() { return Promise.resolve('denied'); }
      constructor(title) { this.title = title; this.onclick = null; this.onclose = null; this.onerror = null; }
      close() {}
    };

    // --- perf / misc
    w.performance = {
      now: () => Number(process.hrtime.bigint() / 1000n) / 1000,
      timeOrigin: Date.now(),
      timing: { navigationStart: Date.now(), domContentLoadedEventEnd: -1, loadEventEnd: -1 },
      mark() {}, measure() {}, clearMarks() {}, clearMeasures() {},
      getEntriesByName: () => [], getEntriesByType: () => [], getEntries: () => [],
    };
    w.crypto = globalThis.crypto;
    w.alert = (msg) => this._log('alert', msg);
    w.confirm = (msg) => { this._log('confirm', msg); return true; };
    w.prompt = (msg, def) => { this._log('prompt', msg); return def != null ? def : ''; };
    w.print = () => {};
    w.find = () => false;
    w.stop = () => {};
    w.focus = () => {}; w.blur = () => {};
    w.open = (url, target) => this._windowOpen(url, target);
    w.close = () => this.close();
    w.postMessage = (msg, targetOrigin) => {
      setTimeout(() => {
        const ev = new DOM.MessageEvent('message', { data: msg, origin: this._url, source: w });
        w.dispatchEvent(ev);
        if (w.onmessage) {
          try { w.onmessage.call(w, ev); } catch (e) { this._pageError(e); }
        }
      }, 0);
    };
    w.reportError = (e) => this._pageError(e);
    w.addEventListener = DOM.EventTarget.prototype.addEventListener.bind(w);
    w.removeEventListener = DOM.EventTarget.prototype.removeEventListener.bind(w);
    w.dispatchEvent = DOM.EventTarget.prototype.dispatchEvent.bind(w);
    w._fireEvent = DOM.EventTarget.prototype._fireEvent;
    w._listeners = new Map();
    w._windowPath = null; // window is the top of the path

    // node-realm bridges
    w.URL = URL;
    w.URLSearchParams = URLSearchParams;
    w.TextEncoder = TextEncoder;
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.AbortSignal = AbortSignal;
    w.structuredClone = structuredClone;
    w.atob = (s) => Buffer.from(String(s), 'base64').toString('binary');
    w.btoa = (s) => Buffer.from(String(s), 'binary').toString('base64');
    w.console = this._makeConsole();
    w.process = {
      env: {}, platform: 'browser', version: '', versions: {},
      nextTick: (fn, ...a) => setImmediate(() => { try { fn(...a); } catch (e) { this._pageError(e); } }),
      on: () => {}, once: () => {}, off: () => {}, emit: () => false,
      removeAllListeners: () => {}, cwd: () => '/', argv: [],
    };
    w.chrome = {
      runtime: { id: undefined, connect: () => ({}), sendMessage: () => {}, lastError: null, onMessage: { addListener() {} } },
      loadTimes: () => ({}), csi: () => ({}),
      app: { isInstalled: false, InstallState: 'DISABLED', RunningState: 'CANNOT_RUN' },
    };
    w.google_tag_manager = undefined;

    // module interop shims (defined per-module at exec time, but provide defaults)
    w.__acImport = (spec, refUrl, isDynamic) => this._acImport(spec, refUrl, isDynamic);

    // scroll state
    Object.defineProperty(w, 'scrollX', { get: () => self._scrollX });
    Object.defineProperty(w, 'scrollY', { get: () => self._scrollY });
    Object.defineProperty(w, 'pageXOffset', { get: () => self._scrollX });
    Object.defineProperty(w, 'pageYOffset', { get: () => self._scrollY });
    w.scrollTo = (xOrOpts, y) => this._scrollTo(typeof xOrOpts === 'object' && xOrOpts ? xOrOpts : { left: xOrOpts, top: y });
    w.scroll = w.scrollTo;
    w.scrollBy = (xOrOpts, y) => this._scrollBy(typeof xOrOpts === 'object' && xOrOpts ? xOrOpts : { left: xOrOpts, top: y });
    w.scrollPagesTo = () => {};

    this._window = w;
    // EventTarget plumbing so window can dispatch to document listeners path
    this._doc._windowPath = () => [w];
  }

  // ------------------------------------------------------------- console
  _makeConsole() {
    const self = this;
    const mk = (level) => (...args) => {
      const text = args.map((a) => safeStringify(a)).join(' ');
      self._emit('console', { type: level, text });
      if (self._browser.opts.log) self._browser.opts.log('[console.' + level + '] ' + text.slice(0, 300));
    };
    return {
      log: mk('log'), info: mk('info'), warn: mk('warn'), error: mk('error'),
      debug: mk('debug'), trace: mk('trace'), dir: mk('dir'), table: mk('table'),
      group: mk('group'), groupCollapsed: mk('group'), groupEnd: () => {},
      time: (l) => self._timers.set('t' + (l || 'default'), Date.now()),
      timeEnd: (l) => {
        const key = 't' + (l || 'default');
        const t0 = self._timers.get(key);
        if (t0) mk('log')((l ? l + ': ' : '') + (Date.now() - t0) + 'ms');
        self._timers.delete(key);
      },
      timeLog: (l) => mk('log')(String(l || 'default')),
      assert: (cond, ...args) => { if (!cond) mk('error')('Assertion failed:' + (args.length ? ' ' + args.map((a) => safeStringify(a)).join(' ') : '')); },
      count: (l) => { const k = 'c' + (l || 'default'); const n = (self._timerCounts && self._timerCounts.get(k) || 0) + 1; if (!self._timerCounts) self._timerCounts = new Map(); self._timerCounts.set(k, n); mk('log')((l ? l + ': ' : '') + n); },
      clear: () => {},
    };
  }

  // ------------------------------------------------------------- timers
  _setTimer(fn, ms, args, repeat, isRAF) {
    if (typeof fn !== 'function') throw new TypeError('callback must be a function');
    const id = ++this._timerSeq;
    const run = () => {
      if (this._closed) return;
      if (!repeat) this._timers.delete(id);
      try { fn(...args); } catch (e) { this._pageError(e); }
    };
    const t = repeat ? setInterval(run, ms) : setTimeout(run, ms);
    if (t.unref) t.unref();
    this._timers.set(id, t);
    return id;
  }
  _clearTimer(id) {
    const t = this._timers.get(id);
    if (t) { clearTimeout(t); clearInterval(t); this._timers.delete(id); }
  }
  _clearAllTimers() {
    for (const t of this._timers.values()) { try { clearTimeout(t); clearInterval(t); } catch { /* ignore */ } }
    this._timers.clear();
  }

  // ------------------------------------------------------------- scroll
  _scrollTo(opts) {
    this._scrollX = Math.max(0, Number(opts.left != null ? opts.left : opts.x) || 0);
    this._scrollY = Math.max(0, Number(opts.top != null ? opts.top : opts.y) || 0);
    this._fireScroll();
  }
  _scrollBy(opts) {
    this._scrollX = Math.max(0, this._scrollX + (Number(opts.left != null ? opts.left : opts.x) || 0));
    this._scrollY = Math.max(0, this._scrollY + (Number(opts.top != null ? opts.top : opts.y) || 0));
    this._fireScroll();
  }
  _fireScroll() {
    try {
      const ev = new DOM.Event('scroll', {});
      this._window.dispatchEvent(ev);
      if (this._doc) this._doc.dispatchEvent(ev);
    } catch { /* ignore */ }
  }

  // ------------------------------------------------------------- errors
  _pageError(e, url) {
    // keep cross-realm errors intact (page Error !== Node Error) so stacks survive
    let err = e;
    if (!e || typeof e !== 'object' || typeof e.message !== 'string') {
      err = new Error(String(e && e.message || e));
    }
    if (url && !err._acUrl) err._acUrl = url;
    this._emit('pageerror', { message: err.message, stack: err.stack, url: err._acUrl || this._url });
    if (this._browser.opts.log) this._browser.opts.log('[pageerror] ' + (err._acUrl || this._url) + ': ' + err.message);
  }
  _emit(kind, data) {
    try { this.emit(kind, data); } catch { /* ignore */ }
  }
  _log(kind, msg) {
    this._emit('console', { type: 'log', text: '[' + kind + '] ' + safeStringify(msg) });
  }

  // ------------------------------------------------------------- network idle
  _track(promise) {
    const entry = { done: false };
    this._inflight.add(entry);
    promise.then(() => { entry.done = true; this._inflight.delete(entry); },
      () => { entry.done = true; this._inflight.delete(entry); });
    return promise;
  }
  async waitForNetworkIdle(quietMs, maxMs) {
    quietMs = quietMs || 500;
    const t0 = Date.now();
    let lastActive = Date.now();
    while (Date.now() - t0 < (maxMs || 30000)) {
      if (this._inflight.size === 0) {
        if (Date.now() - lastActive >= quietMs) return true;
      } else {
        lastActive = Date.now();
      }
      await sleep(100);
    }
    return false;
  }

  // ------------------------------------------------------------- url resolve
  _resolveUrl(u, refBase) {
    try {
      const base = refBase || (this._doc && this._doc.baseURI) || this._url;
      return new URL(String(u), base && base !== 'about:blank' ? base : this._url).href;
    } catch { return String(u); }
  }

  // ------------------------------------------------------------- module loader
  async _acImport(spec, refUrl, isDynamic) {
    const url = this._resolveUrl(spec, refUrl);
    if (!/^https?:$/.test(new URL(url, 'http://x').protocol)) throw new Error('unsupported module spec: ' + spec);
    const cached = this._modules.get(url);
    if (cached) return cached.exportsPromise || cached.exports;
    if (this._modulesLoading.has(url)) {
      // circular: return the in-flight exports object
      const c = this._modules.get(url);
      return c ? c.exports : {};
    }
    this._modulesLoading.add(url);
    const res = await this._net.fetchResource(url, { accept: '*/*', pageId: this._pageId });
    const code = res.body.toString('utf8');
    const entry = { exports: {}, exportsPromise: null };
    this._modules.set(url, entry);
    try {
      entry.exports = await this._execModule(code, url);
      entry.exportsPromise = Promise.resolve(entry.exports);
      return entry.exports;
    } finally {
      this._modulesLoading.delete(url);
    }
  }

  _execModule(code, url) {
    const transformed = transformESM(code, url);
    const regLines = collectExportedNames(code)
      .map((n) => ';try{__acExports[' + JSON.stringify(n) + ']=' + n + ';}catch(e){}').join('');
    const prelude =
      'const __ac_importNS = (s) => __acImport(s, ' + JSON.stringify(url) + ');' +
      'const __ac_importDynamic = (s) => __acImport(s, ' + JSON.stringify(url) + ', true);' +
      'const __acExports = {};' +
      'const __ac_setDefault = (v) => { __acExports.default = v; };';
    const wrapped = '(async () => {\n' + prelude + '\n' + transformed + regLines + '\n; return __acExports;\n})()';
    try {
      const p = vm.runInContext(wrapped, this._ctx, { filename: url, timeout: 15000 });
      return p; // promise<exports>
    } catch (e) {
      this._pageError(e, url);
      return Promise.resolve({});
    }
  }

  // ------------------------------------------------------------- script exec
  _runScript(el, url) {
    if (this._closed) return;
    const isModule = el && (el.getAttribute('type') === 'module' || (el.type || '') === 'module');
    let code;
    if (el && el.hasAttribute('src')) {
      // fetched by caller; text passed via _scriptText
      code = el._scriptText || '';
    } else {
      code = el ? (el.text || el.textContent || '') : String(url || '');
      if (!url || url === 'null' || url === 'undefined') url = (this._doc && this._doc.baseURI) || this._url;
    }
    if (!code.trim()) return;
    const prev = this._currentScript;
    this._currentScript = el || null;
    try {
      if (isModule) {
        const transformed = transformESM(code, this._resolveUrl(el && el.getAttribute('src'), null) || url);
        const regLines = collectExportedNames(code)
          .map((n) => ';try{__acExports[' + JSON.stringify(n) + ']=' + n + ';}catch(e){}').join('');
        const prelude =
          'const __ac_importNS = (s) => __acImport(s, ' + JSON.stringify(url) + ');' +
          'const __ac_importDynamic = (s) => __acImport(s, ' + JSON.stringify(url) + ', true);' +
          'const __acExports = {};' +
          'const __ac_setDefault = (v) => { __acExports.default = v; };';
        const wrapped = '(async () => {\n' + prelude + '\n' + transformed + regLines + '\n})()';
        const p = vm.runInContext(wrapped, this._ctx, { filename: url, timeout: 15000 });
        if (p && typeof p.catch === 'function') p.catch((e) => this._pageError(e, url));
      } else {
        vm.runInContext(code, this._ctx, { filename: url, timeout: 10000, displayErrors: true });
      }
    } catch (e) {
      this._pageError(e, url);
    } finally {
      this._currentScript = prev;
    }
  }

  // ------------------------------------------------------------- window.open
  _windowOpen(url, target) {
    const self = this;
    if (!url || url === 'about:blank') {
      const p = this._browser._newPageSync({ opener: this });
      return p._window;
    }
    const abs = this._resolveUrl(url);
    const child = this._browser._newPageSync({ opener: this });
    child.goto(abs, { waitUntil: 'network-idle', timeout: 30000 }).catch(() => {});
    return child._window;
  }

  // ============================================================ PUBLIC API

  async goto(url, opts) {
    opts = opts || {};
    if (this._closed) throw new Error('page is closed');
    const gen = ++this._gen;
    const waitUntil = opts.waitUntil || 'load';
    const timeout = opts.timeout || 30000;
    const abs = this._resolveUrl(url);
    this._url = abs;
    if (this._historyIdx < 0 || this._historyEntries[this._historyIdx].url !== abs) {
      this._historyEntries = this._historyEntries.slice(0, this._historyIdx + 1);
      this._historyEntries.push({ state: null, url: abs });
      this._historyIdx = this._historyEntries.length - 1;
    }
    this._emit('framenavigated', { url: abs });

    const t0 = Date.now();
    // fetch the document
    const res = await this._net.fetchResource(abs, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      headers: {
        'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': this._opener ? 'same-origin' : 'none',
        'upgrade-insecure-requests': '1',
      },
      timeoutMs: Math.min(timeout, 30000),
      pageId: this._pageId,
    });
    if (gen !== this._gen) return this; // superseded
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.status >= 400 || (!/html|xml|text/.test(ct) && ct)) {
      // non-HTML response: keep it as a text document
    }
    const html = res.body.toString('utf8');
    this._jar.setFromResponse(abs, NET.objFromMap(res.headers));

    // parse into a fresh document
    const newDoc = DOM.parseHTML(html);
    newDoc.defaultView = this._window;
    newDoc.location = this._window.location;
    newDoc._windowPath = () => [this._window];
    this._doc = newDoc;
    this._window.document = newDoc;
    this._window.origin = (() => { try { return new URL(abs).origin; } catch { return 'null'; } })();
    newDoc.readyState = 'loading';
    this._scrollX = 0; this._scrollY = 0;
    this._title = (newDoc.querySelector('title') && newDoc.querySelector('title').textContent) || '';
    newDoc._title = this._title;
    if (newDoc.activeElement == null) newDoc.activeElement = newDoc.body;

    // ---- execute scripts
    const scripts = newDoc.querySelectorAll('script');
    const classic = [], deferred = [], modules = [], asyncs = [];
    for (const s of scripts) {
      const type = (s.getAttribute('type') || '').toLowerCase();
      if (type && !['text/javascript', 'application/javascript', 'module', 'text/babel', ''].includes(type)) {
        continue; // JSON-LD etc.
      }
      if (type === 'module') modules.push(s);
      else if (s.hasAttribute('async')) asyncs.push(s);
      else if (s.hasAttribute('defer')) deferred.push(s);
      else classic.push(s); // inline or sync external
    }

    const fetchScript = async (s) => {
      const src = s.getAttribute('src');
      if (!src) return;
      try {
        const r = await this._net.fetchResource(this._resolveUrl(src), { accept: '*/*', pageId: this._pageId });
        s._scriptText = r.body.toString('utf8');
      } catch (e) { this._pageError(e, this._resolveUrl(src)); s._scriptText = ''; }
    };

    // 1. classic, in order (fetch srcs in parallel first for speed, run in order)
    await Promise.all(classic.filter((s) => s.hasAttribute('src')).map(fetchScript));
    if (gen !== this._gen) return this;
    for (const s of classic) this._runScript(s, s.hasAttribute('src') ? this._resolveUrl(s.getAttribute('src')) : undefined);

    // 2. async (fetch+run as available)
    await Promise.all(asyncs.map(async (s) => { await fetchScript(s); if (gen === this._gen) this._runScript(s, s._scriptUrl || this._resolveUrl(s.getAttribute('src'))); }));

    // 3. defer + modules, in order
    await Promise.all([...deferred, ...modules].filter((s) => s.hasAttribute('src')).map(fetchScript));
    if (gen !== this._gen) return this;
    const scriptUrl = (s) => (s.hasAttribute('src') ? this._resolveUrl(s.getAttribute('src')) : (newDoc.baseURI || this._url));
    for (const s of deferred) this._runScript(s, scriptUrl(s));
    for (const s of modules) this._runScript(s, scriptUrl(s));

    if (gen !== this._gen) return this;
    newDoc.readyState = 'interactive';
    try { newDoc.dispatchEvent(new DOM.Event('DOMContentLoaded', { bubbles: true })); } catch (e) { this._pageError(e); }

    // ---- resources: styles, images, fonts, iframes, preloads
    await this._loadResources(newDoc, gen);
    if (gen !== this._gen) return this;

    // watch for dynamically injected iframes (video players, ads, modals)
    this._watchDynamicIframes(newDoc);

    newDoc.readyState = 'complete';
    try {
      const loadEv = new DOM.Event('load', {});
      newDoc.dispatchEvent(loadEv);
      this._window.dispatchEvent(new DOM.Event('load', {}));
      this._window.dispatchEvent(new DOM.Event('pageshow', {}));
    } catch (e) { this._pageError(e); }

    this._title = newDoc.title || this._title;
    this._emit('load', { url: this._url, ms: Date.now() - t0 });

    // meta refresh?
    const meta = newDoc.querySelector('meta[http-equiv="refresh" i]');
    if (meta) {
      const content = meta.getAttribute('content') || '';
      const m = /(\d+)\s*;\s*url\s*=\s*(.+)/i.exec(content);
      if (m) {
        const delay = Math.min(parseInt(m[1], 10) || 0, 5) * 1000;
        const nextUrl = this._resolveUrl(m[2].trim().replace(/^['"]|['"]$/g, ''));
        setTimeout(() => { if (gen === this._gen && !this._closed) this.goto(nextUrl, opts).catch(() => {}); }, delay);
      }
    }

    // waitUntil
    if (waitUntil === 'domcontentloaded') return this;
    if (waitUntil === 'network-idle' || waitUntil === 'networkidle') {
      await this.waitForNetworkIdle(500, Math.max(1000, timeout - (Date.now() - t0)));
    }
    return this;
  }

  async _loadResources(doc, gen) {
    const jobs = [];
    // stylesheets
    for (const link of doc.querySelectorAll('link[rel~="stylesheet" i], link[rel="preload" i][as="style" i], link[rel="icon" i], link[rel="apple-touch-icon" i]')) {
      const href = link.getAttribute('href');
      if (!href || href.startsWith('data:')) continue;
      jobs.push(this._net.fetchResource(this._resolveUrl(href), { accept: 'text/css,*/*;q=0.1', pageId: this._pageId }).catch(() => null));
    }
    // images (src + lazy variants)
    for (const img of doc.querySelectorAll('img')) {
      const src = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '';
      if (!src || src.startsWith('data:')) { img.complete = true; continue; }
      const abs = this._resolveUrl(src);
      jobs.push(this._net.fetchResource(abs, { accept: 'image/*,*/*;q=0.8', pageId: this._pageId }).then(() => {
        img.complete = true;
        img.currentSrc = abs;
        try { img.dispatchEvent(new DOM.Event('load', {})); } catch { /* ignore */ }
        if (img.onload) try { img.onload.call(img, { target: img }); } catch (e) { this._pageError(e); }
        return null;
      }).catch(() => {
        img.complete = true;
        try { img.dispatchEvent(new DOM.Event('error', {})); } catch { /* ignore */ }
        if (img.onerror) try { img.onerror.call(img, { target: img }); } catch { /* ignore */ }
        return null;
      }));
    }
    // iframes (execute nested pages, depth-capped)
    for (const fr of doc.querySelectorAll('iframe[src], frame[src]')) {
      jobs.push(this._attachIframe(fr).catch(() => null));
    }
    // preloads (as=script/image/font) + fonts
    for (const link of doc.querySelectorAll('link[rel="preload" i]:not([rel~="stylesheet" i])')) {
      const href = link.getAttribute('href');
      if (href && !href.startsWith('data:')) jobs.push(this._net.fetchResource(this._resolveUrl(href), { pageId: this._pageId }).catch(() => null));
    }
    await Promise.all(jobs);
  }

  // ------------------------------------------------------------- iframes
  // Attach a nested page to an <iframe> (static or dynamically injected).
  _attachIframe(fr) {
    if (!fr || fr._acAttached || this._depth >= 3) return Promise.resolve();
    const src = fr.getAttribute('src') || fr.src || '';
    if (!src || /^(javascript|about|data):/i.test(src)) return Promise.resolve();
    fr._acAttached = true;
    const self = this;
    return (async () => {
      try {
        const abs = self._resolveUrl(src);
        const child = self._browser._newPageSync({ depth: self._depth + 1, opener: self, iframeEl: fr });
        fr.contentWindow = child._window;
        await child.goto(abs, { waitUntil: 'network-idle', timeout: 25000 });
        fr.contentDocument = child._doc;
      } catch { /* embed failed — captures still happened */ }
    })();
  }

  // Watch for iframes injected after load (players, ads, modals).
  _watchDynamicIframes(doc) {
    if (!doc || !doc.body || this._iframeWatchedDoc === doc) return;
    const MO = this._window.MutationObserver;
    if (typeof MO !== 'function') return;
    this._iframeWatchedDoc = doc;
    const self = this;
    try {
      this._iframeWatcher = new MO((records) => {
        for (const rec of records) {
          if (rec.type === 'childList') {
            for (const node of rec.addedNodes || []) {
              if (!node || node.nodeType !== 1) continue;
              if (node.nodeName === 'IFRAME') self._attachIframe(node);
              if (node.querySelectorAll) {
                for (const fr of node.querySelectorAll('iframe')) self._attachIframe(fr);
              }
            }
          } else if (rec.type === 'attributes') {
            const t = rec.target;
            if (t && t.nodeName === 'IFRAME' && t.getAttribute('src')) self._attachIframe(t);
          }
        }
      });
      this._iframeWatcher.observe(doc.body, { childList: true, subtree: true, attributes: true });
    } catch { /* ignore */ }
  }

  // ------------------------------------------------------------- evaluate
  async evaluate(fn, ...args) {
    if (this._closed) throw new Error('page is closed');
    const isFn = typeof fn === 'function';
    const expr = isFn
      ? '(' + fn.toString() + ').apply(null, ' + JSON.stringify(args) + ')'
      : String(fn);
    const code = '(async () => { try { const __r = ' + expr + ';' +
      ' return { ok: true, value: (__r && typeof __r.then === "function") ? await __r : __r };' +
      ' } catch (e) { return { ok: false, error: String((e && e.stack) || (e && e.message) || e) }; } })()';
    let out;
    try {
      const p = vm.runInContext(code, this._ctx, { timeout: 15000 });
      out = await p;
    } catch (e) {
      throw new Error('evaluate failed: ' + e.message);
    }
    if (!out.ok) throw new Error(out.error);
    return this._toNode(out.value);
  }

  _toNode(v) {
    if (v === undefined || v === null) return v;
    const t = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean') return v;
    if (t === 'function') return '[Function]';
    try {
      const json = JSON.stringify(v);
      if (json === undefined) return undefined;
      return JSON.parse(json);
    } catch {
      try { return String(v); } catch { return '[Unserializable]'; }
    }
  }

  // ------------------------------------------------------------- selectors
  _resolve(selector) {
    if (selector && typeof selector === 'object' && selector.nodeType) return selector;
    if (typeof selector === 'function') {
      // evaluate in page, expect element back — not supported for now
      throw new Error('function selectors not supported');
    }
    if (typeof selector === 'string' && selector.startsWith('text=')) {
      const text = selector.slice(5).replace(/^["']|["']$/g, '');
      const all = this._doc.querySelectorAll('*');
      return all.find((el) => el.children.length === 0 && (el.textContent || '').includes(text)) || null;
    }
    return this._doc.querySelector(String(selector));
  }

  async _waitFor(predicate, { timeout = 30000, polling = 50 } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      let v;
      try { v = predicate(); } catch { v = null; }
      if (v) return v;
      await sleep(polling);
    }
    throw new Error('Timeout waiting after ' + timeout + 'ms');
  }

  async waitForSelector(selector, opts) {
    opts = opts || {};
    const state = opts.state || 'attached';
    const el = await this._waitFor(() => {
      const e = this._resolve(selector);
      if (!e) return null;
      if (state === 'visible') return e.checkVisibility() ? e : null;
      return e;
    }, opts);
    return el;
  }

  async waitForFunction(fn, opts) {
    const t0 = Date.now();
    const timeout = (opts && opts.timeout) || 30000;
    const polling = (opts && opts.polling) || 100;
    while (Date.now() - t0 < timeout) {
      try {
        const v = await this.evaluate(fn);
        if (v) return v;
      } catch { /* keep polling */ }
      await sleep(polling);
    }
    throw new Error('Timeout waiting for function after ' + timeout + 'ms');
  }

  async waitForLoadState(state, opts) {
    if ((state || 'load') === 'networkidle' || state === 'network-idle') {
      await this.waitForNetworkIdle(500, (opts && opts.timeout) || 30000);
      return;
    }
    await this._waitFor(() => this._doc.readyState === 'complete', opts || {});
  }

  // ------------------------------------------------------------- interaction
  async click(selector) {
    const el = this._resolve(selector);
    if (!el) throw new Error('click: no element matches ' + selector);
    const rect = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: this._window, clientX: rect.left + 5, clientY: rect.top + 5, button: 0 };
    const seq = ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    let last = null;
    for (const type of seq) {
      const isEnter = type.endsWith('enter');
      const ev = new DOM.MouseEvent(type, Object.assign({}, base, { bubbles: !isEnter }));
      el.dispatchEvent(ev);
      last = ev;
      if (type === 'click' && !ev.defaultPrevented) {
        this._followNavigation(el);
        // submit buttons: firing click submits the enclosing form
        const isSubmit = (el.nodeName === 'BUTTON' && (el.getAttribute('type') || 'submit') === 'submit') ||
          (el.nodeName === 'INPUT' && (el.getAttribute('type') || '') === 'submit');
        if (isSubmit && el.closest) {
          const form = el.closest('form');
          if (form) this._submitForm(form);
        }
      }
    }
    return last;
  }

  _followNavigation(el) {
    if (!el || el.nodeName !== 'A') return;
    const href = el.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    const abs = this._resolveUrl(href);
    const target = el.getAttribute('target');
    if (target === '_blank' || el.hasAttribute('download')) {
      this._windowOpen(abs, target);
    } else {
      this.goto(abs, { waitUntil: 'network-idle', timeout: 30000 }).catch(() => {});
    }
  }

  async fill(selector, text) {
    const el = this._resolve(selector);
    if (!el) throw new Error('fill: no element matches ' + selector);
    if ('value' in el) el.value = String(text);
    else el.textContent = String(text);
    el.dispatchEvent(new DOM.InputEvent('input', { bubbles: true }));
    el.dispatchEvent(new DOM.Event('change', { bubbles: true }));
    return el;
  }

  async type(selector, text, opts) {
    const el = this._resolve(selector);
    if (!el) throw new Error('type: no element matches ' + selector);
    el.focus && el.focus();
    for (const ch of String(text)) {
      const base = { bubbles: true, cancelable: true, key: ch, code: 'Key' + ch.toUpperCase() };
      el.dispatchEvent(new DOM.KeyboardEvent('keydown', base));
      el.dispatchEvent(new DOM.KeyboardEvent('keypress', base));
      if ('value' in el) el.value = (el.value || '') + ch;
      el.dispatchEvent(new DOM.InputEvent('input', { bubbles: true, data: ch }));
      el.dispatchEvent(new DOM.KeyboardEvent('keyup', base));
      if ((opts && opts.delay) != null) await sleep(opts.delay);
    }
    el.dispatchEvent(new DOM.Event('change', { bubbles: true }));
    return el;
  }

  async press(selector, key) {
    const el = selector ? this._resolve(selector) : (this._doc.activeElement || this._doc.body);
    if (!el) throw new Error('press: no active element');
    const kc = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8 }[key] || (key && key.length === 1 ? key.charCodeAt(0) : 0);
    const base = { bubbles: true, cancelable: true, key: key || '', code: key === 'Enter' ? 'Enter' : 'Key' + String(key || '').toUpperCase() };
    el.dispatchEvent(new DOM.KeyboardEvent('keydown', base));
    el.dispatchEvent(new DOM.KeyboardEvent('keypress', base));
    if (key === 'Enter') {
      // Enter in a text input inside a form → submit flow
      if (el.nodeName === 'INPUT' && /text|search|email|password|url|tel$/i.test(el.getAttribute('type') || 'text')) {
        const form = el.closest ? el.closest('form') : null;
        if (form) { this._submitForm(form); return el; }
      }
      if (el.nodeName === 'BUTTON' || (el.getAttribute('type') === 'submit')) {
        const form = el.closest ? el.closest('form') : null;
        if (form) { this._submitForm(form); return el; }
      }
    }
    el.dispatchEvent(new DOM.KeyboardEvent('keyup', base));
    return el;
  }

  _submitForm(form) {
    const method = (form.getAttribute('method') || 'get').toLowerCase();
    const action = form.getAttribute('action') || this._url;
    if (method === 'get') {
      const params = new URLSearchParams();
      for (const inp of form.querySelectorAll('input, select, textarea')) {
        const name = inp.getAttribute('name');
        if (!name) continue;
        const type = (inp.getAttribute('type') || '').toLowerCase();
        if ((type === 'checkbox' || type === 'radio') && !inp.checked && !inp.hasAttribute('checked')) continue;
        params.append(name, inp.value != null ? inp.value : (inp.textContent || ''));
      }
      const qs = params.toString();
      const url = this._resolveUrl(action + (qs ? (action.includes('?') ? '&' : '?') + qs : ''));
      this.goto(url, { waitUntil: 'network-idle', timeout: 30000 }).catch(() => {});
    } else {
      // POST form: perform the POST (body serialization is minimal in v1)
      const p = this._net.request({
        url: this._resolveUrl(action), method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', referer: this._url },
        body: Buffer.from(new URLSearchParams().toString(), 'utf8'),
      }).catch(() => null);
      this._track(p);
      this._emit('console', { type: 'warn', text: 'POST form submitted without full body serialization (VM browser limitation)' });
    }
  }

  async selectOption(selector, value) {
    const el = this._resolve(selector);
    if (!el) throw new Error('selectOption: no element matches ' + selector);
    el.value = String(value);
    el.dispatchEvent(new DOM.Event('input', { bubbles: true }));
    el.dispatchEvent(new DOM.Event('change', { bubbles: true }));
    return el;
  }

  async hover(selector) {
    const el = this._resolve(selector);
    if (!el) throw new Error('hover: no element matches ' + selector);
    el.dispatchEvent(new DOM.MouseEvent('mouseover', { bubbles: true }));
    el.dispatchEvent(new DOM.MouseEvent('mouseenter', {}));
    el.dispatchEvent(new DOM.MouseEvent('mousemove', { bubbles: true }));
    return el;
  }

  // ------------------------------------------------------------- info
  title() { return this._doc.title || this._title || ''; }
  url() { return this._url; }
  content() {
    const html = this._doc.documentElement;
    return '<!DOCTYPE html>\n' + DOM.serializeNode(html);
  }
  async html(selector) {
    if (!selector) return this.content();
    const el = this._resolve(selector);
    return el ? el.innerHTML : null;
  }
  async text(selector) {
    if (!selector) return this._doc.body ? this._doc.body.textContent : '';
    const el = this._resolve(selector);
    return el ? el.textContent : null;
  }
  async count(selector) { return this._doc.querySelectorAll(String(selector)).length; }

  get keyboard() {
    const self = this;
    return {
      press: (key) => self.press(null, key),
      type: (text) => self.type(self._doc.activeElement || self._doc.body, text),
    };
  }

  // ------------------------------------------------------------- lifecycle
  async close() {
    if (this._closed) return;
    this._closed = true;
    this._gen++;
    this._clearAllTimers();
    for (const ws of this._wsSet) { try { ws.close(1001, 'page closed'); } catch { /* ignore */ } }
    const children = this._browser.pages.filter((p) => p !== this && p._opener === this);
    for (const c of children) { try { await c.close(); } catch { /* ignore */ } }
    try { this._window.dispatchEvent(new DOM.Event('pagehide', {})); } catch { /* ignore */ }
    this._window.closed = true;
    const i = this._browser.pages.indexOf(this);
    if (i >= 0) this._browser.pages.splice(i, 1);
    this._emit('close');
  }
}
Page._seq = 0;

// ------------------------------------------------------------------ location
class LocationLite {
  constructor(page) { this._page = page; }
  _u() { try { return new URL(this._page._url); } catch { return null; } }
  get href() { return this._page._url; }
  set href(v) { this._page.goto(String(v), { waitUntil: 'network-idle' }).catch(() => {}); }
  get protocol() { const u = this._u(); return u ? u.protocol : ''; }
  get host() { const u = this._u(); return u ? u.host : ''; }
  get hostname() { const u = this._u(); return u ? u.hostname : ''; }
  get port() { const u = this._u(); return u ? u.port : ''; }
  get pathname() { const u = this._u(); return u ? u.pathname : ''; }
  get search() { const u = this._u(); return u ? u.search : ''; }
  get hash() { const u = this._u(); return u ? u.hash : ''; }
  set hash(v) {
    const old = this.href;
    const u = this._u();
    if (!u) return;
    u.hash = String(v).startsWith('#') ? String(v) : '#' + String(v);
    this._page._url = u.href;
    const ev = new DOM.HashChangeEvent('hashchange', { oldURL: old, newURL: u.href });
    try { this._page._window.dispatchEvent(ev); } catch { /* ignore */ }
  }
  get origin() { const u = this._u(); return u ? u.origin : 'null'; }
  assign(url) { this._page.goto(String(url), { waitUntil: 'network-idle' }).catch(() => {}); }
  replace(url) {
    this._page._historyEntries[this._page._historyIdx] = { state: null, url: this._page._resolveUrl(url) };
    return this.assign(url);
  }
  reload() { const u = this._page._url; return this._page.goto(u, { waitUntil: 'network-idle' }).catch(() => {}); }
  toString() { return this.href; }
}

// ------------------------------------------------------------------ history
class HistoryLite {
  constructor(page) { this._page = page; this.scrollRestoration = 'auto'; }
  get length() { return this._page._historyEntries.length; }
  get state() {
    const e = this._page._historyEntries[this._page._historyIdx];
    return e ? e.state : null;
  }
  pushState(state, title, url) {
    const p = this._page;
    const abs = url != null ? p._resolveUrl(url) : p._url;
    const oldUrl = p._url;
    p._historyEntries = p._historyEntries.slice(0, p._historyIdx + 1);
    p._historyEntries.push({ state, url: abs });
    p._historyIdx = p._historyEntries.length - 1;
    p._url = abs;
    // hash-only change → fire hashchange (real browsers do this for location.hash,
    // and many SPAs also listen after pushState-based route changes)
    let hashOnly = false;
    try {
      const ua = new URL(oldUrl), ub = new URL(abs);
      hashOnly = ua.origin === ub.origin && ua.pathname === ub.pathname &&
        ua.search === ub.search && ua.hash !== ub.hash;
    } catch { /* ignore */ }
    if (hashOnly) {
      try {
        const ev = new DOM.HashChangeEvent('hashchange', { oldURL: oldUrl, newURL: abs });
        p._window.dispatchEvent(ev);
      } catch { /* ignore */ }
    }
    p._emit('framenavigated', { url: abs });
  }
  replaceState(state, title, url) {
    const p = this._page;
    const abs = url != null ? p._resolveUrl(url) : p._url;
    if (p._historyEntries[p._historyIdx]) p._historyEntries[p._historyIdx] = { state, url: abs };
    else p._historyEntries.push({ state, url: abs });
    p._url = abs;
  }
  go(delta) {
    const p = this._page;
    const idx = p._historyIdx + (Number(delta) || 0);
    if (idx < 0 || idx >= p._historyEntries.length) return;
    const from = p._url;
    p._historyIdx = idx;
    p._url = p._historyEntries[idx].url;
    const ev = new DOM.PopStateEvent('popstate', { state: p._historyEntries[idx].state });
    try { p._window.dispatchEvent(ev); } catch { /* ignore */ }
    p._emit('framenavigated', { url: p._url });
    p.goto(p._url, { waitUntil: 'network-idle' }).catch(() => {});
  }
  back() { this.go(-1); }
  forward() { this.go(1); }
  clear() { this._page._historyEntries = []; this._page._historyIdx = -1; }
}

function sameOriginPath(a, b) {
  try {
    const ua = new URL(a), ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname && ua.search === ub.search;
  } catch { return false; }
}

// ------------------------------------------------------------------ storage
class StorageLite {
  constructor(page, name) {
    this._page = page;
    this._name = name;
    this._map = new Map();
    this.length = 0;
  }
  _sync() { this.length = this._map.size; }
  key(i) { return [...this._map.keys()][i] || null; }
  getItem(k) { const v = this._map.get(String(k)); return v === undefined ? null : v; }
  setItem(k, v) {
    const old = this._map.get(String(k)) ?? null;
    this._map.set(String(k), String(v));
    this._sync();
    try {
      const ev = new DOM.StorageEvent('storage', { key: String(k), oldValue: old, newValue: String(v), url: this._page._url, storageArea: this });
      this._page._window.dispatchEvent(ev);
    } catch { /* ignore */ }
  }
  removeItem(k) {
    const old = this._map.get(String(k)) ?? null;
    this._map.delete(String(k));
    this._sync();
    try {
      const ev = new DOM.StorageEvent('storage', { key: String(k), oldValue: old, newValue: null, url: this._page._url, storageArea: this });
      this._page._window.dispatchEvent(ev);
    } catch { /* ignore */ }
  }
  clear() {
    this._map.clear();
    this._sync();
    try {
      const ev = new DOM.StorageEvent('storage', { key: null, oldValue: null, newValue: null, url: this._page._url, storageArea: this });
      this._page._window.dispatchEvent(ev);
    } catch { /* ignore */ }
  }
  [Symbol.iterator]() {
    const self = this;
    let i = 0;
    return { next() { const k = self.key(i); return i++ < self.length ? { value: [k, self.getItem(k)], done: false } : { value: undefined, done: true }; } };
  }
}

// ------------------------------------------------------------------ DOMParser
class DOMParsedWrapper {
  parseFromString(str, contentType) {
    if (/xml/i.test(contentType || '')) {
      const doc = DOM.parseHTML('<body></body>');
      const err = doc.createElement('parsererror');
      err.textContent = 'XML parsing is limited in the VM browser';
      doc.body.appendChild(err);
      return doc;
    }
    return DOM.parseHTML(String(str));
  }
}
// keep vmnet's XHR responseXML compatible
NET.DOMParserLite = DOMParsedWrapper;

// ------------------------------------------------------------------ browser
class VMBrowser {
  constructor(opts) {
    opts = opts || {};
    this.opts = opts;
    this.net = new NET.NetLayer({
      proxyHost: opts.proxyHost || '127.0.0.1',
      proxyPort: opts.proxyPort || 8888,
      caPath: opts.caPath && fs.existsSync(opts.caPath) ? opts.caPath : null,
      userAgent: opts.userAgent,
      track: null,
      onActivity: opts.onActivity || null,
    });
    this.pages = [];
  }

  _newPageSync(opts) {
    const page = new Page(this, opts || {});
    // per-page network tracking for network-idle
    page._track = page._track.bind(page);
    this.pages.push(page);
    return page;
  }

  async newPage(opts) {
    return this._newPageSync(opts);
  }

  async close() {
    for (const p of this.pages.slice()) {
      try { await p.close(); } catch { /* ignore */ }
    }
    this.pages = [];
  }
}

module.exports = { VMBrowser, Page, LocationLite, HistoryLite, StorageLite, transformESM, computeCodeMask, safeStringify };