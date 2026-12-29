/* mediafinder :: pre-page-script injection
 *
 * Installed into EVERY frame (including cross-origin iframes) BEFORE any site
 * script runs.  Everything captured here is site-agnostic:
 *
 *   1. CLOSED shadow roots  - via an attachShadow hook; the only way to reach
 *                             a closed root is to intercept its creation.
 *   2. JS-assigned media    - property setters + setAttribute, because most
 *                             players assign `video.src` from JS.
 *   3. fetch/XHR            - catches URLs that never touch the DOM.
 *   4. MediaSource / blob   - reveals mime types for MSE-based players.
 *   5. Player engine APIs   - generic hooks on the *engines* (hls.js, dash.js,
 *                             Shaka, JW Player, Video.js, Plyr, Clappr, ...)
 *                             rather than on any particular site.
 *
 * The whole thing is best-effort: every hook is individually guarded so a
 * hostile or exotic page can never break the page (or us).
 */
(function () {
  'use strict';

  if (window.__mf_installed) return;
  window.__mf_installed = true;

  var G = (window.__mf = {
    closedRoots: [],
    attrUrls: [],
    setterUrls: [],
    fetchUrls: [],
    xhrUrls: [],
    sourceBuffers: [],
    blobSources: {},
    playerCalls: [],
    messages: [],
    socketMessages: [],
    mediaKeys: [],
    errors: [],
    patched: {},
  });

  function safe(label, fn) {
    try {
      fn();
    } catch (e) {
      try { G.errors.push(label + ': ' + (e && e.message ? e.message : e)); } catch (_) {}
    }
  }

  function record(kind, data) {
    try {
      G[kind].push(data);
      if (G[kind].length > 5000) G[kind].splice(0, G[kind].length - 5000);
    } catch (e) {}
  }

  /* ------------------------------------------------------------------ *
   * 1. Closed shadow roots
   * ------------------------------------------------------------------ */
  safe('attachShadow', function () {
    var orig = Element.prototype.attachShadow;
    if (!orig || orig.__mf) return;
    var patched = function (init) {
      var root = orig.call(this, init);
      try {
        G.closedRoots.push({
          host: this,
          root: root,
          mode: (init && init.mode) || 'closed',
        });
      } catch (e) {}
      return root;
    };
    try { Object.defineProperty(patched, 'name', { value: orig.name }); } catch (e) {}
    patched.__mf = true;
    Element.prototype.attachShadow = patched;
  });

  /* ------------------------------------------------------------------ *
   * 2. Media src property setters
   * ------------------------------------------------------------------ */
  function hookSetter(proto, prop, tag) {
    safe('setter:' + tag, function () {
      if (!proto) return;
      var d = Object.getOwnPropertyDescriptor(proto, prop);
      if (!d || !d.set) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: function () {
          return d.get ? d.get.call(this) : this.getAttribute(prop);
        },
        set: function (v) {
          try { record('setterUrls', { tag: tag, value: String(v), src: location.href }); } catch (e) {}
          return d.set.call(this, v);
        },
      });
    });
  }

  hookSetter(window.HTMLMediaElement && HTMLMediaElement.prototype, 'src', 'media');
  hookSetter(window.HTMLSourceElement && HTMLSourceElement.prototype, 'src', 'source');
  hookSetter(window.HTMLTrackElement && HTMLTrackElement.prototype, 'src', 'track');

  /* setAttribute('src', ...) - the DOM-based equivalent */
  safe('setAttribute', function () {
    var orig = Element.prototype.setAttribute;
    if (!orig || orig.__mf) return;
    var patched = function (name, value) {
      try {
        var n = String(name).toLowerCase();
        if (typeof value === 'string' && value && value.length > 3) {
          var mediaish = /(^src$|^data-src$|^srcset$|^data-.*(src|source|url|file|media|video|hls|m3u8|mp4|stream|manifest|embed|playlist|player)$)/i.test(n);
          var mentionsMedia = /\.(m3u8|mpd|mp4|m4v|webm|mov|m4a|mp3|aac)(\?|#|$)/i.test(value);
          if (mediaish || mentionsMedia) {
            record('attrUrls', { tag: (this.tagName || '').toLowerCase(), attr: n, value: value, src: location.href });
          }
        }
      } catch (e) {}
      return orig.call(this, name, value);
    };
    patched.__mf = true;
    Element.prototype.setAttribute = patched;
  });

  /* ------------------------------------------------------------------ *
   * 3. fetch / XHR
   * ------------------------------------------------------------------ */
  safe('fetch', function () {
    var orig = window.fetch;
    if (!orig || orig.__mf) return;
    var patched = function (input, init) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url);
        if (u) record('fetchUrls', { url: u, method: (init && init.method) || 'GET', src: location.href });
      } catch (e) {}
      return orig.apply(this, arguments);
    };
    patched.__mf = true;
    window.fetch = patched;
  });

  safe('xhr', function () {
    var orig = XMLHttpRequest.prototype.open;
    if (!orig || orig.__mf) return;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { record('xhrUrls', { url: String(url), method: String(method), src: location.href }); } catch (e) {}
      return orig.apply(this, arguments);
    };
  });

  /* ------------------------------------------------------------------ *
   * 4. MediaSource + blob URLs
   * ------------------------------------------------------------------ */
  safe('addSourceBuffer', function () {
    if (!window.MediaSource) return;
    var orig = MediaSource.prototype.addSourceBuffer;
    if (!orig || orig.__mf) return;
    MediaSource.prototype.addSourceBuffer = function (mime) {
      try { record('sourceBuffers', { mime: String(mime), src: location.href }); } catch (e) {}
      return orig.apply(this, arguments);
    };
  });

  safe('createObjectURL', function () {
    var orig = URL.createObjectURL;
    if (!orig || orig.__mf) return;
    URL.createObjectURL = function (obj) {
      var u = orig.apply(this, arguments);
      try {
        var last = G.sourceBuffers[G.sourceBuffers.length - 1];
        if (last) G.blobSources[u] = last.mime;
      } catch (e) {}
      return u;
    };
  });

  /* ------------------------------------------------------------------ *
   * 4b. postMessage / WebSocket / EventSource
   *
   * A growing number of sites never put the stream URL in the DOM: the
   * player receives it over `postMessage`, a websocket, or an SSE stream.
   * Those channels are the *only* place the URL exists, so they are worth
   * hooking.
   * ------------------------------------------------------------------ */
  safe('postMessage', function () {
    window.addEventListener('message', function (ev) {
      try {
        var data = ev.data;
        if (data == null) return;
        if (typeof data === 'string') {
          if (data.length > 4000) data = data.slice(0, 4000);
          record('messages', { data: data, origin: ev.origin || '', src: location.href });
          return;
        }
        if (typeof data === 'object') {
          var text;
          try { text = JSON.stringify(data); } catch (e) { text = ''; }
          if (text && text.length > 8000) text = text.slice(0, 8000);
          if (text) record('messages', { data: text, origin: ev.origin || '', src: location.href });
        }
      } catch (e) {}
    }, false);
  });

  safe('websocket', function () {
    if (!window.WebSocket) return;
    var Orig = window.WebSocket;
    function Patched(url, protocols) {
      var ws = protocols === undefined ? new Orig(url) : new Orig(url, protocols);
      try {
        ws.addEventListener('message', function (ev) {
          try {
            var text = typeof ev.data === 'string' ? ev.data : '';
            if (!text && ev.data && typeof ev.data === 'object') {
              try { text = JSON.stringify(ev.data); } catch (e) {}
            }
            if (text) {
              if (text.length > 8000) text = text.slice(0, 8000);
              record('socketMessages', { data: text, url: String(url), src: location.href });
            }
          } catch (e) {}
        });
      } catch (e) {}
      return ws;
    }
    Patched.prototype = Orig.prototype;
    try { Patched.CONNECTING = Orig.CONNECTING; Patched.OPEN = Orig.OPEN; Patched.CLOSING = Orig.CLOSING; Patched.CLOSED = Orig.CLOSED; } catch (e) {}
    window.WebSocket = Patched;
  });

  safe('eventsource', function () {
    if (!window.EventSource) return;
    var Orig = window.EventSource;
    function Patched(url, config) {
      var es = config === undefined ? new Orig(url) : new Orig(url, config);
      try {
        es.addEventListener('message', function (ev) {
          try {
            var text = typeof ev.data === 'string' ? ev.data : '';
            if (text) {
              if (text.length > 8000) text = text.slice(0, 8000);
              record('socketMessages', { data: text, url: String(url), src: location.href });
            }
          } catch (e) {}
        });
      } catch (e) {}
      return es;
    }
    Patched.prototype = Orig.prototype;
    window.EventSource = Patched;
  });

  /* ------------------------------------------------------------------ *
   * 4c. DRM keys - an encrypted stream still needs its licence/keys
   * ------------------------------------------------------------------ */
  safe('mediaKeys', function () {
    if (!window.MediaKeySystem) return;
    var orig = MediaKeySystem.prototype.createMediaKeys;
    if (!orig || orig.__mf) return;
    MediaKeySystem.prototype.createMediaKeys = function (keySystem) {
      try { record('mediaKeys', { keySystem: String(keySystem), src: location.href }); } catch (e) {}
      return orig.apply(this, arguments);
    };
  });

  /* ------------------------------------------------------------------ *
   * 5. Generic player engines
   * ------------------------------------------------------------------ */
  function serialize(value) {
    if (value == null) return null;
    var t = typeof value;
    if (t === 'string' || t === 'number' || t === 'boolean') return value;
    if (t === 'function') return '[function ' + (value.name || 'anonymous') + ']';
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length && i < 40; i++) arr.push(serialize(value[i]));
      return arr;
    }
    if (t === 'object') {
      var out = {};
      var keys;
      try { keys = Object.keys(value); } catch (e) { return null; }
      for (var j = 0; j < keys.length && j < 40; j++) {
        var k = keys[j];
        try {
          var v = value[k];
          if (typeof v === 'function') continue;
          out[k] = serialize(v);
        } catch (e2) {}
      }
      return out;
    }
    return null;
  }

  function recordCall(engine, method, args) {
    try {
      var clean = [];
      for (var i = 0; i < args.length && i < 8; i++) clean.push(serialize(args[i]));
      record('playerCalls', { engine: engine, method: method, args: clean, src: location.href });
    } catch (e) {}
  }

  function patchProto(engine, cls, methods) {
    if (!cls || !cls.prototype) return;
    for (var i = 0; i < methods.length; i++) {
      var name = methods[i];
      try {
        var d = Object.getOwnPropertyDescriptor(cls.prototype, name);
        if (!d || typeof d.value !== 'function' || d.value.__mf) continue;
        var orig = d.value;
        var patched = function () {
          recordCall(engine, name, Array.prototype.slice.call(arguments));
          return orig.apply(this, arguments);
        };
        try { Object.defineProperty(patched, 'name', { value: name }); } catch (e) {}
        patched.__mf = true;
        Object.defineProperty(cls.prototype, name, {
          configurable: true,
          writable: true,
          enumerable: d.enumerable,
          value: patched,
        });
      } catch (e) {}
    }
  }

  function patchInstance(engine, obj, methods) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
    for (var i = 0; i < methods.length; i++) {
      var name = methods[i];
      try {
        if (typeof obj[name] !== 'function') continue;
        var orig = obj[name];
        if (orig.__mf) continue;
        var patched = function () {
          recordCall(engine, name, Array.prototype.slice.call(arguments));
          return orig.apply(this, arguments);
        };
        try { Object.defineProperty(patched, 'name', { value: name }); } catch (e) {}
        patched.__mf = true;
        obj[name] = patched;
      } catch (e) {}
    }
  }

  /* Engine catalogue.  `path` is a dotted path inside the global object. */
  var ENGINES = [
    { path: 'Hls', methods: ['loadSource'] },
    { path: 'Hls.default', methods: ['loadSource'] },
    { path: 'ShakaPlayer', methods: ['load'] },
    { path: 'Plyr', methods: ['load'] },
    { path: 'Clarity', methods: ['load'] },
    { path: 'KalturaPlayer', methods: ['setup', 'load'] },
    { path: 'dashjs.MediaPlayer', methods: ['setSource', 'attachSource'] },
    { path: 'dashjs', methods: [] },
    { path: 'Clappr.Player', methods: ['load'] },
    { path: 'Wistia.Player', methods: ['load'] },
    { path: 'Cuepoint', methods: [] },
  ];

  /* Factory-style engines return a player object we can patch directly. */
  var FACTORIES = [
    { path: 'jwplayer', methods: ['setup', 'load', 'setPlaylist'] },
    { path: 'videojs', methods: ['src'] },
    { path: 'OO.Player', methods: ['setVideoUrl', 'setContent'] },
    { path: 'brightcove', methods: ['createPlayer'] },
    { path: 'vidyard', methods: [] },
    { path: 'Streamable', methods: [] },
  ];

  function resolvePath(root, path) {
    var parts = path.split('.');
    var cur = root;
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return null;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function engineLabel(path) {
    return path.replace(/\./g, ':');
  }

  function patchEngine(spec) {
    var label = engineLabel(spec.path);
    var target = resolvePath(window, spec.path);
    if (!target) return false;
    if (G.patched[label]) return true;

    if (typeof target === 'function') {
      if (target.prototype) patchProto(label, target, spec.methods || []);
      // Factory engines: wrap the function so returned players get patched.
      if ((spec.methods || []).length) {
        try {
          var orig = target;
          if (!orig.__mf) {
            var wrapper = function () {
              recordCall(label, 'call', Array.prototype.slice.call(arguments));
              var result = orig.apply(this, arguments);
              try { patchInstance(label, result, spec.methods || []); } catch (e) {}
              try {
                if (result && result.player && (spec.methods || []).length) {
                  patchInstance(label, result.player, spec.methods || []);
                }
              } catch (e2) {}
              return result;
            };
            try {
              Object.setPrototypeOf(wrapper, orig);
              Object.getOwnPropertyNames(orig).forEach(function (k) {
                if (k === 'prototype' || k === 'length' || k === 'name' || k === 'caller' || k === 'arguments') return;
                try { Object.defineProperty(wrapper, k, Object.getOwnPropertyDescriptor(orig, k)); } catch (e) {}
              });
              wrapper.__mf = true;
              var parent = window;
              var parts = spec.path.split('.');
              for (var i = 0; i < parts.length - 1; i++) parent = parent[parts[i]];
              parent[parts[parts.length - 1]] = wrapper;
            } catch (e3) {}
          }
        } catch (e4) {}
      }
    }
    G.patched[label] = true;
    return true;
  }

  /* Poll because many UMD bundles assign `window.X = {}` and fill it in later,
   * which means a one-shot setter would see the wrong object. */
  function watchEngines() {
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      try {
        for (var i = 0; i < ENGINES.length; i++) patchEngine(ENGINES[i]);
        for (var j = 0; j < FACTORIES.length; j++) patchEngine(FACTORIES[j]);
      } catch (e) {}
      if (tries > 600) clearInterval(timer); // ~30s
    }, 50);
    try { window.addEventListener('unload', function () { clearInterval(timer); }); } catch (e) {}
  }

  safe('watchEngines', watchEngines);
})();
