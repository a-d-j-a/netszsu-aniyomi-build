/* netszsu app v2 — core: state, persistence, toasts, sheets, dialogs, helpers.
   UI-only build: the main MediaFinder folders are read via the local proxy
   (/backend) and never written to. */
(function () {
  'use strict';
  var KEY = 'netszsu-app2-state-v1';

  function epTotal(it) { return it.episodes || it.airedEpisodes || 1; }
  function defaults() {
    var now = Date.now();
    return {
      v: 3,
      profile: { name: 'Anime' },
      profiles: ['Anime', 'Movies'],
      profileData: { Anime: { contentMode: 'anime' }, Movies: { contentMode: 'live' } },
      accent: '#c3c9d1', theme: 'graphite', radius: 'soft', fullDark: false, desktopExpand: true,
      pureBlack: true, density: 'cozy', reduceMotion: false, hoverPreview: false,
      contentMode: 'anime', pinnedSite: '', defaultSpeed: 1, miniPlayer: true,
      quality: 'auto', subLang: 'any', audio: 'sub', audioLangPref: 'en',
      autoplayNext: true, autoplayCountdown: 8, rememberPos: true, gestures: true, dataSaver: false,
      subSize: 'm', subBg: 'solid', subColor: '#ffffff',
      lists: {
        favourites: [],
        watching: [],
        plan: [],
        completed: [],
        dropped: [],
        custom: []
      },
      ratings: {}, watchedEps: {},
      history: [],
      continue: [],
      downloads: [],
      downloadJobs: [],
      recentSearches: [],
      disabledSites: [],
      notifs: [],
      libSeg: 'lists', libList: 'favourites', libGrid: 'list', discGrid: 'grid',
      detailTab: {}, ui: { homeScroll: 0 }
    };
  }
  var state;
  try {
    var raw = localStorage.getItem(KEY);
    var parsed = raw ? JSON.parse(raw) : null;
    if (parsed && parsed.v < 3) {
      // v3: preview seeds removed — migrate prefs only, start data empty.
      state = defaults();
      ['theme', 'accent', 'contentMode', 'pinnedSite', 'quality', 'subLang', 'audio',
       'fullDark', 'pureBlack', 'radius', 'density', 'reduceMotion', 'desktopExpand',
       'defaultSpeed', 'autoplayNext', 'autoplayCountdown', 'rememberPos', 'gestures',
       'dataSaver', 'subSize', 'subBg', 'subColor', 'miniPlayer'].forEach(function (k) {
        if (parsed[k] !== undefined) state[k] = parsed[k];
      });
      if (parsed.profile && parsed.profile.name) {
        state.profile = parsed.profile;
        state.profiles = [parsed.profile.name];
      }
      save();
    } else {
      state = parsed ? Object.assign(defaults(), parsed) : defaults();
      if (!raw) save();
    }
  } catch (e) { state = defaults(); }
  /* Normalize lists: saved/imported states may be partial (missing keys).
     Without this, listAdd() pushes into a throwaway array and the add is lost. */
  window.normalizeLists = function () {
    var dl = { favourites: [], watching: [], plan: [], completed: [], dropped: [], custom: [] };
    if (!state.accent || state.accent === '#e9b44c') state.accent = '#c3c9d1';
    if (!state.lists || typeof state.lists !== 'object') state.lists = {};
    Object.keys(dl).forEach(function (k) {
      if (!Array.isArray(state.lists[k])) state.lists[k] = dl[k];
    });
    state.lists.custom.forEach(function (c) { if (c && !Array.isArray(c.items)) c.items = []; });
    if (typeof state.libList === 'string' && state.libList.indexOf('custom:') === 0 &&
        !state.lists.custom[Number(state.libList.slice(7))]) state.libList = 'favourites';
  };
  window.normalizeLists();
  /* Dedupe progress: CW one entry per show, history one per show+episode. */
  window.dedupeProgress = function () {
    function dedupe(arr, keyFn, cap) {
      var seen = {}, out = [];
      (arr || []).slice().sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); }).forEach(function (r) {
        if (!r || !r.item || !r.item.id) return;
        var k = keyFn(r);
        if (!seen[k]) { seen[k] = 1; out.push(r); }
      });
      return out.slice(0, cap);
    }
    state.continue = dedupe(state.continue, function (r) { return String(r.item.id); }, 24);
    state.history = dedupe(state.history, function (r) { return String(r.item.id) + ':' + r.ep; }, 60);
  };
  window.dedupeProgress();
  window.S = state;
  window.state = state;
  window.save = function () { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };

  /* Save a text file: via the Android shell bridge when present (WebView
     <a download> with blob URLs silently does nothing in the APK),
     otherwise a normal browser download. Returns true if handled. */
  window.saveTextDownload = function (filename, text) {
    var b = window.NetszsuShell;
    if (b && b.saveTextFile) {
      try {
        var bin = '';
        var bytes = new TextEncoder().encode(text);
        for (var i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        var msg = b.saveTextFile(filename, btoa(bin));
        if (msg) { toast(msg); return true; }
      } catch (e) { /* fall through to browser download */ }
    }
    var blob = new Blob([text], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    return false;
  };

  /* top loading bar (indeterminate) for catalog/engine work */
  window.setAppLoading = function (on) {
    var b = document.getElementById('loadbar');
    if (b) b.hidden = !on;
  };

  /* ---------- small helpers ---------- */
  window.$ = function (sel, root) { return (root || document).querySelector(sel); };
  window.$$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  window.esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  window.fmtDur = function (sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  };
  window.fmtClock = function (ts) {
    var d = new Date(ts), diff = Date.now() - ts, min = Math.floor(diff / 6e4);
    if (min < 1) return 'now';
    if (min < 60) return min + 'm ago';
    var hrs = Math.floor(min / 60);
    if (hrs < 24) return hrs + 'h ago';
    var days = Math.floor(hrs / 24);
    if (days < 7) return days + 'd ago';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };
  window.fmtNum = function (n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  };
  var SERVER_NAMES = ['Nebula', 'Cedar', 'Ember', 'Harbor', 'Violet', 'Onyx', 'Lumen', 'Drift', 'Moss', 'Aria', 'Fable', 'Quartz'];
  window.siteCodename = function (url) {
    var sites = (window.ENG && ENG.sites) || [];
    var i = sites.findIndex(function (s) { return s.url === url; });
    if (i < 0) return 'Server';
    return SERVER_NAMES[i % SERVER_NAMES.length] + ' ' + (Math.floor(i / SERVER_NAMES.length) + 1);
  };
  window.snap = function (it) {
    if (!it) return null;
    return {
      id: String(it.id), title: it.title || it.english || it.romaji || '',
      english: it.english || '', romaji: it.romaji || '', native: it.native || '', synonyms: it.synonyms || [],
      cover: it.cover || '', banner: it.banner || '', score: it.score || null, format: it.format || '',
      year: it.year || null, episodes: it.episodes || 0, airedEpisodes: it.airedEpisodes || 0,
      nextEpisode: it.nextEpisode || null, genres: it.genres || [], color: it.color || '',
      popularity: it.popularity || 0, status: it.status || '', description: it.description || '',
      season: it.season || '', cmId: it.cmId || '', tvId: it.tvId || '', link: it.link || '',
      episodesList: Array.isArray(it.episodesList) ? it.episodesList.slice(0, 400) : []
    };
  };
  window.epTotalOf = epTotal;
  var _userGestured = false;
  document.addEventListener('pointerdown', function () { _userGestured = true; }, { once: true, passive: true });
  window.vibrate = function (ms) { if (!_userGestured) return; try { if (navigator.vibrate) navigator.vibrate(ms || 8); } catch (e) {} };

  /* ---------- toast ---------- */
  var toastTimers = [];
  window.toast = function (msg, actionLabel, actionFn) {
    var root = $('#toast-root');
    var el = document.createElement('div');
    el.className = 'toast ripple';
    el.innerHTML = '<span>' + esc(msg) + '</span>' + (actionLabel ? '<button type="button">' + esc(actionLabel) + '</button>' : '');
    if (actionLabel) el.querySelector('button').onclick = function () { dismiss(); if (actionFn) actionFn(); };
    root.appendChild(el);
    var timer = setTimeout(dismiss, actionFn ? 5200 : 2600);
    toastTimers.push(timer);
    function dismiss() {
      clearTimeout(timer);
      el.classList.add('out');
      setTimeout(function () { el.remove(); }, 240);
    }
    return dismiss;
  };

  /* ---------- sheets ---------- */
  var sheetEl, sheetRoot, sheetBody, sheetTitle;
  function ensureSheetEls() {
    if (sheetRoot) return;
    sheetRoot = $('#sheet-root'); sheetEl = $('#sheet'); sheetBody = $('#sheet-body'); sheetTitle = $('#sheet-title');
    $('#sheet-close').onclick = closeSheet;
    $('#sheet-backdrop').onclick = closeSheet;
    var handle = $('#sheet-handle'), startY = 0, dy = 0, dragging = false;
    handle.addEventListener('pointerdown', function (e) { dragging = true; startY = e.clientY; dy = 0; handle.setPointerCapture(e.pointerId); });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      dy = Math.max(0, e.clientY - startY);
      sheetEl.style.transform = 'translateY(' + dy + 'px)';
      sheetEl.style.transition = 'none';
    });
    handle.addEventListener('pointerup', function () {
      dragging = false;
      sheetEl.style.transition = '';
      sheetEl.style.transform = '';
      if (dy > 110) closeSheet();
    });
  }
  window.openSheet = function (title, html) {
    ensureSheetEls();
    sheetTitle.textContent = title || '';
    sheetBody.innerHTML = html || '';
    sheetBody.scrollTop = 0;
    sheetRoot.hidden = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { sheetRoot.classList.add('open'); }); });
    return sheetBody;
  };
  window.closeSheet = function () {
    if (!sheetRoot) return;
    sheetRoot.classList.remove('open');
    var r = sheetRoot;
    setTimeout(function () { r.hidden = true; }, 300);
  };
  window.sheetOpen = function () { return sheetRoot && !sheetRoot.hidden; };

  /* selection sheet helper — returns promise of chosen value */
  window.pick = function (title, options) {
    /* options: [{label, sub?, value, checked?, icon?}] */
    return new Promise(function (resolve) {
      var html = '<div>' + options.map(function (o, i) {
        return '<button type="button" class="sheet-row ripple" data-pick="' + i + '">' +
          (o.icon ? '<span class="sr-icon">' + o.icon + '</span>' : '') +
          '<span class="sr-txt"><b>' + esc(o.label) + '</b>' + (o.sub ? '<small>' + esc(o.sub) + '</small>' : '') + '</span>' +
          (o.checked ? '<span class="sheet-check">✓</span><span class="radio-dot on"></span>' : '<span class="radio-dot"></span>') +
          '</button>';
      }).join('') + '</div>';
      var body = openSheet(title, html);
      body.querySelectorAll('[data-pick]').forEach(function (b) {
        b.onclick = function () { var v = options[Number(b.dataset.pick)].value; closeSheet(); resolve(v); };
      });
    });
  };

  /* ---------- dialog (confirm / prompt) ---------- */
  window.showDialog = function (opts) {
    /* {title,msg,input?,placeholder?,okLabel?,cancelLabel?,danger?} -> Promise<string|true|null> */
    return new Promise(function (resolve) {
      var root = $('#dialog-root');
      $('#dialog-title').textContent = opts.title || '';
      var msgEl = $('#dialog-msg');
      msgEl.textContent = opts.msg || '';
      msgEl.style.display = opts.msg ? '' : 'none';
      var wrap = $('#dialog-input-wrap'), input = $('#dialog-input');
      wrap.hidden = !opts.input;
      if (opts.input) { input.value = opts.value || ''; input.placeholder = opts.placeholder || ''; }
      var ok = $('#dialog-ok'), cancel = $('#dialog-cancel');
      ok.textContent = opts.okLabel || 'OK';
      ok.style.background = opts.danger ? 'var(--danger)' : '';
      ok.style.color = opts.danger ? '#fff' : '';
      cancel.style.display = opts.hideCancel ? 'none' : '';
      root.hidden = false;
      requestAnimationFrame(function () { requestAnimationFrame(function () { root.classList.add('open'); }); });
      if (opts.input) setTimeout(function () { input.focus(); input.select(); }, 120);
      function done(v) {
        root.classList.remove('open');
        ok.onclick = cancel.onclick = null;
        setTimeout(function () { root.hidden = true; }, 200);
        resolve(v);
      }
      ok.onclick = function () { done(opts.input ? input.value.trim() : true); };
      cancel.onclick = function () { done(null); };
      input.onkeydown = function (e) { if (e.key === 'Enter') done(input.value.trim()); if (e.key === 'Escape') done(null); };
    });
  };
  window.confirmDialog = function (title, msg, okLabel) {
    return showDialog({ title: title, msg: msg, okLabel: okLabel || 'Delete', danger: true }).then(function (v) { return !!v; });
  };

  /* ---------- lists model ---------- */
  var DEFAULT_LISTS = [
    { key: 'favourites', label: 'My List' },
    { key: 'watching', label: 'Watching' },
    { key: 'plan', label: 'Plan to Watch' },
    { key: 'completed', label: 'Completed' },
    { key: 'dropped', label: 'Dropped' }
  ];
  
  window.THEMES = [
    { key: 'graphite', label: 'Graphite', sub: 'Neutral grey for every day', accent: '#c3c9d1', sw: ['#101114', '#1b1c20', '#c3c9d1'] },
    { key: 'pure-black', label: 'True Black', sub: 'OLED pitch black', accent: '#d9dce1', sw: ['#000000', '#0b0b0c', '#d9dce1'] },
    { key: 'nord-frost', label: 'Slate', sub: 'Blue-grey, calm and flat', accent: '#93a7bd', sw: ['#14181f', '#252d3a', '#93a7bd'] },
    { key: 'denim', label: 'Denim', sub: 'Washed indigo grey', accent: '#8ea3c0', sw: ['#0b0e14', '#1b2334', '#8ea3c0'] },
    { key: 'emerald-mono', label: 'Forest', sub: 'Deep green, muted sage accent', accent: '#8fae94', sw: ['#08100b', '#1a3325', '#8fae94'] },
    { key: 'sage', label: 'Sage', sub: 'Pale green-grey, light', accent: '#67785f', sw: ['#eef0ea', '#dde3d2', '#67785f'] },
    { key: 'clay', label: 'Clay', sub: 'Warm taupe and brown-grey', accent: '#c4a189', sw: ['#120f0e', '#2a2220', '#c4a189'] },
    { key: 'ember', label: 'Warm Charcoal', sub: 'Soft warm browns', accent: '#b08968', sw: ['#100d0b', '#282220', '#b08968'] },
    { key: 'cinema', label: 'Cinema', sub: 'Black with a muted red accent', accent: '#c2504a', sw: ['#090808', '#1f1a1a', '#c2504a'] },
    { key: 'rose-ash', label: 'Plum', sub: 'Muted mauve grey', accent: '#b39bb5', sw: ['#0e0b0c', '#231c1f', '#b39bb5'] },
    { key: 'lagoon', label: 'Harbor', sub: 'Sea-grey teal, desaturated', accent: '#7fa8a0', sw: ['#081114', '#10282f', '#7fa8a0'] },
    { key: 'sandstone', label: 'Sandstone', sub: 'Warm off-white, light', accent: '#7d6f5c', sw: ['#f3efe8', '#e7e0d2', '#7d6f5c'] },
    { key: 'chalk-light', label: 'Paper', sub: 'Clean neutral light', accent: '#5b6b7c', sw: ['#f4f4f2', '#e9e9e6', '#5b6b7c'] }
  ];
  window.DEFAULT_LISTS = DEFAULT_LISTS;
  window.allListKeys = function () {
    var keys = DEFAULT_LISTS.map(function (l) { return { key: l.key, label: l.label, custom: false }; });
    (state.lists.custom || []).forEach(function (c, i) { keys.push({ key: 'custom:' + i, label: c.name, custom: true }); });
    return keys;
  };
  window.listItems = function (key) {
    if (!state.lists || typeof state.lists !== 'object') state.lists = { custom: [] };
    if (key && key.indexOf('custom:') === 0) {
      var c = (state.lists.custom || [])[Number(key.slice(7))];
      if (!c) return [];
      if (!Array.isArray(c.items)) c.items = [];
      return c.items;
    }
    if (!Array.isArray(state.lists[key])) state.lists[key] = [];
    return state.lists[key];
  };
  window.inList = function (key, id) { return listItems(key).some(function (i) { return String(i.id) === String(id); }); };
  window.listAdd = function (key, item) {
    var arr = listItems(key);
    if (!arr.some(function (i) { return String(i.id) === String(item.id); })) arr.push(snap(item));
    save();
  };
  window.listRemove = function (key, id) {
    var arr = listItems(key);
    for (var i = 0; i < arr.length; i++) if (String(arr[i].id) === String(id)) { var gone = arr.splice(i, 1)[0]; save(); return gone; }
    return null;
  };
  window.listsContaining = function (id) {
    return allListKeys().filter(function (l) { return inList(l.key, id); });
  };
  window.watchedSet = function (id) {
    var arr = (state.watchedEps || {})[String(id)] || [];
    var s = {}; arr.forEach(function (e) { s[e] = true; }); return s;
  };
  window.toggleWatched = function (id, ep) {
    state.watchedEps = state.watchedEps || {};
    var k = String(id);
    state.watchedEps[k] = state.watchedEps[k] || [];
    var arr = state.watchedEps[k], i = arr.indexOf(ep);
    if (i >= 0) arr.splice(i, 1); else arr.push(ep);
    save();
    return i < 0;
  };

  /* ---------- downloads (real engine jobs) ---------- */
  window.dlActiveCount = function () {
    return (state.downloadJobs || []).filter(function (d) { return d.status === 'downloading'; }).length;
  };
  function submitDownloadJob(item, ep) {
    var sitesAll = (window.ENG && ENG.sites) || [];
    var site = sitesAll.find(function (s) { return s.url === state.pinnedSite; }) || sitesAll[0];
    if (!site) { toast('No stream sites configured in the engine yet'); return null; }
    var title = item.english || item.title || '';
    var entry = {
      id: 'dljob-' + Date.now(), jobId: '', item: snap(item), ep: ep,
      siteUrl: site.url, status: 'downloading', progress: 0, note: '', ts: Date.now()
    };
    state.downloadJobs = state.downloadJobs || [];
    state.downloadJobs.unshift(entry);
    save();
    window.backendApi('/api/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        site: site.url, query: title + (ep > 1 ? ' episode ' + ep : ''),
        fast: true, episodes: false, download: true,
        audio_lang: state.audio === 'dub' ? 'dub' : ''
      })
    }).then(function (r) {
      if (r && r.job) entry.jobId = r.job;
      else { entry.status = 'failed'; entry.note = (r && r.busy) ? 'Server busy — try again' : 'Couldn’t start the download'; }
      save();
      if (window.onDownloadsChanged) onDownloadsChanged();
    }).catch(function () {
      entry.status = 'failed'; entry.note = 'Couldn’t reach the engine';
      save();
      if (window.onDownloadsChanged) onDownloadsChanged();
    });
    return entry;
  }
  window.addDownload = function (item, ep) {
    var ex = (state.downloadJobs || []).find(function (d) {
      return String(d.item.id) === String(item.id) && d.ep === ep && d.status === 'downloading';
    });
    if (ex) { toast('Episode ' + ep + ' is already downloading'); return ex; }
    var entry = submitDownloadJob(item, ep);
    if (entry) toast('Downloading Episode ' + ep + (item.title ? ' — ' + (item.english || item.title) : ''));
    if (window.onDownloadsChanged) onDownloadsChanged();
    return entry;
  };
  window.pollDownloadJobs = async function () {
    var changed = false;
    for (var d of (state.downloadJobs || []).slice()) {
      if (d.status !== 'downloading' || !d.jobId) continue;
      var job = null;
      try { job = await window.backendApi('/api/job/' + encodeURIComponent(d.jobId)); } catch (e) {}
      if (!job) continue;
      if (job.status === 'done') {
        state.downloadJobs = state.downloadJobs.filter(function (x) { return x !== d; });
        changed = true;
        toast('Download finished — ' + d.item.title + ' E' + d.ep);
        pushNotif('Download finished', d.item.title + ' — Episode ' + d.ep + ' is saved on this device.', d.item);
        if (window.invalidateDlLib) invalidateDlLib();
      } else if (job.status === 'error' || job.status === 'cancelled') {
        d.status = 'failed';
        d.note = job.status === 'error' ? 'Download failed' : 'Cancelled';
        changed = true;
      } else if (job.logs && job.logs.length) {
        var m = String(job.logs[job.logs.length - 1] || '').match(/(\d+)%/);
        if (m) {
          var p = parseInt(m[1], 10);
          if (p !== d.progress) { d.progress = p; changed = true; }
        }
      }
    }
    if (changed) {
      save();
      if (window.onDownloadsChanged) onDownloadsChanged();
    } else if (window.onDownloadsTick) onDownloadsTick();
  };
  setInterval(function () {
    if ((state.downloadJobs || []).some(function (d) { return d.status === 'downloading' && d.jobId; })) window.pollDownloadJobs();
  }, 3000);
  window.pushNotif = function (title, body, item) {
    state.notifs.unshift({ id: 'n' + Date.now(), title: title, body: body, ts: Date.now(), read: false, item: item && item.id ? snap(item) : null });
    save();
    if (window.onNotifsChanged) onNotifsChanged();
  };

  /* history + continue helpers */
  window.recordProgress = function (item, ep, pos, dur) {
    if (S.incognito) return;
    if (!state.rememberPos) return;
    if (!pos || !dur || !isFinite(dur)) return;
    var ratio = pos / dur;
    var finished = ratio > 0.94 || (dur - pos < 20 && pos > 30);
    if (pos < 8 && !finished) return;
    var snapItem = snap(item);
    var ts = Date.now();
    /* Continue Watching: exactly ONE entry per show (latest episode). */
    state.continue = (state.continue || []).filter(function (c) { return String(c.item.id) !== String(item.id); });
    if (!finished) state.continue.unshift({ item: snapItem, ep: ep, pos: pos, dur: dur, ts: ts });
    state.continue = state.continue.slice(0, 24);
    /* History: exactly ONE entry per show+episode, most recent first. */
    state.history = (state.history || []).filter(function (h) { return !(String(h.item.id) === String(item.id) && h.ep === ep); });
    state.history.unshift({ item: snapItem, ep: ep, pos: pos, dur: dur, ts: ts });
    state.history = state.history.slice(0, 60);
    if (finished) toggleWatchedSilent(item.id, ep);
    save();
  };
  function toggleWatchedSilent(id, ep) {
    state.watchedEps = state.watchedEps || {};
    var k = String(id);
    state.watchedEps[k] = state.watchedEps[k] || [];
    if (state.watchedEps[k].indexOf(ep) < 0) state.watchedEps[k].push(ep);
  }
  window.removeContinue = function (id, ep) {
    state.continue = state.continue.filter(function (c) { return !(String(c.item.id) === String(id) && (!ep || c.ep === ep)); });
    save();
  };
  window.hoursWatched = function () {
    var sec = 0;
    (state.history || []).forEach(function (h) { sec += Math.min(h.pos || 0, h.dur || 0); });
    return sec / 3600;
  };
  window.watchedEpCount = function () {
    var n = 0;
    Object.keys(state.watchedEps || {}).forEach(function (k) { n += (state.watchedEps[k] || []).length; });
    return n;
  };

  /* engine connection */
  window.enginePing = function () {
    var t0 = Date.now();
    return fetch('/backend/api/sites/stats', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('bad')); })
      .then(function (d) { return { ok: true, ms: Date.now() - t0, stats: (d && d.stats) || {} }; })
      .catch(function () { return { ok: false, ms: 0, stats: {} }; });
  };
  window.backendApi = function (path, opts) {
    return fetch('/backend' + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
    });
  };

  /* Splash failsafe: if init in views2.js dies before its own timers run,
     never leave the user on a black splash screen. */
  setTimeout(function () {
    var sp = document.getElementById('splash');
    if (sp && !sp.classList.contains('hide')) {
      sp.classList.add('hide');
      setTimeout(function () { if (sp.parentElement) sp.remove(); }, 650);
      var pg = document.getElementById('pickerPage');
      if (pg && pg.hidden) { pg.hidden = false; pg.classList.add('show'); }
    }
  }, 6000);
})();
