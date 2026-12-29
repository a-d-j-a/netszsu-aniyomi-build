/* mediafinder :: on-demand DOM probe
 *
 * Loaded alongside inject.js in every frame.  Exposes:
 *
 *   __mfCollectMedia()   -> every media-ish URL we can find in the DOM,
 *                           shadow roots (open AND closed), srcdoc, inline
 *                           scripts, JSON-LD, meta tags, player state and the
 *                           resource timeline.
 *   __mfSearchProbe(q)   -> discovers the site's search box and the result
 *                           list, without any site-specific selector.
 *   __mfFocusSearch(i)   -> focus/type helpers for inputs that live inside
 *                           closed shadow roots (where CSS selectors fail).
 *
 * Everything degrades gracefully: a missing API simply yields no data.
 */
(function () {
  'use strict';

  if (window.__mf_probe_installed) return;
  window.__mf_probe_installed = true;

  var G = window.__mf || (window.__mf = { closedRoots: [], playerCalls: [], attrUrls: [], setterUrls: [], fetchUrls: [], xhrUrls: [], sourceBuffers: [], blobSources: {}, errors: [] });
  if (typeof G.__mfSeq !== 'number') G.__mfSeq = 0;

  /* Bump a sequence number whenever elements are added or removed.  The
   * element-scan cache uses it to notice that the page has changed without
   * having to re-walk the DOM on every single probe. */
  try {
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        if (records[i].type === 'childList') { G.__mfSeq++; return; }
      }
    });
    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
    });
  } catch (e) {}

  /* ------------------------------------------------------------------ *
   * Generic helpers
   * ------------------------------------------------------------------ */
  function clean(s) {
    if (!s) return '';
    var out = String(s).replace(/\s+/g, ' ').trim();
    /* Titles often end with a separator left over from a layout: "Nisekoi:",
     * "Nisekoi -", "Nisekoi |".  The separator is not part of the name. */
    out = out.replace(/[\s:·|\-–—_.,]+$/, '').trim();
    return out;
  }

  /* The text an element owns itself.
   *
   * "innerText" is the *visible* text, but reading it forces the browser
   * to recalculate the layout - and it drags in the text of every child.
   * The text nodes of the element itself are enough to recognise a label
   * like "Server 1", and they cost nothing. */
  function directText(el) {
    var out = '';
    try {
      var nodes = el.childNodes;
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (node.nodeType === 3) out += node.nodeValue;
        if (out.length > 120) break;
      }
    } catch (e) {}
    return clean(out);
  }

  function isVisible(el) {
    try {
      if (!el || el.nodeType !== 1) return false;
      if (el.hasAttribute('hidden')) return false;
      var cs = window.getComputedStyle(el);
      if (!cs) return true;
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      var rects = el.getClientRects();
      if (rects && rects.length) return true;
      // Elements with no layout box can still be meaningful (detached players).
      return false;
    } catch (e) {
      return false;
    }
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id) {
        var esc = (window.CSS && CSS.escape) ? CSS.escape(el.id) : el.id.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
        // getElementById is O(1); querySelectorAll('#id') is O(document).
        if (document.getElementById(el.id) === el) return '#' + esc;
      }
      var parts = [];
      var cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 10) {
        var part = cur.tagName.toLowerCase();
        if (cur.id) {
          var esc2 = (window.CSS && CSS.escape) ? CSS.escape(cur.id) : cur.id.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
          try {
            if (document.getElementById(cur.id) === cur) {
              parts.unshift('#' + esc2);
              break;
            }
          } catch (e) {}
        }
        var parent = cur.parentElement;
        if (parent) {
          var sibs = [];
          for (var i = 0; i < parent.children.length; i++) {
            if (parent.children[i].tagName === cur.tagName) sibs.push(parent.children[i]);
          }
          if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
        }
        parts.unshift(part);
        cur = parent;
        if (cur === document.body) { parts.unshift('body'); break; }
      }
      return parts.join(' > ');
    } catch (e) {
      return '';
    }
  }

  /* Collect every DOM root we can reach: document, open shadow roots, closed
   * shadow roots (captured by inject.js) and <template> fragments. */
  function collectRoots() {
    var roots = [];
    var seen = new Set();
    var stack = [document];
    try {
      if (G.closedRoots && G.closedRoots.length) {
        for (var i = 0; i < G.closedRoots.length; i++) {
          if (G.closedRoots[i] && G.closedRoots[i].root) stack.push(G.closedRoots[i].root);
        }
      }
    } catch (e) {}
    var guard = 0;
    while (stack.length && guard++ < 20000) {
      var r = stack.pop();
      if (!r || seen.has(r)) continue;
      seen.add(r);
      roots.push(r);
      var els = [];
      try { els = r.querySelectorAll('*'); } catch (e) { els = []; }
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        try {
          if (el.shadowRoot) stack.push(el.shadowRoot);
          if (el.tagName === 'TEMPLATE' && el.content) stack.push(el.content);
        } catch (e2) {}
      }
    }
    return roots;
  }

  function allElements() {
    return scan().els;
  }

  /* A short-lived cache of the element list.  Several probe functions run
   * back-to-back (input discovery, result ranking, media collection) and
   * each of them used to walk the whole document again.  The cache is
   * invalidated by a short TTL and by any DOM mutation we observe, so a
   * freshly rendered result list is never missed. */
  var _scanCache = { t: 0, els: [], roots: [], seq: -1 };

  function scan() {
    var now = Date.now();
    if (_scanCache.els.length && (now - _scanCache.t) < 400 && _scanCache.seq === G.__mfSeq) {
      return _scanCache;
    }
    var roots = collectRoots();
    var out = [];
    for (var i = 0; i < roots.length; i++) {
      try {
        var els = roots[i].querySelectorAll('*');
        for (var j = 0; j < els.length; j++) out.push(els[j]);
      } catch (e) {}
    }
    _scanCache = { t: now, els: out, roots: roots, seq: G.__mfSeq };
    return _scanCache;
  }

  /* Cheap text extraction.  `innerText` forces a synchronous layout, which
   * is by far the most expensive thing a DOM probe can do; `textContent`
   * gives the same information for our purposes at no cost. */
  function textOf(el) {
    if (!el) return '';
    try {
      var t = el.textContent;
      if (t && t.length) return clean(t);
    } catch (e) {}
    try {
      var i = el.innerText;
      if (i) return clean(i);
    } catch (e2) {}
    return '';
  }

  var MEDIA_URL_RE = /\.(m3u8|m3u|mpd|mp4|m4v|webm|mov|mkv|m4a|mp3|aac|flac|ogg|oga)(\?|#|$)/i;
  var MANIFEST_HINT_RE = /(m3u8|\.mpd\b|master\.m3u8|manifest)/i;
  var MEDIA_ATTR_RE = /^(src|data-src|data-url|data-file|data-source|data-video|data-video-url|data-media-url|data-hls|data-m3u8|data-mp4|data-stream|data-manifest|data-playlist|data-embed-url|data-player|content-url)$/i;
  var MEDIA_ELEMENTS = { video: 1, audio: 1, source: 1, track: 1, iframe: 1, embed: 1, object: 1 };
  /* A link that points at a player/watch page rather than at media itself. */
  var PLAYER_URL_RE = /(\/watch\/|\/watch\?|\/play\/|\/play\?|\/player\/|\/player\?|\/embed\/|\/video\/|\/stream\/|\/episodes?\b|\/ep[-_][0-9]|[?&](?:ep|episode|e)=|\/videos?\/(?:watch|play))/i;
  /* A link whose visible label is a playback action is a path to the
   * player whatever its href looks like (``/title/ep-1-ab12``, ``?id=9``).
   * The label rule is bounded to short texts so a paragraph that merely
   * mentions "watch" is never mined as a player link. */
  var PLAYER_TEXT_RE = /^\s*(watch|play|stream|watch now|play now|watch episode|play episode|episode\s*\d+|ep\s*\d+|start watching)\b/i;

  function looksMedia(value) {
    if (!value || typeof value !== 'string') return false;
    if (value.length > 2000) return false;
    if (MEDIA_URL_RE.test(value)) return true;
    if (/^blob:/i.test(value)) return false;
    if (MANIFEST_HINT_RE.test(value) && /^https?:/i.test(value)) return true;
    return false;
  }

  function absolutize(value) {
    if (!value) return '';
    value = String(value).trim();
    if (/^(https?:|blob:|data:|\/\/)/i.test(value)) {
      if (value.indexOf('//') === 0) return location.protocol + value;
      return value;
    }
    try { return new URL(value, document.baseURI || location.href).href; } catch (e) { return ''; }
  }

  /* ------------------------------------------------------------------ *
   * Player state (live inspection, generic engines only)
   * ------------------------------------------------------------------ */
  function playerState() {
    var out = [];

    try {
      if (window.videojs && typeof window.videojs.getPlayers === 'function') {
        var players = window.videojs.getPlayers() || {};
        for (var id in players) {
          var p = players[id];
          var rec = { engine: 'videojs', id: id };
          try { rec.currentSrc = p.currentSrc && p.currentSrc(); } catch (e) {}
          try { rec.src = p.src && p.src(); } catch (e) {}
          try { rec.sources = p.options_ && p.options_.sources; } catch (e) {}
          try { rec.tech = p.techName && p.techName(); } catch (e) {}
          out.push(rec);
        }
      }
    } catch (e) {}

    try {
      if (typeof window.jwplayer === 'function') {
        var api = window.jwplayer();
        if (api) {
          var jw = { engine: 'jwplayer' };
          try { var pl = api.getPlaylistItem && api.getPlaylistItem(); if (pl) { jw.sources = pl.sources; jw.title = pl.title; } } catch (e) {}
          try { var full = api.getPlaylist && api.getPlaylist(); if (full && full.length) jw.playlist = full; } catch (e) {}
          try { var ve = api.getVideoElement && api.getVideoElement(); if (ve) jw.currentSrc = ve.currentSrc; } catch (e) {}
          out.push(jw);
        }
      }
    } catch (e) {}

    try {
      var dash = window.dashjs;
      if (dash && dash.Media && dash.Media && dash.Media.Player) {
        out.push({ engine: 'dashjs', note: 'present' });
      }
    } catch (e) {}

    try {
      if (window.Hls || (window.Hls && window.Hls.default)) out.push({ engine: 'hls.js', note: 'present' });
    } catch (e) {}

    return out;
  }

  /* ------------------------------------------------------------------ *
   * Generic player sniffer
   *
   * Named engines are a losing game: every site bundles its own player or
   * a minified fork of one, so `window.Hls` is often absent while the
   * stream URL still sits in a global config object.
   *
   * Instead we walk the global scope looking for *shape*: any object that
   * carries a media-ish key (src / sources / playlist / manifest / hls /
   * file / playbackUrl ...) is a candidate, whatever it is called.
   * ------------------------------------------------------------------ */
  var SNIFF_KEYS = [
    'src', 'source', 'sources', 'url', 'file', 'playlist', 'manifest',
    'hls', 'media', 'stream', 'streamUrl', 'streamURL', 'playbackUrl',
    'playbackURL', 'contentUrl', 'contentURL', 'fileUrl', 'fileURL',
    'videoUrl', 'videoURL', 'srcUrl', 'srcURL', 'sourceUrl', 'sourceURL',
    'dash', 'mpd', 'm3u8', 'hlsUrl', 'hlsURL', 'videoSrc', 'mediaUrl',
  ];
  var SNIFF_SKIP = {
    'location': 1, 'window': 1, 'self': 1, 'top': 1, 'parent': 1,
    'frames': 1, 'document': 1, 'navigator': 1, 'screen': 1, 'history': 1,
    'localStorage': 1, 'sessionStorage': 1, 'caches': 1, 'indexedDB': 1,
    'performance': 1, 'console': 1, 'crypto': 1, 'fetch': 1, 'XMLHttpRequest': 1,
    '__mf': 1, '__mf_installed': 1,
  };

  function sniffValue(value, depth, out, seen) {
    if (!value || depth > 3 || out.length > 60) return;
    var t = typeof value;
    if (t === 'string') {
      var found = mineText(value, location.href);
      for (var i = 0; i < found.length; i++) out.push(found[i]);
      return;
    }
    if (t !== 'object') return;
    if (seen.indexOf(value) >= 0) return;
    seen.push(value);
    if (Array.isArray(value)) {
      for (var j = 0; j < value.length && j < 30; j++) sniffValue(value[j], depth + 1, out, seen);
      return;
    }
    var keys;
    try { keys = Object.keys(value); } catch (e) { return; }
    if (keys.length > 120) return;
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      var lower = key.toLowerCase();
      var interesting = false;
      for (var s = 0; s < SNIFF_KEYS.length; s++) {
        if (lower === SNIFF_KEYS[s].toLowerCase()) { interesting = true; break; }
      }
      if (!interesting) continue;
      try { sniffValue(value[key], depth + 1, out, seen); } catch (e) {}
    }
  }

  function sniffPlayers() {
    var out = [];
    var names;
    try { names = Object.getOwnPropertyNames(window); } catch (e) { return out; }
    var count = 0;
    for (var i = 0; i < names.length && count < 220; i++) {
      var name = names[i];
      if (name.length < 2 || SNIFF_SKIP[name] || name.indexOf('__mf') === 0) continue;
      if (/^(webkit|moz|ms|on|webkit)/i.test(name)) continue;
      var value;
      try { value = window[name]; } catch (e) { continue; }
      if (!value) continue;
      var t = typeof value;
      if (t !== 'object' && t !== 'function') continue;
      // A DOM node is never a config object.
      try { if (value instanceof Node) continue; } catch (e) {}
      // Cheap gate: the object must own at least one media-ish key.
      var hasKey = false;
      try {
        for (var k = 0; k < SNIFF_KEYS.length; k++) {
          if (name in value) { hasKey = true; break; }
        }
      } catch (e2) {}
      if (!hasKey) continue;
      var urls = [];
      try { sniffValue(value, 0, urls, []); } catch (e3) { continue; }
      if (!urls.length) continue;
      count++;
      for (var u = 0; u < urls.length; u++) {
        out.push({ url: urls[u], engine: 'global:' + name });
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Media collection
   * ------------------------------------------------------------------ */
  function collectMedia() {
    var result = {
      url: location.href,
      title: document.title || '',
      elements: [],
      videos: [],
      iframes: [],
      embeds: [],
      playerLinks: [],
      metas: [],
      jsonld: [],
      inline: [],
      players: [],
      calls: [],
      resources: [],
      shadow: { open: 0, closed: 0 },
      blobs: [],
      messages: [],
      sockets: [],
      sniffed: [],
    };

    var roots = collectRoots();
    for (var ri = 0; ri < roots.length; ri++) {
      if (ri > 0) result.shadow.open++;
    }
    try { result.shadow.closed = (G.closedRoots || []).length; } catch (e) {}

    var els = allElements();

    /* --- media elements & generic URL attributes ------------------- */
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var tag = (el.tagName || '').toLowerCase();

      if (tag === 'video' || tag === 'audio') {
        var v = { src: el.getAttribute('src') || '', currentSrc: el.currentSrc || '', poster: el.getAttribute('poster') || '', type: el.getAttribute('type') || '' };
        try { v.duration = isFinite(el.duration) ? el.duration : null; } catch (e) {}
        try { v.width = el.videoWidth || el.width || null; v.height = el.videoHeight || el.height || null; } catch (e) {}
        var sources = [];
        try {
          var ss = el.querySelectorAll('source');
          for (var s = 0; s < ss.length; s++) {
            sources.push({ src: ss[s].getAttribute('src') || '', type: ss[s].getAttribute('type') || '' });
          }
        } catch (e) {}
        v.sources = sources;
        result.videos.push(v);
      }

      if (tag === 'iframe') {
        /* The src property reflects attribute writes, but frameworks also
         * use lazy attributes and srcdoc - and an iframe can be navigated
         * through contentWindow without ever setting an attribute. */
        var fsrc = el.getAttribute('src') || '';
        try { if (!fsrc && el.src && !/^about:/i.test(el.src)) fsrc = el.src; } catch (e0) {}
        if (!fsrc) {
          var lazyAttrs = ['data-src', 'data-url', 'data-iframe', 'data-frame',
                           'data-embed', 'data-video', 'data-player', 'data-lazy-src'];
          for (var la = 0; la < lazyAttrs.length; la++) {
            var lv = el.getAttribute(lazyAttrs[la]);
            if (lv && looksMedia(lv) || (lv && /^https?:/i.test(lv))) { fsrc = lv; break; }
          }
        }
        var srcdoc = el.getAttribute('srcdoc') || '';
        if (!fsrc) {
          try {
            var win = el.contentWindow;
            var href = win && win.location && win.location.href;
            if (href && !/^(about:|about:blank)/i.test(href) && href !== location.href) fsrc = href;
          } catch (eCross) {}
        }
        result.iframes.push({ src: absolutize(fsrc), raw: fsrc, title: el.getAttribute('title') || '', id: el.id || '', name: el.getAttribute('name') || '' });
        if (srcdoc) {
          // srcdoc is an inline document: parse it and mine it for media.
          try {
            var doc = new DOMParser().parseFromString(srcdoc, 'text/html');
            var scripts = doc.querySelectorAll('script');
            for (var q = 0; q < scripts.length; q++) {
              var found = mineTextWithContext(scripts[q].textContent || '', doc.baseURI || location.href);
              for (var w = 0; w < found.length; w++) {
                result.inline.push({ url: found[w].url, source: 'srcdoc-script', tag: 'script' });
                result.elements.push({
                  url: found[w].url, tag: 'script', source: 'srcdoc-script',
                  origin: found[w].origin || '', referer: found[w].referer || '',
                });
              }
            }
            var tags = doc.querySelectorAll('video,audio,source,embed,object,iframe');
            for (var t = 0; t < tags.length; t++) {
              var ttag = tags[t].tagName.toLowerCase();
              var val = tags[t].getAttribute('src') || tags[t].getAttribute('data-src') || (ttag === 'object' ? tags[t].getAttribute('data') : '');
              if (val && looksMedia(val)) {
                result.elements.push({ url: absolutize(val), tag: ttag, attr: 'src', source: 'srcdoc' });
              }
            }
          } catch (e) {}
        }
      }

      if (tag === 'embed' || tag === 'object') {
        var esrc = el.getAttribute('src') || el.getAttribute('data') || '';
        result.embeds.push({ tag: tag, src: absolutize(esrc), raw: esrc, type: el.getAttribute('type') || '' });
      }

      /* Every attribute that looks like it carries a media URL.
       * Anchors are special: a link to a media file counts, a link to a
       * player page is recorded separately, and every other link is
       * ignored - otherwise navigation chrome floods the candidate list. */
      try {
        var attrs = el.attributes;
        for (var a = 0; a < attrs.length; a++) {
          var name = attrs[a].name;
          var value = attrs[a].value;
          if (!value || value.length < 4) continue;
          var valueIsMedia = looksMedia(value);
          var nameIsMedia = MEDIA_ATTR_RE.test(name);

          if (tag === 'a') {
            if (valueIsMedia) {
              result.elements.push({ url: absolutize(value), tag: tag, attr: name, source: 'dom-attr' });
            } else if (PLAYER_URL_RE.test(value)) {
              result.playerLinks.push({ url: absolutize(value), text: clean(el.textContent).slice(0, 200), tag: tag });
            } else if (name === 'href') {
              var linkText = clean(el.textContent || '');
              if (linkText.length <= 40 && PLAYER_TEXT_RE.test(linkText)) {
                result.playerLinks.push({ url: absolutize(value), text: linkText.slice(0, 200), tag: tag });
              } else if (/^(\d{1,4}|ep\s*\d{1,4}|episode\s*\d{1,4})$/i.test(linkText)) {
                /* Episode lists on many sites are bare numbers ("1", "2",
                   "EP 12") — no watch/play wording at all.  Record them
                   as player links; the pipeline guards against mistaking
                   pagination for episodes by count. */
                result.playerLinks.push({ url: absolutize(value), text: linkText.slice(0, 200), tag: tag });
              }
            }
            continue;
          }

          if (!valueIsMedia && !nameIsMedia) continue;
          if (!valueIsMedia && !MEDIA_ELEMENTS[tag] && tag !== 'meta' && tag !== 'link') continue;
          result.elements.push({ url: absolutize(value), tag: tag, attr: name, source: 'dom-attr' });
        }
      } catch (e) {}

      /* Episode buttons that carry their target in a data attribute
         instead of an href (SPA episode rails). */
      try {
        if (tag === 'button' || el.getAttribute('role') === 'button') {
          var btnText = clean(el.textContent || '');
          if (/^(\d{1,4}|ep\s*\d{1,4}|episode\s*\d{1,4})$/i.test(btnText)) {
            var target = el.getAttribute('data-url') || el.getAttribute('data-href') ||
              el.getAttribute('data-link') || el.getAttribute('data-src') || el.getAttribute('href') || '';
            if (target && target.length >= 4 && target.charAt(0) !== '#') {
              result.playerLinks.push({ url: absolutize(target), text: btnText.slice(0, 200), tag: tag });
            }
          }
        }
      } catch (e) {}
    }

    /* --- URLs captured by the JS hooks --------------------------- */
    function pushHooked(list, source) {
      if (!list) return;
      for (var i = 0; i < list.length; i++) {
        var item = list[i];
        var v = typeof item === 'string' ? item : item.value || item.url;
        if (!v) continue;
        if (!looksMedia(v)) continue;
        result.elements.push({ url: absolutize(v), tag: (item && item.tag) || '', attr: (item && item.attr) || '', source: source });
      }
    }
    pushHooked(G.attrUrls, 'hook-attr');
    pushHooked(G.setterUrls, 'hook-setter');
    pushHooked(G.fetchUrls, 'hook-fetch');
    pushHooked(G.xhrUrls, 'hook-xhr');

    /* --- player engine call log ---------------------------------- */
    try {
      var calls = G.playerCalls || [];
      for (var c = 0; c < calls.length; c++) {
        var call = calls[c];
        result.calls.push(call);
        var found = mineObject(call.args, location.href);
        for (var f = 0; f < found.length; f++) {
          result.elements.push({ url: found[f], tag: '', attr: call.engine + '.' + call.method, source: 'player-api' });
        }
      }
    } catch (e) {}

    /* --- meta tags ----------------------------------------------- */
    try {
      var metas = document.querySelectorAll('meta');
      for (var m = 0; m < metas.length; m++) {
        var key = metas[m].getAttribute('property') || metas[m].getAttribute('name') || metas[m].getAttribute('http-equiv') || '';
        var content = metas[m].getAttribute('content') || '';
        if (!key || !content) continue;
        var kl = key.toLowerCase();
        if (/video|audio|player|stream|media|embed|twitter:player|og:/.test(kl) || looksMedia(content)) {
          result.metas.push({ key: key, content: content, media: looksMedia(content) });
          if (looksMedia(content)) {
            result.elements.push({ url: absolutize(content), tag: 'meta', attr: key, source: 'meta' });
          }
        }
      }
    } catch (e) {}

    /* --- JSON-LD -------------------------------------------------- */
    try {
      var ldNodes = document.querySelectorAll('script[type="application/ld+json"]');
      for (var l = 0; l < ldNodes.length; l++) {
        var raw = ldNodes[l].textContent || '';
        var parsed = null;
        try { parsed = JSON.parse(raw); } catch (e2) {
          try { parsed = JSON.parse(raw.replace(/,\s*([}\]])/g, '$1')); } catch (e3) {}
        }
        if (!parsed) continue;
        var types = [];
        var urls = [];
        collectJsonLd(parsed, types, urls);
        result.jsonld.push({ types: types, urls: urls });
        for (var u = 0; u < urls.length; u++) {
          result.elements.push({ url: absolutize(urls[u]), tag: 'jsonld', attr: types.join(','), source: 'json-ld' });
        }
      }
    } catch (e) {}

    /* --- inline <script> mining ----------------------------------- */
    try {
      var scripts = document.querySelectorAll('script');
      for (var sc = 0; sc < scripts.length; sc++) {
        if (scripts[sc].src) continue;
        var text = scripts[sc].textContent || '';
        if (!text || text.length < 8) continue;
        var found = mineTextWithContext(text, document.baseURI || location.href);
        for (var g = 0; g < found.length; g++) {
          var item = found[g];
          result.inline.push({ url: item.url, source: 'inline-script', tag: 'script' });
          result.elements.push({
            url: item.url, tag: 'script', attr: '', source: 'inline-script',
            origin: item.origin || '', referer: item.referer || '',
          });
        }
      }
    } catch (e) {}

    /* --- resource timeline ---------------------------------------- */
    try {
      var res = performance.getEntriesByType('resource');
      for (var q = 0; q < res.length; q++) {
        var entry = res[q];
        result.resources.push({ url: entry.name, type: entry.initiatorType, size: entry.transferSize || entry.decodedBodySize || 0 });
        if (looksMedia(entry.name)) {
          result.elements.push({ url: entry.name, tag: '', attr: entry.initiatorType, source: 'resource-timeline' });
        }
      }
    } catch (e) {}

    /* --- blob sources --------------------------------------------- */
    try {
      var bs = G.sourceBuffers || [];
      for (var b = 0; b < bs.length; b++) result.blobs.push(bs[b]);
      var blobMap = G.blobSources || {};
      for (var k in blobMap) result.blobs.push({ blob: k, mime: blobMap[k] });
    } catch (e) {}

    /* --- postMessage / websocket payloads -------------------------- */
    try {
      var msgs = G.messages || [];
      for (var m2 = 0; m2 < msgs.length; m2++) {
        var msg = msgs[m2];
        var body = msg && (msg.data || msg.text || '');
        if (!body) continue;
        var murls = mineText(String(body), location.href);
        for (var m3 = 0; m3 < murls.length; m3++) {
          result.messages.push({ url: murls[m3], origin: msg.origin || '' });
          result.elements.push({ url: murls[m3], tag: '', attr: 'postMessage', source: 'post-message' });
        }
      }
      var socks = G.socketMessages || [];
      for (var s2 = 0; s2 < socks.length; s2++) {
        var sock = socks[s2];
        var sbody = sock && (sock.data || sock.text || '');
        if (!sbody) continue;
        var surls = mineText(String(sbody), location.href);
        for (var s3 = 0; s3 < surls.length; s3++) {
          result.sockets.push({ url: surls[s3], origin: sock.url || '' });
          result.elements.push({ url: surls[s3], tag: '', attr: 'socket', source: 'socket-message' });
        }
      }
    } catch (e) {}

    /* --- generic global-shape sniffer ------------------------------ */
    /* Only when nothing else found a stream: walking the global scope is
     * the most expensive probe we have, and it is pointless once a live
     * media URL is already in hand. */
    try {
      var alreadyFound = false;
      for (var pre = 0; pre < result.elements.length; pre++) {
        if (looksMedia(result.elements[pre].url)) { alreadyFound = true; break; }
      }
      if (!alreadyFound) {
        var sniffed = sniffPlayers();
        for (var n = 0; n < sniffed.length; n++) {
          result.sniffed.push(sniffed[n]);
          result.elements.push({ url: sniffed[n].url, tag: '', attr: sniffed[n].engine, source: 'sniffed-player' });
        }
      }
    } catch (e) {}

    result.players = playerState();

    /* De-duplicate while MERGING provenance: the same URL is often seen
     * through several channels and every sighting is useful evidence. */
    var byUrl = {};
    var order = [];
    for (var z = 0; z < result.elements.length; z++) {
      var it = result.elements[z];
      if (!it.url) continue;
      var existing = byUrl[it.url];
      if (!existing) {
        it.sources = it.source ? [it.source] : [];
        byUrl[it.url] = it;
        order.push(it.url);
      } else {
        if (it.source && existing.sources.indexOf(it.source) < 0) {
          existing.sources.push(it.source);
        }
        if (!existing.tag && it.tag) existing.tag = it.tag;
        if (!existing.attr && it.attr) existing.attr = it.attr;
      }
    }
    var dedup = [];
    for (var u2 = 0; u2 < order.length; u2++) dedup.push(byUrl[order[u2]]);
    result.elements = dedup;
    return result;
  }

  /* ------------------------------------------------------------------ *
   * JSON-LD walker
   * ------------------------------------------------------------------ */
  var LD_KEYS = ['contenturl', 'embedurl', 'url', 'src', 'file', 'streamurl', 'playbackurl', 'streamingurl', 'videourl', 'mediaurl', 'downloadurl', 'contenturl'];
  function collectJsonLd(node, types, urls, depth) {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) collectJsonLd(node[i], types, urls, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    var t = node['@type'];
    if (t) types.push(String(t));
    for (var key in node) {
      var value = node[key];
      if (typeof value === 'string') {
        if (LD_KEYS.indexOf(String(key).toLowerCase()) >= 0 || looksMedia(value)) {
          if (looksMedia(value) || LD_KEYS.indexOf(String(key).toLowerCase()) >= 0) urls.push(value);
        }
      } else if (value && typeof value === 'object') {
        collectJsonLd(value, types, urls, depth + 1);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * URL mining (inline scripts / player API arguments)
   * ------------------------------------------------------------------ */
  var MEDIA_EXT = '(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|m4a|mp3|aac|flac|ogg)';
  var ABS_RE = new RegExp('https?:\\/\\/[^\\s"\'`<>()\\[\\]]+?\\.' + MEDIA_EXT + '(?:\\?[^\\s"\'`<>()\\[\\]]*)?', 'gi');
  var PROTO_RE = new RegExp('\\/\\/[^\\s"\'`<>()\\[\\]]+?\\.' + MEDIA_EXT + '(?:\\?[^\\s"\'`<>()\\[\\]]*)?', 'gi');
  var REL_RE = new RegExp('["\'`]([^"\'`\\s]{4,400}\\.' + MEDIA_EXT + '(?:\\?[^"\'`\\s]*)?)["\'`]', 'gi');

  /* JSON-escaped URLs ("http:\/\/host\/x.m3u8") are extremely common in
   * inline scripts.  Normalise the escapes *before* matching, otherwise the
   * regex happily latches onto the tail of a broken URL. */
  function normalizeText(text) {
    return String(text)
      .replace(/\\\//g, '/')
      .replace(/\\u002[fF]/g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/\\u003[fF]/g, '?')
      .replace(/\\u003[dD]/g, '=')
      .replace(/\\u002[eE]/g, '=')
      .replace(/\\u003[aA]/g, ':')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'");
  }

  function mineText(text, base) {
    var out = [];
    if (!text) return out;
    var seen = {};
    var norm = normalizeText(text);
    var m;

    ABS_RE.lastIndex = 0;
    while ((m = ABS_RE.exec(norm)) !== null) {
      var abs = absolutize(m[0]);
      if (abs && !seen[abs]) { seen[abs] = true; out.push(abs); }
    }

    PROTO_RE.lastIndex = 0;
    while ((m = PROTO_RE.exec(norm)) !== null) {
      if (/^https?:/i.test(m[0])) continue;
      var abs2 = absolutize('https:' + m[0]);
      if (abs2 && !seen[abs2]) { seen[abs2] = true; out.push(abs2); }
    }

    REL_RE.lastIndex = 0;
    while ((m = REL_RE.exec(norm)) !== null) {
      var rel = m[1];
      var abs3;
      if (/^https?:/i.test(rel)) abs3 = rel;
      else if (/^\/\//.test(rel)) abs3 = 'https:' + rel;
      else abs3 = absolutize(rel);
      if (abs3 && !seen[abs3] && looksMedia(abs3)) { seen[abs3] = true; out.push(abs3); }
    }
    return out;
  }

  /* Find the request headers that a serialized payload *declares* next to
   * a media URL.
   *
   * Modern sites ship their provider configuration as JSON-ish data:
   *
   *   {"server":"x","headers":{"Origin":"https://strm.cx",
   *                             "Referer":"https://strm.cx/"},
   *    "streams":[{"url":"https://cdn/....m3u8"}]}
   *
   * The URL alone is useless: the CDN answers 403 unless those exact
   * headers are replayed.  Looking backwards from the URL for the nearest
   * declared Origin/Referer recovers them without knowing the schema. */
  var ORIGIN_RE = /["']?origin["']?\s*[:=]\s*["']([^"']{4,300})["']/i;
  var REFERER_RE = /["']?referer["']?\s*[:=]\s*["']([^"']{4,300})["']/i;

  function declaredContext(text, index) {
    var out = {};
    if (!text) return out;
    var start = Math.max(0, index - 900);
    var before = text.slice(start, index);
    var o = ORIGIN_RE.exec(before);
    if (o) out.origin = o[1];
    var r = REFERER_RE.exec(before);
    if (r) out.referer = r[1];
    // The declaration may also follow the URL inside the same object.
    if (!out.origin || !out.referer) {
      var after = text.slice(index, index + 500);
      if (!out.origin) {
        var o2 = ORIGIN_RE.exec(after);
        if (o2) out.origin = o2[1];
      }
      if (!out.referer) {
        var r2 = REFERER_RE.exec(after);
        if (r2) out.referer = r2[1];
      }
    }
    return out;
  }

  /* Like mineText, but keeps the declared request context for each URL. */
  function mineTextWithContext(text, base) {
    var out = [];
    if (!text) return out;
    var seen = {};
    var norm = normalizeText(text);
    var m;

    function push(raw, index) {
      var abs = absolutize(raw);
      if (!abs || seen[abs]) return;
      seen[abs] = true;
      var ctx = declaredContext(norm, index);
      ctx.url = abs;
      out.push(ctx);
    }

    ABS_RE.lastIndex = 0;
    while ((m = ABS_RE.exec(norm)) !== null) {
      if (/^https?:/i.test(m[0])) push(m[0], m.index);
    }
    PROTO_RE.lastIndex = 0;
    while ((m = PROTO_RE.exec(norm)) !== null) {
      if (/^https?:/i.test(m[0])) continue;
      push('https:' + m[0], m.index);
    }
    REL_RE.lastIndex = 0;
    while ((m = REL_RE.exec(norm)) !== null) {
      var rel = m[1];
      var raw = rel;
      if (/^\/\//.test(raw)) raw = 'https:' + raw;
      push(raw, m.index);
    }
    return out;
  }

  function mineObject(value, base, depth) {
    var out = [];
    if (!value || depth > 5) return out;
    if (typeof value === 'string') {
      var found = mineText(value, base);
      for (var i = 0; i < found.length; i++) out.push(found[i]);
      return out;
    }
    if (Array.isArray(value)) {
      for (var j = 0; j < value.length; j++) out = out.concat(mineObject(value[j], base, depth + 1));
      return out;
    }
    if (typeof value === 'object') {
      for (var k in value) {
        try { out = out.concat(mineObject(value[k], base, depth + 1)); } catch (e) {}
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * Search discovery
   * ------------------------------------------------------------------ */
  var SEARCH_WORDS = /(search|buscar|suche|suchen|recherch|cerca|ricerca|поиск|искать|搜索|搜尋|查找|检索|検索|검색|zoek|zoeken|s[öo]k|s[øo]g|hled|vyhled|szuk|ara|suche|cari|busca|pesquisa|atlaş|bul|qidir|temq|תח|搜索)/i;
  var INPUT_TYPES = ['input', 'textarea'];
  var INPUT_SELECTOR = 'input,textarea,[contenteditable=""],[contenteditable="true"],[role="searchbox"],[role="combobox"],[role="textbox"]';

  function scoreInput(el) {
    var score = 0;
    var reasons = [];
    var type = (el.getAttribute('type') || (el.tagName === 'INPUT' ? 'text' : '')).toLowerCase();
    var name = el.getAttribute('name') || '';
    var id = el.id || '';
    var ph = el.getAttribute('placeholder') || '';
    var aria = el.getAttribute('aria-label') || '';
    var role = (el.getAttribute('role') || '').toLowerCase();
    var cls = (el.getAttribute('class') || '');

    if (type === 'search') { score += 45; reasons.push('type=search'); }
    if (role === 'searchbox') { score += 38; reasons.push('role=searchbox'); }
    if (role === 'combobox') { score += 12; reasons.push('role=combobox'); }

    var blob = name + ' ' + id + ' ' + ph + ' ' + aria + ' ' + cls;
    if (SEARCH_WORDS.test(blob)) { score += 30; reasons.push('search-word'); }

    var lname = name.toLowerCase();
    var lid = id.toLowerCase();
    /* The parameter name is a strong hint about what the field expects. */
    var PARAM_NAMES = ['q', 'query', 's', 'keyword', 'keywords', 'term', 'terms',
                       'search', 'searchfield', 'search_query', 'searchquery', 'text'];
    if (PARAM_NAMES.indexOf(lname) >= 0) { score += 14; reasons.push('name:' + lname); }
    else if (PARAM_NAMES.indexOf(lid) >= 0) { score += 14; reasons.push('id:' + lid); }

    /* Fields that expect a URL/host are not the site's own search box. */
    if (/\b(url|website|site|address|domain|host|link)\b/i.test(ph)) {
      score -= 18; reasons.push('url-field');
    }
    if (/\b(url|website|site|address|domain|host|link)\b/i.test(name + ' ' + id)) {
      score -= 18; reasons.push('url-field');
    }
    if (type === 'url') { score -= 18; reasons.push('type=url'); }

    /* A terse placeholder ("Search") is typical of the primary search box. */
    if (ph && ph.length > 0 && ph.length <= 12) { score += 6; reasons.push('short-placeholder'); }

    var form = null;
    try { form = el.closest('form'); } catch (e) {}
    var formAction = form ? (form.getAttribute('action') || '') : '';
    if (form) {
      if (SEARCH_WORDS.test(formAction)) { score += 20; reasons.push('form-action'); }
      if (form.getAttribute('role') === 'search') { score += 18; reasons.push('form-role-search'); }
      if ((form.getAttribute('method') || 'get').toLowerCase() === 'get') score += 4;
      /* A search form that posts to another domain is usually a third-party
       * widget or a different section of the same site. */
      if (formAction) {
        try {
          var actionHost = new URL(formAction, location.href).hostname;
          var here = location.hostname;
          if (actionHost && here) {
            if (actionHost === here) { score += 14; reasons.push('same-origin-form'); }
            else if (!/google|bing|duckduckgo|yahoo|yandex|baidu|ecosia|brave/i.test(actionHost)) {
              score -= 28; reasons.push('cross-origin-form');
            }
          }
        } catch (e2) {}
      }
    }
    try {
      var scope = el.closest('[role="search"],nav[class*="search"],header[class*="search"],[class*="search"]');
      if (scope) { score += 12; reasons.push('search-scope'); }
    } catch (e2) {}

    if (!isVisible(el)) { score -= 200; reasons.push('hidden'); }
    else {
      score += 8; reasons.push('visible');
      try {
        var r = el.getBoundingClientRect();
        if (r.height >= 18 && r.height <= 90 && r.width >= 60) { score += 10; reasons.push('size'); }
        if (r.top < 260) { score += 6; reasons.push('top'); }
      } catch (e3) {}
    }

    if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'password'].indexOf(type) >= 0) {
      /* A <button role="combobox"> is a perfectly normal search trigger in
       * single-page apps, so it is not penalised like a junk input. */
      if (role !== 'combobox' && role !== 'searchbox') score -= 120;
      reasons.push('bad-type');
    }
    if (el.tagName === 'TEXTAREA') score -= 6;
    return { score: score, reasons: reasons, formAction: formAction };
  }

  /* ------------------------------------------------------------------ *
   * Search opener
   *
   * Some SPAs hide their search field behind an icon or a combobox button
   * that has to be pressed first.  Find such an opener and click it.
   * ------------------------------------------------------------------ */
  var OPENER_SELECTOR = 'button,[role="combobox"],[role="button"],[role="searchbox"],label,summary,a[class*="search" i],div[class*="search" i],span[class*="search" i],svg[class*="search" i],i[class*="search" i]';

  function findSearchOpener() {
    try {
      var roots = collectRoots();
      var best = null;
      for (var r = 0; r < roots.length; r++) {
        var els;
        try { els = roots[r].querySelectorAll(OPENER_SELECTOR); } catch (e) { continue; }
        for (var i = 0; i < els.length; i++) {
          var el = els[i];
          if (!isVisible(el)) continue;
          var text = clean(el.innerText || el.textContent);
          var aria = el.getAttribute('aria-label') || '';
          var title = el.getAttribute('title') || '';
          var id = el.id || '';
          var cls = (typeof el.className === 'string' ? el.className : '');
          var role = (el.getAttribute('role') || '').toLowerCase();
          var blob = aria + ' ' + title + ' ' + id + ' ' + cls;

          var score = 0;
          if (SEARCH_WORDS.test(blob)) score += 55;
          /* A label that says "search" is the strongest possible hint. */
          if (SEARCH_WORDS.test(aria + ' ' + title)) score += 30;
          /* A combobox is only a *search* trigger when its label says so -
           * plenty of sites use comboboxes for plain dropdowns. */
          if (role === 'combobox') score += 22;
          if (role === 'searchbox') score += 55;
          if (role === 'button') score += 12;
          if (/^\s*(search|find)\b/i.test(text)) score += 30;
          if (/^\s*(search|find)\s*$/i.test(text.trim())) score += 20;
          if (el.tagName === 'BUTTON') score += 15;
          if (el.tagName === 'SVG' || el.tagName === 'I') score += 10;
          /* An opener that already contains a text field is the field
           * itself, not a trigger. */
          try { if (el.querySelector('input,textarea')) score -= 40; } catch (e2) {}
          if (score < 45) continue;
          if (!best || score > best.score) {
            best = { score: score, el: el, text: text.slice(0, 60), tag: el.tagName };
          }
        }
      }
      return best;
    } catch (e) {
      return null;
    }
  }

  window.__mfFindSearchOpener = function () {
    var best = findSearchOpener();
    if (!best) return null;
    return { score: best.score, text: best.text, tag: best.tag, selector: cssPath(best.el) };
  };

  window.__mfClickSearchOpener = function () {
    try {
      var best = findSearchOpener();
      if (!best) return { clicked: false };
      try { best.el.scrollIntoView({ block: 'center' }); } catch (e) {}
      best.el.click();
      return { clicked: true, text: best.text, tag: best.tag, score: best.score };
    } catch (e) {
      return { clicked: false, error: String(e) };
    }
  };

  function tokenSet(text) {
    var out = {};
    var parts = String(text || '').toLowerCase().split(/[^a-z0-9]+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].length > 1) out[parts[i]] = true;
    }
    return out;
  }

  function overlap(a, b) {
    if (!a || !b) return 0;
    var inter = 0;
    for (var k in a) if (b[k]) inter++;
    return inter / Math.min(Object.keys(a).length, Object.keys(b).length);
  }

  function bestTitle(el) {
    try {
      var href = el.getAttribute('href') || '';
      var h = el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
      if (h && clean(h.textContent)) return clean(h.textContent).slice(0, 300);
      var th = el.querySelector('[class*="title" i]');
      if (th && clean(th.textContent)) return clean(th.textContent).slice(0, 300);
      var img = el.querySelector('img[alt]');
      if (img && clean(img.getAttribute('alt'))) return clean(img.getAttribute('alt')).slice(0, 300);
      var t = el.getAttribute('title');
      if (clean(t)) return clean(t).slice(0, 300);
      var aria = el.getAttribute('aria-label');
      if (clean(aria)) return clean(aria).slice(0, 300);
      var own = textOf(el);
      if (own) {
        own = trimToSlug(own, href);
        own = stripActionPrefix(own);
        /* A card whose entire text is a button label ("Watch now")
         * carries no title at all - the title is in the URL. */
        if (isActionLabel(own)) {
          var fromSlug = slugTitle(href);
          if (fromSlug) return fromSlug.slice(0, 300);
        }
        return own.slice(0, 300);
      }
      var fallback = slugTitle(href);
      if (fallback) return fallback.slice(0, 300);
    } catch (e) {}
    return '';
  }

  /* Text that is only a call to action, with no title behind it. */
  var ACTION_ONLY_RE = /^(?:watch now|play now|stream now|view now|read more|watch full|watch episode|play episode|watch online|watch free|play free|download now|free download|continue watching|watch|play|details?|episodes?|full)$/i;

  function isActionLabel(text) {
    try {
      return ACTION_ONLY_RE.test(String(text || '').trim());
    } catch (e) {
      return false;
    }
  }

  /* The last meaningful segment of a URL, as a readable title. */
  function slugTitle(href) {
    try {
      var path = String(href || '').split('?')[0].split('#')[0];
      var parts = path.split('/').filter(function (p) { return p.length; });
      if (!parts.length) return '';
      var last = parts[parts.length - 1].replace(/\.[a-z0-9]{1,5}$/i, '');
      return clean(last.replace(/[-_+]+/g, ' '));
    } catch (e) {
      return '';
    }
  }

  /* A card title often starts with the button that links to the item:
   * "Watch now A Record of a Mortal's Journey to Infinity".  Only
   * multi-word labels are stripped, so a title that merely starts with
   * "Watch" survives. */
  var ACTION_PREFIX_RE = /^(?:watch now|play now|stream now|view now|read more|watch full|watch episode|play episode|watch online|watch free|play free|download now|free download|continue watching)\b[\s:–-]*/i;

  function stripActionPrefix(text) {
    try {
      var m = ACTION_PREFIX_RE.exec(text || '');
      if (!m) return text;
      var rest = text.slice(m[0].length).trim();
      return rest.length >= 3 ? rest : text;
    } catch (e) {
      return text;
    }
  }

  /* The title of a card is often followed by badges: "Nisekoi OVA",
   * "Japanese", "english", "sub", a year, a resolution.  When the URL
   * slug is a *prefix* of the visible text, the part it covers is the
   * title and everything after it is metadata.
   *
   * This is a generic shape, not site knowledge: the slug and the visible
   * text agree, so one can be used to trim the other. */
  function trimToSlug(text, href) {
    try {
      var path = String(href || '').split('?')[0].split('#')[0];
      var parts = path.split('/');
      var slug = parts[parts.length - 1] || '';
      slug = slug.replace(/\.[a-z0-9]{1,5}$/i, '');
      var slugTokens = slug.toLowerCase().split(/[^a-z0-9]+/).filter(function (x) {
        return x.length > 0;
      });
      if (!slugTokens.length) return text;
      var words = text.split(/\s+/).filter(function (w) { return w.length; });
      if (words.length <= slugTokens.length) return text;
      for (var i = 0; i < slugTokens.length; i++) {
        var w = words[i].toLowerCase().replace(/[^a-z0-9]/g, '');
        if (w !== slugTokens[i]) return text;
      }
      return words.slice(0, slugTokens.length).join(' ');
    } catch (e) {
      return text;
    }
  }

  function snippetFor(el) {
    try {
      var own = textOf(el);
      var node = el;
      for (var i = 0; i < 3 && node && node.parentElement; i++) {
        var parent = node.parentElement;
        var text = textOf(parent);
        if (text.length > own.length + 15 && text.length < 1200) {
          var idx = text.indexOf(own);
          var start = idx >= 0 ? idx : 0;
          return text.slice(start, start + 320);
        }
        node = parent;
      }
    } catch (e) {}
    return '';
  }

  function thumbFor(el) {
    try {
      var img = el.querySelector('img[src],img[data-src],source[srcset]');
      if (img) return absolutize(img.getAttribute('src') || img.getAttribute('data-src') || (img.getAttribute('srcset') || '').split(' ')[0]);
      var node = el;
      for (var i = 0; i < 2 && node.parentElement; i++) {
        node = node.parentElement;
        var img2 = node.querySelector && node.querySelector('img[src],img[data-src]');
        if (img2) return absolutize(img2.getAttribute('src') || img2.getAttribute('data-src'));
      }
    } catch (e) {}
    return '';
  }

  function isNavLink(el) {
    try {
      if (el.closest('nav,[role="navigation"],[role="banner"],[role="contentinfo"],footer,header')) return true;
    } catch (e) {}
    return false;
  }

  function ancestors(el) {
    var out = [];
    var c = el.parentElement;
    while (c) { out.push(c); c = c.parentElement; }
    return out;
  }

  function searchProbe(query, light) {
    var qTokens = tokenSet(query);
    var els = allElements();
    var isLight = !!light;

    /* ---- inputs ---- */
    var inputs = [];
    var seenInputs = new Set();
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var tag = (el.tagName || '').toLowerCase();
      var role = (el.getAttribute('role') || '').toLowerCase();
      var editable = el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '';
      var isCandidate = INPUT_TYPES.indexOf(tag) >= 0 || role === 'searchbox' || role === 'combobox' || role === 'textbox' || editable;
      if (!isCandidate) continue;
      if (seenInputs.has(el)) continue;
      seenInputs.add(el);
      var sc = scoreInput(el);
      inputs.push({
        index: inputs.length,
        el: el,
        selector: cssPath(el),
        tag: tag,
        type: (el.getAttribute('type') || '').toLowerCase(),
        name: el.getAttribute('name') || '',
        id: el.id || '',
        placeholder: el.getAttribute('placeholder') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        role: role,
        score: sc.score,
        reasons: sc.reasons,
        visible: isVisible(el),
        formAction: sc.formAction,
        /* Only a real text field can receive the query.  A <button> is a
         * trigger that has to be pressed first. */
        typeable: INPUT_TYPES.indexOf(tag) >= 0 || editable,
      });
    }
    inputs.sort(function (a, b) { return b.score - a.score; });
    /* The helpers that type into the box address it by this index, so the
     * registry must follow the same ranking the engine saw.  A DOM-order
     * list would point at a filter field instead of the search box. */
    window.__mfInputRegistry = inputs.map(function (x) { return x.el; });

    /* ---- result anchors ---- */
    var anchors = [];
    var seenHref = {};
    for (var j = 0; j < els.length; j++) {
      var a = els[j];
      if ((a.tagName || '').toUpperCase() !== 'A') continue;
      var href = a.getAttribute('href');
      if (!href) continue;
      if (/^(javascript:|#|mailto:|tel:|sms:)/i.test(href)) continue;
      var abs = absolutize(href);
      if (!abs || abs.indexOf('http') !== 0) continue;
      if (seenHref[abs]) continue;
      var title = bestTitle(a);
      if (!title || title.length < 2) continue;
      if (isNavLink(a)) continue;
      seenHref[abs] = true;
      var aTokens = tokenSet(title);
      var sim = overlap(qTokens, aTokens);
      if (qTokens && Object.keys(qTokens).length) {
        var qt = clean(query).toLowerCase();
        if (qt.length > 3 && title.toLowerCase().indexOf(qt) >= 0) sim = Math.max(sim, 0.9);
      }
      anchors.push({ el: a, url: abs, title: title, sim: sim, order: anchors.length });
    }

    /* Clickable result cards that are not anchors (SPA grids render
       cards as divs with click handlers): an element qualifies when
       it looks clickable, its text matches the query, and it resolves
       to a URL (data-* navigation attribute, wrapping anchor, or a
       descendant anchor).  Same shape as anchor results downstream. */
    try {
      for (var cj = 0; cj < els.length; cj++) {
        var cel = els[cj];
        var ctag = (cel.tagName || '').toUpperCase();
        if (ctag === 'A' || ctag === 'INPUT' || ctag === 'TEXTAREA' || ctag === 'SELECT' || ctag === 'SCRIPT' || ctag === 'STYLE') continue;
        var ctitle = bestTitle(cel);
        if (!ctitle || ctitle.length < 2) continue;
        var cTokens = tokenSet(ctitle);
        var csim = overlap(qTokens, cTokens);
        if (qTokens && Object.keys(qTokens).length) {
          var cqt = clean(query).toLowerCase();
          if (cqt.length > 3 && ctitle.toLowerCase().indexOf(cqt) >= 0) csim = Math.max(csim, 0.9);
        }
        if (csim < 0.25) continue;
        var curl2 = cel.getAttribute('data-href') || cel.getAttribute('data-url') || cel.getAttribute('data-link') || cel.getAttribute('data-watch-url') || '';
        if (!curl2 && cel.closest) { var ca2 = cel.closest('a[href]'); if (ca2) curl2 = ca2.getAttribute('href') || ''; }
        if (!curl2 && cel.querySelector) { var da2 = cel.querySelector('a[href]'); if (da2) curl2 = da2.getAttribute('href') || ''; }
        if (!curl2 || /^(javascript:|#)/i.test(curl2)) continue;
        var cabs = absolutize(curl2);
        if (!cabs || cabs.indexOf('http') !== 0 || seenHref[cabs]) continue;
        var clickable = !!(cel.getAttribute('data-href') || cel.getAttribute('data-url') || cel.getAttribute('data-link') || cel.getAttribute('data-watch-url') || cel.getAttribute('onclick') || (cel.getAttribute('role') || '') === 'option');
        if (!clickable) {
          try { clickable = window.getComputedStyle(cel).cursor === 'pointer'; } catch (e2) { clickable = false; }
        }
        if (!clickable) continue;
        if (isNavLink(cel)) continue;
        seenHref[cabs] = true;
        anchors.push({ el: cel, url: cabs, title: ctitle, sim: csim, order: anchors.length });
      }
    } catch (e) {}

    /* pick the result container: deepest ancestor holding most query-matching links */
    var strong = anchors.filter(function (x) { return x.sim >= 0.25; });
    var container = null;
    if (strong.length) {
      var threshold = Math.max(1, Math.ceil(strong.length * 0.7));
      var anc = ancestors(strong[0].el);
      for (var k = 0; k < anc.length; k++) {
        var count = 0;
        for (var s = 0; s < strong.length; s++) {
          if (anc[k] === strong[s].el || anc[k].contains(strong[s].el)) count++;
        }
        if (count >= threshold) { container = anc[k]; break; }
      }
      if (!container) {
        var bestCount = 0;
        for (var k2 = 0; k2 < anc.length; k2++) {
          var c2 = 0;
          for (var s2 = 0; s2 < strong.length; s2++) {
            if (anc[k2] === strong[s2].el || anc[k2].contains(strong[s2].el)) c2++;
          }
          if (c2 > bestCount) { bestCount = c2; container = anc[k2]; }
        }
      }
    }

    var pool = anchors;
    if (container) {
      pool = anchors.filter(function (x) { return x.el === container || container.contains(x.el); });
    }
    if (!pool.length) pool = anchors.slice(0, 60);

    /* Only the strongest candidates are worth the expensive work: a snippet
     * needs the text of several ancestors and a thumbnail needs an image
     * lookup.  Everything else just gets a bare record. */
    var ranked = pool.slice().sort(function (x, y) { return y.sim - x.sim; });
    var rich = {};
    if (!isLight) {
      var richLimit = Math.min(ranked.length, 40);
      for (var r = 0; r < richLimit; r++) {
        rich[ranked[r].url] = true;
      }
    }

    var results = [];
    for (var p = 0; p < pool.length && results.length < 80; p++) {
      var item = pool[p];
      var entry = {
        url: item.url,
        title: item.title,
        snippet: '',
        thumbnail: '',
        position: results.length,
        sim: item.sim,
        selector: '',
      };
      if (!isLight && rich[item.url]) {
        entry.snippet = snippetFor(item.el);
        entry.thumbnail = thumbFor(item.el);
        entry.selector = cssPath(item.el);
      }
      results.push(entry);
    }

    return {
      url: location.href,
      title: document.title || '',
      inputs: inputs.map(function (x) {
        return {
          index: x.index, selector: x.selector, tag: x.tag, type: x.type, name: x.name,
          id: x.id, placeholder: x.placeholder, ariaLabel: x.ariaLabel, role: x.role,
          score: x.score, reasons: x.reasons, visible: x.visible, formAction: x.formAction,
          typeable: x.typeable,
        };
      }),
      results: results,
      container: container ? cssPath(container) : '',
      anchorCount: anchors.length,
      strongCount: strong.length,
      light: isLight,
    };
  }

  /* ------------------------------------------------------------------ *
   * Input helpers (needed when the search box hides in a closed shadow root)
   * ------------------------------------------------------------------ */
  window.__mfInputRegistry = window.__mfInputRegistry || [];

  /* Is this element a plausible search box? */
  function isInputCandidate(el) {
    var tag = (el.tagName || '').toLowerCase();
    var role = (el.getAttribute('role') || '').toLowerCase();
    return INPUT_TYPES.indexOf(tag) >= 0 || role === 'searchbox' || role === 'combobox' ||
           role === 'textbox' || el.getAttribute('contenteditable') === 'true' ||
           el.getAttribute('contenteditable') === '';
  }

  /* The input registry is ranked by score, exactly like the probe's
   * ``inputs`` list.  A single-page app may replace its search box when
   * the route changes, which leaves the stored element detached; when
   * that happens, re-discover the candidates and re-rank them so the
   * same index still names the same kind of box.
   *
   * A DOM-order list is *not* a substitute: filter fields, hidden
   * number inputs and login fields often come before the search box. */
  function currentInput(index) {
    try {
      var registry = window.__mfInputRegistry || [];
      var el = registry[index];
      if (el && el.isConnected) return el;
      var els = allElements();
      var seen = new Set();
      var found = [];
      for (var i = 0; i < els.length; i++) {
        var candidate = els[i];
        if (!isInputCandidate(candidate) || seen.has(candidate)) continue;
        seen.add(candidate);
        found.push(candidate);
      }
      found.sort(function (a, b) {
        return scoreInput(b).score - scoreInput(a).score;
      });
      window.__mfInputRegistry = found;
      return found[index] || null;
    } catch (e) {
      return null;
    }
  }

  window.__mfFocusSearch = function (index) {
    try {
      var el = currentInput(index);
      if (!el) return { ok: false };
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.select && typeof el.select === 'function') {
        try { el.select(); } catch (e) {}
      }
      return { ok: true, tag: el.tagName, type: el.getAttribute('type') || '' };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };

  /* The current value of a search input.  The engine uses it to find out
   * whether the text really landed in the box. */
  window.__mfSearchInput = function (index) {
    try {
      var el = currentInput(index);
      if (!el) return '';
      return el.value || '';
    } catch (e) {
      return '';
    }
  };

  window.__mfTypeSearch = function (index, text) {
    try {
      var el = currentInput(index);
      if (!el) return { ok: false };
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };

  window.__mfSubmitSearch = function (index) {
    try {
      var el = currentInput(index);
      if (!el) return { ok: false };
      var form = el.closest ? el.closest('form') : null;
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        return { ok: true, via: 'form' };
      }
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      return { ok: true, via: 'enter' };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };

  /* Keep the registry in sync with the probe.  ``searchProbe`` ranks the
   * inputs already, so no extra scanning is needed here. */
  var originalSearchProbe = searchProbe;
  window.__mfSearchProbe = searchProbe;

  /* A cheap poll used while waiting for results to appear: no snippets,
   * no thumbnails, no selectors - just the counts we need. */
  window.__mfSearchCount = function (query) {
    try {
      var data = originalSearchProbe(query, true);
      return {
        strongCount: data.strongCount,
        anchorCount: data.anchorCount,
        resultCount: data.results.length,
        inputCount: (data.inputs || []).length,
        url: data.url,
        light: true,
      };
    } catch (e) {
      return { strongCount: 0, anchorCount: 0, resultCount: 0, inputCount: 0, light: true };
    }
  };

  /* Is the search UI there yet?
   *
   * A single-page app serves its shell in a few hundred milliseconds and
   * renders the real header a second later.  Deciding "this site has no
   * search box" before the header exists is how the engine ends up
   * falling back to a search engine when the site had a perfectly good
   * search box all along.
   *
   * The answer has to cover both shapes: a text field, and a button that
   * opens one. */
  window.__mfSearchUiReady = function () {
    try {
      if (window.__mfSearchFieldReady()) return true;
      return !!findSearchOpener();
    } catch (e) {
      return false;
    }
  };

  /* Is a *text field* ready to receive the query? */
  window.__mfSearchFieldReady = function () {
    try {
      var data = originalSearchProbe('', true);
      var inputs = data.inputs || [];
      for (var i = 0; i < inputs.length; i++) {
        if (inputs[i].visible && inputs[i].typeable) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  };

  /* ------------------------------------------------------------------ *
   * Player trigger
   *
   * Plenty of sites hide the actual player behind a "Watch now" / "Play"
   * button - the page itself carries no media URL at all until that button
   * is pressed.  We look for the most convincing trigger and click it.
   * ------------------------------------------------------------------ */
  var TRIGGER_WORDS = /(\bwatch\b|\bplay\b|start\s*watching|watch\s*now|play\s*now|watch\s*episode|play\s*episode|▶|▶️|смотреть|voir|reproduzir|abspielen|assistir|ремотреть|再生|播放|观看)/i;
  var EXACT_TRIGGER = /^\s*(watch\s*now|play\s*now|watch|play|watch\s*episode|play\s*episode|start\s*watching|▶|▶️|смотреть|观看|播放)\s*$/i;
  var TRIGGER_SELECTOR = 'button,a,[role="button"],[onclick],[class*="watch" i],[class*="play" i],[id*="watch" i],[id*="play" i],[aria-label*="play" i],[aria-label*="watch" i]';

  /* Actions that look like "watch"/"play" but are not playback.
   *
   * Class names such as `watch-list-button` or `watchlist` make a
   * bookmark control look exactly like a player trigger, and clicking it
   * opens a dialog instead of starting the video.  The same is true for
   * "next episode", "share", "download" and friends. */
  /* "block" must not be a bare alternative: component frameworks put it in
   * the class of the real button itself (``v-btn--block``, ``btn-block``,
   * ``d-block``), which rejected the genuine "Watch Now" control on whole
   * families of sites.  Only the blocking-*user* action is negative. */
  var NEGATIVE_TRIGGER = /(watch[\s_-]*list|add\s*to\s*(list|queue|favou?rites?)|bookmark|favou?rite|my\s*list|playlist|next\s*(episode|ep\b)|prev(ious)?\s*(episode|ep\b)|season\s*\d|episode\s*\d|share|download|report|block\s+(user|channel|account)|subscribe|follow|like|comment|notification|settings?|profile|login|log\s*in|sign\s*(in|up)|register|history|save\b|queue|trailer|teaser|preview|skip\s*intro|skip\s*ad|skip)/i;

  function isNegativeTrigger(text, aria, title, id, cls) {
    var hay = [text || '', aria || '', title || '', id || '', cls || ''].join(' ');
    return NEGATIVE_TRIGGER.test(hay);
  }

  function pathAffinity(href) {
    /* How strongly does a link belong to the title of the current page?
     *
     * Sidebars repeat the same "Watch now" label for every related title.
     * The link that shares the page's own identifier is the intended one. */
    if (!href) return 0;
    var current = (location.pathname || '').split('/').filter(Boolean);
    var abs = absolutize(href) || '';
    var segs = abs.split('?')[0].split('#')[0].split('/').filter(Boolean);
    if (!current.length || !segs.length) return 0;
    var shared = 0;
    for (var i = 0; i < segs.length; i++) {
      if (current.indexOf(segs[i]) >= 0) shared++;
    }
    var bonus = shared * 14;
    if (current[current.length - 1] === segs[segs.length - 1]) bonus += 10;
    return bonus;
  }

  function findTriggerElement() {
    try {
      var roots = collectRoots();
      var scored = [];
      for (var r = 0; r < roots.length; r++) {
        var els;
        try { els = roots[r].querySelectorAll(TRIGGER_SELECTOR); } catch (e) { continue; }
        for (var i = 0; i < els.length; i++) {
          var el = els[i];

          /* The *visible* text of an element ("innerText") and the
           * visibility check both force the browser to recalculate the
           * layout.  On a page with hundreds of buttons that is seconds
           * of dead time.  So the score is computed from the layout-free
           * text ("textContent") and only the best handful are measured
           * for real. */
          var text = clean(el.textContent || '');
          var aria = el.getAttribute('aria-label') || '';
          var title = el.getAttribute('title') || '';
          var id = el.id || '';
          var cls = (typeof el.className === 'string' ? el.className : '');
          var score = 0;

          if (EXACT_TRIGGER.test(text)) score = 100;
          else if (TRIGGER_WORDS.test(text) && text.length < 40) score = 80;
          if (TRIGGER_WORDS.test(aria)) score = Math.max(score, 70);
          if (TRIGGER_WORDS.test(title)) score = Math.max(score, 60);
          if (/(^|[-_ ])(watch|play)([-_ ]|$)/i.test(id)) score = Math.max(score, 55);
          if (/(^|[-_ ])(watch|play)([-_ ]|$)/i.test(cls)) score = Math.max(score, 50);

          if (el.tagName === 'BUTTON' || (el.getAttribute('role') === 'button')) score += 15;
          var href = el.getAttribute('href') || '';
          if (el.tagName === 'A') {
            /* A plain navigation link is not a player trigger. */
            if (!EXACT_TRIGGER.test(text) && !/\/watch|\/play|\/video|\/embed/i.test(href)) score -= 25;
            /* ... but an explicit "Watch now" link *is* one, and it should
             * point at the title we are currently looking at. */
            if (EXACT_TRIGGER.test(text)) score += pathAffinity(href);
          }
          if (score < 45) continue;
          /* A bookmark / list / share control is never the player. */
          if (isNegativeTrigger(text, aria, title, id, cls)) continue;
          scored.push({ score: score, el: el, text: text, aria: aria,
                        title: title, id: id, cls: cls });
        }
      }
      if (!scored.length) return null;
      scored.sort(function (a, b) { return b.score - a.score; });
      /* Only the strongest candidates are measured for real. */
      for (var k = 0; k < scored.length && k < 8; k++) {
        var cand = scored[k];
        var el2 = cand.el;
        if (!isVisible(el2)) continue;
        try {
          if (el2.closest('nav,header,footer,[role="navigation"],[role="banner"],[role="contentinfo"]')) continue;
        } catch (e2) {}
        var visibleText = clean(el2.innerText || el2.textContent || '');
        if (isNegativeTrigger(visibleText, cand.aria, cand.title, cand.id, cand.cls)) continue;
        return { score: cand.score, el: el2, text: visibleText.slice(0, 80),
                 tag: el2.tagName };
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  window.__mfFindTrigger = function () {
    var best = findTriggerElement();
    if (!best) return null;
    return { score: best.score, text: best.text, tag: best.tag, selector: cssPath(best.el) };
  };

  window.__mfClickTrigger = function () {
    try {
      var best = findTriggerElement();
      if (!best) return { clicked: false };
      try { best.el.scrollIntoView({ block: 'center' }); } catch (e) {}
      best.el.click();
      return { clicked: true, text: best.text, tag: best.tag, score: best.score };
    } catch (e) {
      return { clicked: false, error: String(e) };
    }
  };

  /* Click *every* convincing trigger, not just the best one.
   *
   * Multi-stage players hide the real button behind a series of overlays
   * ("choose server" -> "play episode" -> the player itself).  Clicking only
   * the top-scoring element stops at the first stage. */
  window.__mfClickTriggers = function (limit) {
    var max = limit || 6;
    var roots = collectRoots();
    var found = [];
    var seen = new Set();
    for (var r = 0; r < roots.length; r++) {
      var els;
      try { els = roots[r].querySelectorAll(TRIGGER_SELECTOR); } catch (e) { continue; }
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (seen.has(el)) continue;
        if (!isVisible(el)) continue;
        try { if (el.closest('nav,header,footer,[role="navigation"],[role="banner"],[role="contentinfo"]')) continue; } catch (e2) {}
        var text = clean(el.innerText || el.textContent);
        var aria = el.getAttribute('aria-label') || '';
        var title = el.getAttribute('title') || '';
        var score = 0;
        if (EXACT_TRIGGER.test(text)) score = 100;
        else if (TRIGGER_WORDS.test(text) && text.length < 40) score = 80;
        if (TRIGGER_WORDS.test(aria)) score = Math.max(score, 70);
        if (TRIGGER_WORDS.test(title)) score = Math.max(score, 60);
        if (el.tagName === 'BUTTON' || (el.getAttribute('role') === 'button')) score += 15;
        if (score < 70) continue;
        if (isNegativeTrigger(text, aria, title, el.id || '',
                              (typeof el.className === 'string' ? el.className : ''))) continue;
        seen.add(el);
        found.push({ el: el, score: score, text: text.slice(0, 80) });
      }
    }
    found.sort(function (a, b) { return b.score - a.score; });
    var clicked = [];
    for (var c = 0; c < found.length && clicked.length < max; c++) {
      try {
        found[c].el.scrollIntoView({ block: 'center' });
      } catch (e3) {}
      try {
        found[c].el.click();
        clicked.push({ text: found[c].text, score: found[c].score });
      } catch (e4) {}
    }
    return { clicked: clicked.length, items: clicked };
  };

  /* Click the *primary* watch entry point.
   *
   * A details page usually links to its player with an explicit label
   * ("Watch Now", "Play episode", "Watch episode").  That link is the
   * intended path to the video, and following it beats guessing which
   * sidebar entry happens to be a player. */
  window.__mfClickPrimaryWatch = function () {
    try {
      var roots = collectRoots();
      var best = null;
      var order = 0;
      var currentSegments = (location.pathname || '').split('/').filter(Boolean);
      for (var r = 0; r < roots.length; r++) {
        var els;
        try { els = roots[r].querySelectorAll('a[href],button,[role="button"]'); } catch (e) { continue; }
        for (var i = 0; i < els.length; i++) {
          var el = els[i];
          order++;
          if (!isVisible(el)) continue;
          var text = clean(el.innerText || el.textContent);
          var aria = el.getAttribute('aria-label') || '';
          var label = text || aria;
          if (!label || label.length > 40) continue;
          if (!/^(watch|play|start watching|watch now|play now|watch episode|play episode|watch online|stream now|▶|смотреть|观看|播放)\b/i.test(label)) continue;
          var href = el.getAttribute('href') || '';
          var score = 0;
          if (/^watch\s*now$/i.test(label) || /^play\s*now$/i.test(label)) score = 100;
          else if (/^watch\b/i.test(label)) score = 90;
          else if (/^play\b/i.test(label)) score = 85;
          else score = 70;
          if (!href) score -= 10;
          /* Affinity: a link that belongs to the *same* title as the page
           * we are on is the intended one.  Sidebars repeat the same label
           * for every related title, and those must not win. */
          if (href) {
            var abs = absolutize(href);
            var segs = (abs || '').split('?')[0].split('#')[0].split('/').filter(Boolean);
            var shared = 0;
            for (var q = 0; q < segs.length; q++) {
              if (currentSegments.indexOf(segs[q]) >= 0) shared++;
            }
            score += shared * 14;
            if (currentSegments.length && currentSegments[currentSegments.length - 1] ===
                segs[segs.length - 1]) score += 10;
          }
          if (isNegativeTrigger(text, aria, '', el.id || '',
                                (typeof el.className === 'string' ? el.className : ''))) continue;
          if (!best || score > best.score) {
            best = { score: score, el: el, text: label.slice(0, 60), href: href, order: order };
          }
        }
      }
      if (!best) return { clicked: false };
      try { best.el.scrollIntoView({ block: 'center' }); } catch (e2) {}
      best.el.click();
      return { clicked: true, text: best.text, href: best.href, score: best.score };
    } catch (e3) {
      return { clicked: false, error: String(e3) };
    }
  };

  /* Click a link that points at a player/watch page.
   *
   * Some sites put the player behind an ordinary link ("Episode 1", "Server
   * 2") rather than a button.  The caller supplies the pattern so the same
   * helper works for "/watch/...", "?ep=", "server", ... */
  window.__mfClickWatchLinks = function (pattern, limit) {    var max = limit || 3;
    var re;
    try { re = new RegExp(pattern || '(watch|play|episode|ep[-_=0-9]|server|stream)', 'i'); } catch (e) { return { clicked: 0 }; }
    var roots = collectRoots();
    var hits = [];
    for (var r = 0; r < roots.length; r++) {
      var anchors;
      try { anchors = roots[r].querySelectorAll('a[href]'); } catch (e) { continue; }
      for (var i = 0; i < anchors.length && hits.length < 40; i++) {
        var a = anchors[i];
        var href = a.getAttribute('href') || '';
        if (!href) continue;
        var abs = absolutize(href);
        if (!abs) continue;
        var text = clean(a.textContent).slice(0, 80);
        /* Match the label as well as the URL: plenty of sites link the
         * player as ``/title/ep-1-ab12`` labelled "Watch Now", a shape
         * neither a ``/watch/`` check nor ``ep=`` catches. */
        var byLabel = text.length <= 40 && PLAYER_TEXT_RE.test(text);
        if (!byLabel && !re.test(abs)) continue;
        if (!isVisible(a)) continue;
        var score = 0;
        if (/^watch\s*now$|^play\s*now$/i.test(text)) score += 100;
        else if (/episode\s*1\b|ep[-_ ]?1\b/i.test(text)) score += 60;
        if (PLAYER_URL_RE.test(abs)) score += 20;
        score += pathAffinity(abs);
        hits.push({ el: a, url: abs, text: text, score: score });
      }
    }
    hits.sort(function (x, y) { return y.score - x.score; });
    var clicked = [];
    for (var c = 0; c < hits.length && clicked.length < max; c++) {
      try { hits[c].el.scrollIntoView({ block: 'center' }); } catch (e2) {}
      try {
        hits[c].el.click();
        clicked.push({ url: hits[c].url, text: hits[c].text });
      } catch (e3) {}
    }
    return { clicked: clicked.length, items: clicked };
  };

  /* ------------------------------------------------------------------ *
   * Source selectors
   *
   * A very common player UI shows a *list of servers* ("Server 1",
   * "Server 2", "360p", "1080p") and mounts the player only when one of
   * them is picked.  The list is often injected by an AJAX call and its
   * items carry token-ish data attributes rather than a URL.
   *
   * The selection is made generically, by *meaning* rather than by site:
   *   - the container is named like a server/source/host/quality list
   *   - the item carries a data attribute that names a source
   *   - the item sits in a short list (a server list, not an episode list)
   *   - the item points straight at a media file
   * ------------------------------------------------------------------ */
  var SOURCE_CONTAINER_RE = /(server|source|src|host|cdn|quality|mirror|provider|tracker|embed|player|stream|res|link)/i;
  var SOURCE_DATA_RE = /(server|source|link|cmid|media|embed|player|play|token|stream|host|quality|file|src|episode|ep)/i;

  function findSourceItems() {
    var roots = collectRoots();
    var found = [];
    var pending = [];
    var seen = new Set();
    /* The statistics of a list are asked for once per element in it, so
     * they are cached: "how many <li> are in this list" is the same
     * answer for every item of the list. */
    var listCache = new Map();

    function listInfo(list) {
      var cached = listCache.get(list);
      if (cached !== undefined) return cached;
      var items = 0;
      try { items = list.querySelectorAll('li').length; } catch (e4) {}
      var listName = (list.className || '') + ' ' + (list.id || '');
      var parent = list.parentElement;
      var pName = parent ? ((parent.className || '') + ' ' + (parent.id || '')) : '';
      var info = { items: items, name: listName, parentName: pName };
      listCache.set(list, info);
      return info;
    }

    for (var r = 0; r < roots.length; r++) {
      var els;
      try {
        els = roots[r].querySelectorAll(
          'li,a,button,span,div[data-link-id],div[data-server],div[data-source],' +
          '[data-server],[data-source],[data-cmid],[data-media-id],[data-media],[data-embed],' +
          '[data-stream],[data-player],[data-token],[data-file]'
        );
      } catch (e) { continue; }
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (seen.has(el)) continue;
        var score = 0;
        /* --- cheap signals first ------------------------------------ *
         * Reading the *visible* text of an element ("innerText") and
         * asking whether it is visible both force the browser to
         * recalculate the layout.  Doing that for every element of a
         * large page costs seconds - minutes on a heavy one.  So the
         * layout-free signals decide the score first, and the expensive
         * ones are only asked for the few elements that could really be
         * a source. */
        var href = el.getAttribute('href') || '';
        var valueIsMedia = looksMedia(href);
        if (href) {
          if (valueIsMedia) score += 70;
          else if (PLAYER_URL_RE.test(href)) score += 18;
          /* A link to a player *page* is a navigation, not an in-place
           * source choice - that is handled by the watch-link clicker. */
          if (PLAYER_URL_RE.test(href) && !valueIsMedia) score -= 30;
        }

        // 1. the list it belongs to
        var list = null;
        try { list = el.closest('ul,ol'); } catch (e3) {}
        if (list) {
          var info = listInfo(list);
          if (info.items >= 1 && info.items <= 16) score += 18;
          else if (info.items > 24) score -= 30; // an episode list, not a server list
          if (SOURCE_CONTAINER_RE.test(info.name)) score += 35;
          if (SOURCE_CONTAINER_RE.test(info.parentName)) score += 30;
        }

        // 2. the element's own data attributes
        var dataHit = '';
        try {
          var attrs = el.attributes;
          for (var a = 0; a < attrs.length; a++) {
            var name = attrs[a].name || '';
            if (name.indexOf('data-') !== 0) continue;
            if (SOURCE_DATA_RE.test(name)) {
              score += 35;
              dataHit = name;
              break;
            }
          }
        } catch (e5) {}

        // 3. its class / id
        var own = (el.className || '') + ' ' + (el.id || '');
        if (typeof own === 'string' && SOURCE_CONTAINER_RE.test(own)) score += 22;

        // 4. the text - the element's own text nodes only, so that a
        //    container never drags in the text of the whole page.
        var text = directText(el);
        if (text && text.length < 40 && /^(server|source|mirror|host|cdn|direct|default|auto|backup)/i.test(text)) score += 28;

        if (score < 45) continue;

        /* --- expensive checks, only for the real candidates ---------- *
         * They are deferred: the candidates are collected first, sorted
         * by score, and only the strongest ones are measured.  Asking the
         * browser for the visible text and the layout of every plausible
         * element is what used to make this step take ten seconds. */
        pending.push({
          el: el, score: score, text: text, href: href, data: dataHit,
          tag: (el.tagName || '').toLowerCase(),
          cls: (typeof el.className === 'string' ? el.className : '').slice(0, 60),
        });
      }
    }

    pending.sort(function (a, b) { return b.score - a.score; });
    var limit = Math.min(pending.length, 12);
    for (var p = 0; p < limit; p++) {
      var cand = pending[p];
      var el = cand.el;
      if (seen.has(el)) continue;
      if (!isVisible(el)) continue;
      // A big block is a container, not a choice.
      try {
        if (el.getBoundingClientRect().height > 160) continue;
      } catch (e2) {}
      // Navigation chrome and non-source controls are never the player.
      try {
        if (el.closest('nav,header,footer,[role="navigation"],[role="banner"],[role="contentinfo"]')) continue;
      } catch (e8) {}
      // Now that there is only one candidate, the *visible* text is
      // affordable and it is the one that matters for the negative
      // checks ("Trailer", "Preview", ...).
      var fullText = clean(el.innerText || el.textContent || '');
      if (isNegativeTrigger(fullText, '', '', el.id || '', cand.cls)) continue;
      seen.add(el);
      found.push({
        el: el, score: cand.score, text: fullText.slice(0, 60), href: cand.href,
        data: cand.data, tag: cand.tag, cls: cand.cls,
      });
    }

    found.sort(function (a, b) { return b.score - a.score; });
    return found;
  }

  window.__mfFindSourceItems = function () {
    return findSourceItems().map(function (f) {
      return { score: f.score, text: f.text, href: f.href, data: f.data, tag: f.tag, cls: f.cls };
    });
  };

  window.__mfClickSourceItems = function (limit) {
    var max = limit || 3;
    var found = findSourceItems();
    var chosen = [];
    for (var c2 = 0; c2 < found.length && chosen.length < max; c2++) {
      try { found[c2].el.scrollIntoView({ block: 'center' }); } catch (e6) {}
      try {
        found[c2].el.click();
        chosen.push({ text: found[c2].text, score: found[c2].score, href: found[c2].href });
      } catch (e7) {}
    }
    return { clicked: chosen.length, items: chosen };
  };

  /* Click a link by absolute URL, piercing shadow roots (open and closed). */
  window.__mfClickUrl = function (target) {
    try {
      var roots = collectRoots();
      var best = null;
      for (var i = 0; i < roots.length; i++) {
        var anchors;
        try { anchors = roots[i].querySelectorAll('a[href]'); } catch (e) { continue; }
        for (var j = 0; j < anchors.length; j++) {
          var a = anchors[j];
          var abs = absolutize(a.getAttribute('href'));
          if (!abs) continue;
          if (abs === target || abs.replace(/#.*$/, '') === String(target).replace(/#.*$/, '')) {
            if (!best || abs.length === target.length) best = a;
          }
        }
      }
      if (!best) return false;
      try { best.scrollIntoView({ block: 'center' }); } catch (e) {}
      best.click();
      return true;
    } catch (e) {
      return false;
    }
  };

  /* Scroll a specific URL into view without clicking (used for previews). */
  window.__mfFindUrl = function (target) {
    try {
      var roots = collectRoots();
      for (var i = 0; i < roots.length; i++) {
        var anchors;
        try { anchors = roots[i].querySelectorAll('a[href]'); } catch (e) { continue; }
        for (var j = 0; j < anchors.length; j++) {
          var abs = absolutize(anchors[j].getAttribute('href'));
          if (abs === target) return cssPath(anchors[j]);
        }
      }
    } catch (e) {}
    return '';
  };

  window.__mfCollectMedia = collectMedia;
})();
