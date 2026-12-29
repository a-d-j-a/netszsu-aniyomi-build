/* netszsu app v2 — library, downloads, settings, detail screen, sheets, init. */
'use strict';
var ENG = { ok: false, ms: 0, stats: {}, sites: [] };

/* ---------- preferences ---------- */
function accentInk(hex) {
  var h = (hex || '#c3c9d1').replace('#', '');
  if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
  var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.55 ? '#191104' : '#ffffff';
}
function applyPrefs() {
  var d = document.documentElement;
  d.dataset.black = S.pureBlack ? 'true' : 'false';
  d.dataset.density = S.density || 'cozy';
  d.dataset.motion = S.reduceMotion ? 'reduce' : '';
  d.dataset.theme = S.theme || 'pure-black';
  d.dataset.radius = S.radius || 'soft';
  d.dataset.fulldark = S.fullDark ? 'true' : 'false';
  d.dataset.expand = S.desktopExpand === false ? 'false' : 'true';
  d.style.setProperty('--accent', S.accent || '#c3c9d1');
  d.style.setProperty('--accent-ink', accentInk(S.accent));
  var initial = ((S.profile && S.profile.name) || 'G').trim().charAt(0).toUpperCase() || 'G';
  $$('.avatar').forEach(function (a) { if (!a.classList.contains('lg') || a.id !== 'set-avatar') a.textContent = initial; });
  var pn = $('#rail-profile-name'); if (pn) pn.textContent = (S.profile && S.profile.name) || 'Guest';
  var sa = $('#set-avatar'); if (sa) sa.textContent = initial;
  var sp = $('#set-profile-name'); if (sp) sp.textContent = (S.profile && S.profile.name) || 'Guest';
  if (window.applySubPrefs) applySubPrefs();
}
window.applyPrefs = applyPrefs;

/* ---------- LIBRARY ---------- */
var libSort = 'recent', libQuery = '';
function libAllMerged() {
  var map = {}, order = [];
  allListKeys().forEach(function (l) {
    listItems(l.key).forEach(function (it) {
      var k = String(it.id);
      if (!map[k]) { map[k] = { item: reg(it), listLabel: l.label, listKey: l.key }; order.push(map[k]); }
    });
  });
  return order;
}
function libCurrentItems() {
  if (S.libList !== 'all' && !allListKeys().some(function (l) { return l.key === S.libList; })) {
    S.libList = 'favourites'; save();
  }
  var entries;
  if (S.libList === 'all') entries = libAllMerged();
  else entries = listItems(S.libList).map(function (it) {
    var def = allListKeys().find(function (l) { return l.key === S.libList; });
    return { item: reg(it), listLabel: def ? def.label : '', listKey: S.libList };
  });
  if (libQuery) entries = entries.filter(function (e) { return e.item.title.toLowerCase().indexOf(libQuery.toLowerCase()) >= 0; });
  if (libSort === 'az') entries.sort(function (a, b) { return a.item.title.localeCompare(b.item.title); });
  else if (libSort === 'score') entries.sort(function (a, b) { return (b.item.score || 0) - (a.item.score || 0); });
  else if (libSort === 'year') entries.sort(function (a, b) { return (b.item.year || 0) - (a.item.year || 0); });
  else entries.reverse();
  return entries;
}
function renderLibrary() {
  var root = $('#view-library');
  if (!root) return;
  var seg = S.libSeg || 'lists';
  var totalItems = libAllMerged().length;
  var dlMB = (state.downloads || []).reduce(function (a, d) { return a + d.sizeMB * (d.progress / 100); }, 0);
  var html = '<div class="screen-head" style="padding-bottom:0"><h1 class="screen-title">My List</h1></div>';
  html += '<div style="padding:16px var(--pad) 0"><div class="segmented">' +
    '<button type="button" data-lib-seg="lists" class="' + (seg === 'lists' ? 'on' : '') + '">My lists</button>' +
    '<button type="button" data-lib-seg="history" class="' + (seg === 'history' ? 'on' : '') + '">History</button>' +
    '<button type="button" data-lib-seg="files" class="' + (seg === 'files' ? 'on' : '') + '">Files</button></div></div>';

  if (seg === 'lists') {
    var curListLabel = S.libList === 'all' ? 'All lists' : (((allListKeys().find(function (l) { return l.key === S.libList; }) || {}).label) || 'My List');
    var filterActive = (S.libList !== 'favourites') || libSort !== 'recent' || S.libGrid !== 'list';
    html += '<div style="display:flex;gap:8px;padding:14px var(--pad) 0">' +
      '<div class="search-field" style="flex:1;margin:0;min-width:0">' + ICO.search + '<input id="lib-search" type="search" placeholder="Search this list…" value="' + esc(libQuery) + '" autocomplete="off"></div>' +
      '<button type="button" class="select-pill ripple" id="lib-filterbtn" style="height:48px;flex:none">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>' + esc(curListLabel) + '</span>' + (filterActive ? '<span style="width:8px;height:8px;border-radius:50%;background:var(--accent);display:inline-block"></span>' : '') + '</button></div>';
    var entries = libCurrentItems();
    html += '<div id="lib-content">';
    if (!entries.length) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.bookmark + '</div><b>Nothing here yet</b><p>' +
        (libQuery ? 'No titles in this list match “' + esc(libQuery) + '”.' : 'Titles you save will show up here. Find something to watch and tap “My List”.') +
        '</p><button type="button" class="btn-primary" data-lib-browse="1">Browse Discover</button></div>';
    } else if (S.libGrid === 'list') {
      html += '<div style="padding:6px var(--pad) 0"><div class="group-list">' + entries.map(function (e) {
        var it = e.item;
        var hrec = (state.history || []).find(function (h) { return String(h.item.id) === String(it.id); });
        var hpct = hrec && hrec.dur ? Math.min(100, Math.round(hrec.pos / hrec.dur * 100)) : 0;
        var hmeta = (hpct >= 3 && hpct < 94 && hrec) ? 'Ep ' + hrec.ep + ' · ' + hpct + '%' : '';
        return '<div class="group-row">' +
          '<img class="list-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="" data-open="' + it.id + '" data-long="' + it.id + '" style="cursor:pointer">' +
          '<span class="list-txt" data-open="' + it.id + '"><b>' + esc(it.title) + '</b><small>' + [e.listLabel, hmeta, it.year, it.format, it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small>' + (hmeta ? '<span class="progress-line"><i style="width:' + hpct + '%"></i></span>' : '') + '</span>' +
          '<span class="list-actions"><button type="button" class="mini-btn" data-play="' + it.id + '" data-ep="1" aria-label="Play">' + ICO.play + '</button>' +
          '<button type="button" class="mini-btn" data-lib-remove="' + esc(e.listKey) + ':' + it.id + '" aria-label="Remove">' + ICO.x + '</button></span></div>';
      }).join('') + '</div></div>';
    } else {
      html += '<div class="grid-cards">' + entries.map(function (e) { return posterCard(e.item); }).join('') + '</div>';
    }
    html += '</div><div id="lib-countmirror" hidden></div>';
    root.innerHTML = html;
    var cnt = root.querySelector('#lib-count');
    if (cnt) cnt.textContent = entries.length ? entries.length + (entries.length === 1 ? ' title' : ' titles') : '';
  } else if (seg === 'files') {
    root.innerHTML = html + '<div>' + filesHtml() + '</div>';
    bindLibrary(root);
    bindFiles(root);
    attachPTR(root);
    return;
  } else {
    var hist = (state.history || []).slice().sort(function (a, b) { return b.ts - a.ts; });
    html += '<div class="tool-row"><span style="color:var(--muted);font-size:12.5px;font-weight:600">' + hist.length + (hist.length === 1 ? ' item' : ' items') + '</span><span class="spacer"></span>' +
      (hist.length ? '<button type="button" class="select-pill ripple" id="lib-clear-hist" style="color:var(--danger)">Clear history</button>' : '') + '</div>';
    if (!hist.length) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.clock + '</div><b>No history yet</b><p>Shows and episodes you play will appear here, with your place saved.</p><button type="button" class="btn-primary" data-lib-browse="1">Start watching</button></div>';
    } else {
      html += '<div style="padding:4px var(--pad) 0"><div class="group-list">' + hist.map(function (h, i) {
        var it = reg(h.item);
        var pct = h.dur ? Math.min(100, Math.round(h.pos / h.dur * 100)) : 0;
        return '<div class="group-row"><img class="list-thumb wide" loading="lazy" src="' + esc(it.banner || it.cover) + '" alt="">' +
          '<span class="list-txt"><b>' + esc(it.title) + '</b><small>Episode ' + h.ep + ' · ' + fmtClock(h.ts) + (pct >= 94 ? ' · Finished' : ' · ' + pct + '% watched') + '</small>' +
          '<span class="progress-line"><i style="width:' + pct + '%"></i></span></span>' +
          '<span class="list-actions"><button type="button" class="mini-btn" data-play="' + it.id + '" data-ep="' + h.ep + '" aria-label="Resume">' + ICO.play + '</button>' +
          '<button type="button" class="mini-btn danger" data-hist-remove="' + i + '" aria-label="Remove from history">' + ICO.trash + '</button></span></div>';
      }).join('') + '</div></div>';
    }
    root.innerHTML = html;
    var ch = root.querySelector('#lib-clear-hist');
    if (ch) ch.onclick = async function () {
      if (await confirmDialog('Clear history?', 'This removes every item from your watch history. Your lists stay as they are.', 'Clear history')) {
        state.history = []; save(); toast('History cleared'); renderLibrary();
      }
    };
  }
  bindLibrary(root);
}
function openLibFilter() {
  function radioRow(attr, val, label, sub, on) {
    return '<button type="button" class="sheet-row ripple" data-' + attr + '="' + esc(val) + '"><span class="sr-txt"><b>' + esc(label) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span><span class="radio-dot' + (on ? ' on' : '') + '"></span></button>';
  }
  function render() {
    var keys = [{ key: 'all', label: 'All lists' }].concat(allListKeys());
    var html = '<div class="sheet-sec">List</div>' +
      keys.map(function (l) {
        var n = l.key === 'all' ? libAllMerged().length : listItems(l.key).length;
        return radioRow('lf-list', l.key, l.label, n + ' titles', S.libList === l.key);
      }).join('') +
      '<button type="button" class="sheet-row ripple" id="lf-newlist"><span class="sr-icon">' + ICO.plus + '</span><span class="sr-txt"><b>New list</b><small>Create a custom list</small></span></button>' +
      '<div class="sheet-sec">Sort by</div>' +
      [['recent', 'Recently added'], ['az', 'Title A–Z'], ['score', 'Highest rated'], ['year', 'Newest first']].map(function (o) {
        return radioRow('lf-sort', o[0], o[1], '', libSort === o[0]);
      }).join('') +
      '<div class="sheet-sec">Layout</div>' +
      radioRow('lf-layout', 'list', 'List', 'Rows with artwork and actions', S.libGrid === 'list') +
      radioRow('lf-layout', 'grid', 'Grid', 'Poster grid', S.libGrid !== 'list') +
      '<button type="button" class="btn-primary ripple" id="lf-done" style="width:100%;margin-top:18px">Show results</button>';
    var body = openSheet('Filter', html);
    body.querySelectorAll('[data-lf-list]').forEach(function (b) { b.onclick = function () { S.libList = b.dataset.lfList; save(); render(); renderLibrary(); }; });
    body.querySelectorAll('[data-lf-sort]').forEach(function (b) { b.onclick = function () { libSort = b.dataset.lfSort; render(); renderLibrary(); }; });
    body.querySelectorAll('[data-lf-layout]').forEach(function (b) { b.onclick = function () { S.libGrid = b.dataset.lfLayout; save(); render(); renderLibrary(); }; });
    var nl = body.querySelector('#lf-newlist');
    if (nl) nl.onclick = async function () {
      var name = await showDialog({ title: 'New list', msg: 'Give your list a name.', input: true, placeholder: 'e.g. Weekend marathon', okLabel: 'Create list' });
      if (name) {
        state.lists.custom = state.lists.custom || [];
        state.lists.custom.push({ name: name, items: [] });
        S.libList = 'custom:' + (state.lists.custom.length - 1); save();
        toast('List “' + name + '” created'); render(); renderLibrary();
      }
    };
    body.querySelector('#lf-done').onclick = function () { closeSheet(); renderLibrary(); };
  }
  render();
}
function bindLibrary(root) {
  attachPTR(root);
  var fb = root.querySelector('#lib-filterbtn');
  if (fb) fb.onclick = function () { openLibFilter(); };
  root.querySelectorAll('[data-lib-seg]').forEach(function (b) { b.onclick = function () { S.libSeg = b.dataset.libSeg; save(); renderLibrary(); }; });
  root.querySelectorAll('[data-lib-list]').forEach(function (b) { b.onclick = function () { S.libList = b.dataset.libList; save(); renderLibrary(); }; });
  root.querySelectorAll('[data-lib-grid]').forEach(function (b) { b.onclick = function () { S.libGrid = b.dataset.libGrid; save(); renderLibrary(); }; });
  root.querySelectorAll('[data-lib-remove]').forEach(function (b) {
    b.onclick = function (e) {
      e.stopPropagation();
      var parts = b.dataset.libRemove.split(':');
      var key = parts[0], id = parts[1];
      if (key === 'all') {
        var containing = listsContaining(id);
        if (!containing.length) return;
        key = containing[0].key;
      }
      var gone = listRemove(key, id);
      toast('Removed from list', 'Undo', function () { if (gone) listAdd(key, gone); renderLibrary(); });
      renderLibrary(); refreshBadges();
    };
  });
  root.querySelectorAll('[data-hist-remove]').forEach(function (b) {
    b.onclick = function () {
      var hist = (state.history || []).slice().sort(function (a, c) { return c.ts - a.ts; });
      var rec = hist[Number(b.dataset.histRemove)];
      if (!rec) return;
      state.history = state.history.filter(function (h) { return !(String(h.item.id) === String(rec.item.id) && h.ep === rec.ep); });
      save(); toast('Removed from history', 'Undo', function () { state.history.unshift(rec); if (window.dedupeProgress) window.dedupeProgress(); save(); renderLibrary(); });
      renderLibrary();
    };
  });
  root.querySelectorAll('[data-lib-browse]').forEach(function (b) { b.onclick = function () { switchTab('discover'); }; });
  var sb = root.querySelector('#lib-sort');
  if (sb) sb.onclick = async function () {
    var opts = [['recent', 'Recently added'], ['az', 'Title A–Z'], ['score', 'Highest rated'], ['year', 'Newest first']].map(function (o) { return { label: o[1], value: o[0], checked: libSort === o[0] }; });
    var v = await pick('Sort list by', opts);
    if (v != null) { libSort = v; renderLibrary(); }
  };
  var inp = root.querySelector('#lib-search');
  if (inp) {
    var deb = null;
    inp.addEventListener('input', function () {
      clearTimeout(deb);
      deb = setTimeout(function () {
        libQuery = inp.value.trim();
        var pos = inp.selectionStart;
        renderLibrary();
        var ni = $('#lib-search');
        if (ni) { ni.focus(); try { ni.setSelectionRange(pos, pos); } catch (e) {} }
      }, 350);
    });
  }
  var nl = root.querySelector('[data-lib-newlist]');
  if (nl) nl.onclick = async function () {
    var name = await showDialog({ title: 'New list', msg: 'Give your list a name. You can add titles to it from any show page.', input: true, placeholder: 'e.g. Weekend marathon', okLabel: 'Create list' });
    if (name) {
      state.lists.custom = state.lists.custom || [];
      state.lists.custom.push({ name: name, items: [] });
      S.libList = 'custom:' + (state.lists.custom.length - 1); save();
      toast('List “' + name + '” created'); renderLibrary();
    }
  };
}
window.renderLibrary = renderLibrary;

/* ---------- DOWNLOADS ---------- */
function renderDownloads() {
  var root = $('#view-downloads');
  if (!root) return;
  var prevScroll = root.scrollTop;
  var jobs = (state.downloadJobs || []).slice();
  var active = jobs.filter(function (d) { return d.status === 'downloading'; });
  var failed = jobs.filter(function (d) { return d.status === 'failed'; });
  var cacheKB = Math.round((localStorage.getItem('netszsu-app2-state-v1') || '').length / 1024) + 180;
  var html = '<div class="screen-head"><h1 class="screen-title">Downloads</h1><div class="screen-sub">Saved on this device — watch offline, no connection needed</div></div>';
  html += '<div style="padding:14px var(--pad) 0"><div class="set-card" style="padding:16px">' +
    '<div style="display:flex;justify-content:space-between;align-items:baseline"><b style="font-size:15px">Storage</b><span style="color:var(--muted);font-size:12.5px" id="dl-storage-txt">Loading…</span></div>' +
    '<div class="storage-bar"><i id="dl-storage-bar" style="width:0%;background:var(--accent)"></i><i style="width:' + Math.min(20, cacheKB / 5120 * 100) + '%;background:#7dd3fc"></i></div>' +
    '<div style="display:flex;gap:16px;color:var(--muted);font-size:11.5px"><span><span style="color:var(--accent)">●</span> Downloads</span><span><span style="color:#7dd3fc">●</span> Cache ' + cacheKB + ' KB</span></div>' +
    '<small style="color:var(--muted2);display:block;margin-top:9px;font-size:11.5px">Downloaded episodes are stored in the app’s private storage on this device.</small></div></div>';
  if (active.length) {
    html += '<div class="section"><div class="section-head"><h2>Downloading</h2></div><div class="list-rows">' +
      active.map(function (d) { return dlJobCard(d); }).join('') + '</div></div>';
  }
  if (failed.length) {
    html += '<div class="section"><div class="section-head"><h2>Needs attention</h2><button type="button" id="dl-clear-failed">Clear</button></div><div class="list-rows">' +
      failed.map(function (d) { return dlJobCard(d); }).join('') + '</div></div>';
  }
  html += '<div class="section"><div class="section-head"><h2>Downloaded</h2></div><div class="list-rows" id="dl-files"><div class="empty-state" style="padding:18px 0"><p>Loading files…</p></div></div></div>';
  root.innerHTML = html;
  root.scrollTop = prevScroll;
  attachPTR(root);
  root.querySelectorAll('[data-dl-cancel]').forEach(function (b) {
    b.onclick = function () {
      var id = b.dataset.dlCancel;
      var d = (state.downloadJobs || []).find(function (x) { return x.id === id; });
      if (d && d.jobId) backendApi('/api/job/' + encodeURIComponent(d.jobId) + '/cancel', { method: 'POST' }).catch(function () {});
      state.downloadJobs = (state.downloadJobs || []).filter(function (x) { return x.id !== id; });
      save(); renderDownloads(); refreshBadges();
    };
  });
  root.querySelectorAll('[data-dl-retry]').forEach(function (b) {
    b.onclick = function () {
      var id = b.dataset.dlRetry;
      var d = (state.downloadJobs || []).find(function (x) { return x.id === id; });
      state.downloadJobs = (state.downloadJobs || []).filter(function (x) { return x.id !== id; });
      if (d) addDownload(d.item, d.ep);
      save(); renderDownloads();
    };
  });
  root.querySelectorAll('[data-dl-dismiss]').forEach(function (b) {
    b.onclick = function () {
      state.downloadJobs = (state.downloadJobs || []).filter(function (x) { return x.id !== b.dataset.dlDismiss; });
      save(); renderDownloads(); refreshBadges();
    };
  });
  var dlClear = root.querySelector('#dl-clear-failed');
  if (dlClear) dlClear.onclick = function () {
    var snapshot = (state.downloadJobs || []).slice();
    state.downloadJobs = snapshot.filter(function (x) { return x.status === 'downloading'; });
    save(); renderDownloads(); refreshBadges();
    toast('Cleared finished downloads', 'Undo', function () { state.downloadJobs = snapshot; save(); renderDownloads(); refreshBadges(); });
  };
  paintDlFiles();
}
function dlJobCard(d) {
  var it = reg(d.item);
  var failed = d.status === 'failed';
  var statusTxt = failed
    ? ('Failed' + (d.note ? ' — ' + d.note : ''))
    : (d.progress ? 'Downloading · ' + d.progress + '%' : 'Downloading…');
  var actions = failed
    ? '<button type="button" class="mini-btn" data-dl-retry="' + d.id + '" aria-label="Retry">' + ICO.play + '</button><button type="button" class="mini-btn danger" data-dl-dismiss="' + d.id + '" aria-label="Dismiss">' + ICO.trash + '</button>'
    : '<button type="button" class="mini-btn danger" data-dl-cancel="' + d.id + '" aria-label="Cancel download">' + ICO.trash + '</button>';
  return '<div class="list-card" style="align-items:flex-start"><img class="list-thumb wide" loading="lazy" src="' + esc(it.banner || it.cover) + '" alt="">' +
    '<span class="list-txt"><b>' + esc(it.title) + '</b><small>Episode ' + d.ep + ' · ' + esc(statusTxt) + '</small>' +
    '<span class="dl-progress"><i data-dl-job-bar="' + d.id + '" style="width:' + Math.round(d.progress || 0) + '%"></i></span>' +
    '<span class="dl-meta"><span data-dl-job-pct="' + d.id + '">' + (d.progress ? d.progress + '%' : '') + '</span></span></span>' +
    '<span class="list-actions">' + actions + '</span></div>';
}
var dlLibItems = null;
window.invalidateDlLib = function () { dlLibItems = null; };
function paintDlFiles() {
  var host = $('#dl-files');
  if (!host) return;
  var donePaint = function () {
    var items = dlLibItems || [];
    var totalMB = items.reduce(function (a, x) { return a + (x.size || 0) / 1048576; }, 0);
    var st = $('#dl-storage-txt');
    if (st) st.textContent = (totalMB >= 1024 ? (totalMB / 1024).toFixed(2) + ' GB' : Math.round(totalMB) + ' MB') + ' of 5 GB';
    var bar = $('#dl-storage-bar');
    if (bar) bar.style.width = Math.min(100, totalMB / 5120 * 100) + '%';
    if (!items.length) {
      host.innerHTML = '<div class="empty-state"><div class="es-icon">' + ICO.download + '</div><b>No downloads yet</b><p>Open any show and tap Download on an episode to save it here for offline watching.</p><button type="button" class="btn-primary" id="dl-browse">Browse Discover</button></div>';
    } else {
      host.innerHTML = items.map(function (f) {
        var label = [f.series || f.title || f.name, f.episode ? 'Episode ' + f.episode : ''].filter(Boolean).join(' · ');
        var mb = f.size ? Math.round(f.size / 1048576) + ' MB' : '';
        return '<div class="list-card"><span class="list-thumb wide" style="display:flex;align-items:center;justify-content:center;font-weight:700;font-size:20px;color:var(--muted)">' + esc((label || '?').trim().charAt(0) || '?') + '</span>' +
          '<span class="list-txt"><b>' + esc(label || f.name || 'Downloaded file') + '</b><small>' + esc(mb) + '</small></span>' +
          '<span class="list-actions"><button type="button" class="mini-btn" data-dl-play="' + esc(f.id) + '" aria-label="Play">' + ICO.play + '</button></span></div>';
      }).join('');
    }
    var br = host.querySelector('#dl-browse');
    if (br) br.onclick = function () { switchTab('discover'); };
    host.querySelectorAll('[data-dl-play]').forEach(function (b) {
      b.onclick = function () {
        var file = (dlLibItems || []).find(function (x) { return String(x.id) === String(b.dataset.dlPlay); });
        if (file && window.playLocalFile) {
          var sibs = (dlLibItems || []).filter(function (x) { return file.series && (x.series || '') === file.series; });
          playLocalFile(file, sibs.length ? sibs : [file], sibs.length ? sibs.indexOf(file) : 0);
        }
      };
    });
  };
  if (dlLibItems) { donePaint(); return; }
  backendApi('/api/library').then(function (lib) {
    dlLibItems = (lib && lib.items) || [];
    donePaint();
  }).catch(function () { dlLibItems = []; donePaint(); });
}
window.onDownloadsChanged = function () {
  refreshBadges();
  if (curTab === 'downloads') renderDownloads();
};
window.onDownloadsTick = function () {
  (state.downloadJobs || []).forEach(function (d) {
    if (d.status !== 'downloading') return;
    var bar = document.querySelector('[data-dl-job-bar="' + d.id + '"]');
    if (bar) bar.style.width = Math.round(d.progress || 0) + '%';
    var pct = document.querySelector('[data-dl-job-pct="' + d.id + '"]');
    if (pct) pct.textContent = d.progress ? d.progress + '%' : '';
  });
};

window.onNotifsChanged = function () { refreshBadges(); };

/* ---------- SETTINGS ---------- */
function setRowIcon(inner) { return '<span class="sr-icon">' + inner + '</span>'; }
function setValueRow(act, icon, title, sub, val) {
  return '<button type="button" class="set-row ripple" data-set="' + act + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
    '<span class="sr-val">' + esc(val || '') + ico('<path d="m9 5 7 7-7 7"/>', 16) + '</span></button>';
}
function setToggleRow(key, icon, title, sub) {
  var on = !!S[key];
  return '<button type="button" class="set-row ripple" data-pref="' + key + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
    '<span class="switch' + (on ? ' on' : '') + '" aria-hidden="true"></span></button>';
}
var ACCENTS = ['#c3c9d1', '#93a7bd', '#8fae94', '#c4a189', '#b39bb5', '#c2504a', '#7fa8a0', '#e9e7e1'];
function pinnedLabel() { return S.pinnedSite ? window.siteCodename(S.pinnedSite) : 'Auto (fastest reliable)'; }
function themeLabel() { var th = (window.THEMES || []).find(function (x) { return x.key === (S.theme || 'pure-black'); }); return th ? th.label : 'Pure Black'; }
function radiusLabel() { return { sharp: 'Sharp', soft: 'Soft', pill: 'Pill' }[S.radius || 'soft'] || 'Soft'; }
var setPage = null, setPageRendered = null;
function setSummary(page) {
  if (page === 'appearance') return themeLabel() + ' · ' + (S.density === 'compact' ? 'Compact' : 'Comfortable');
  if (page === 'playback') {
    var q = { auto: 'Auto', '1080': '1080p', '720': '720p', '480': '480p', '360': '360p' }[S.quality] || S.quality;
    return q + ' · ' + (S.audio === 'dub' ? 'Dub' : 'Sub') + ' · ' + (S.defaultSpeed || 1) + '×';
  }
  if (page === 'subtitles') {
    var sz = { s: 'Small', m: 'Medium', l: 'Large' }[S.subSize] || 'Medium';
    var bg = { solid: 'Solid', trans: 'Translucent', none: 'None' }[S.subBg] || 'Solid';
    return sz + ' · ' + bg;
  }
  if (page === 'catalog') {
    var m = { anime: 'Anime', live: 'Live-action', everything: 'Everything' }[S.contentMode || 'anime'] || 'Anime';
    return m + (ENG.sites && ENG.sites.length ? ' · ' + ENG.sites.length + ' sites' : '');
  }
  if (page === 'data') {
    var dlMB = (state.downloads || []).reduce(function (a, d) { return a + d.sizeMB * (d.progress / 100); }, 0);
    return Math.round(dlMB) + ' MB downloads';
  }
  return 'v7.0.0';
}
function catRow(page, icon, title) {
  return '<button type="button" class="set-row ripple set-cat-row" data-setpage="' + page + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b></span><span class="sr-val">' + esc(setSummary(page)) + ico('<path d="m9 5 7 7-7 7"/>', 16) + '</span></button>';
}
function renderSettings() {
  var root = $('#view-settings');
  if (!root) return;
  var html = '';
  if (!setPage) {
    var unread = (state.notifs || []).filter(function (n) { return !n.read; }).length;
    html += '<div class="screen-head"><h1 class="screen-title">Settings</h1><div class="screen-sub">App, playback, subtitles, sites and your data</div></div>';
    html += '<div class="set-group"><div class="set-card"><button type="button" class="set-row ripple" id="set-profile-row" style="padding:16px">' +
      '<span class="avatar lg" id="set-avatar">G</span><span class="sr-txt"><b id="set-profile-name" style="font-size:16px">Guest</b><small>Profile' + (unread ? ' · ' + unread + ' unread notifications' : '') + '</small></span>' +
      ico('<path d="m9 5 7 7-7 7"/>', 17) + '</button></div></div>';
    html += '<div class="set-group"><div class="set-card">' +
      catRow('appearance', ICO.star, 'Appearance') +
      catRow('playback', ICO.play, 'Playback') +
      catRow('subtitles', ICO.list, 'Subtitles') +
      catRow('catalog', ICO.compass, 'Catalog & sites') +
      catRow('data', ICO.download, 'Data & storage') +
      catRow('about', ICO.bookmark, 'About') +
      '</div></div><div style="height:26px"></div>';
  } else {
    var titles = { appearance: 'Appearance', playback: 'Playback', subtitles: 'Subtitles', catalog: 'Catalog & sites', data: 'Data & storage', about: 'About' };
    html += '<div class="subhead"><button type="button" class="icon-btn" id="set-back" aria-label="Back to Settings categories">' + ICO.back + '</button><h1>' + esc(titles[setPage] || 'Settings') + '</h1></div>';
    html += setPageHtml(setPage);
  }
  root.innerHTML = html;
  applyPrefs();
  bindSettings(root);
  if (setPage === 'catalog') loadSitesIntoSettings(root);
  if (setPage !== setPageRendered) { root.scrollTop = 0; setPageRendered = setPage; }
}
function setPageHtml(page) {
  if (page === 'appearance') {
    return '<div class="set-group" style="margin-top:10px"><div class="set-card">' +
      setValueRow('theme', ICO.star, 'Theme', 'Colour scheme for the whole app — includes its own accent colour', themeLabel()) +
      setToggleRow('fullDark', ICO.eye, 'Full dark (AMOLED)', 'Every surface true black — best on OLED screens') +
      setToggleRow('pureBlack', ICO.eye, 'True black backgrounds', 'Pitch-black OLED black instead of soft smoked black') +
      setValueRow('radius', ICO.grid, 'Corner style', '', radiusLabel()) +
      setValueRow('density', ICO.list, 'Interface density', '', S.density === 'compact' ? 'Compact' : 'Comfortable') +
      setToggleRow('desktopExpand', ICO.list, 'Desktop expand', 'On desktop, fill the whole window (off caps the width)') +
      setToggleRow('reduceMotion', ICO.pause, 'Reduce motion', 'Calms animations and transitions') +

      '</div></div>';
  }
  if (page === 'playback') {
    var qLabel = { auto: 'Auto', '1080': '1080p', '720': '720p', '480': '480p', '360': '360p' }[S.quality] || S.quality;
    var subLabel = { any: 'Any (track default)', en: 'English', ja: 'Japanese', es: 'Spanish', off: 'Off' }[S.subLang] || S.subLang;
    return '<div class="set-group" style="margin-top:10px"><div class="set-card">' +
      setValueRow('quality', ICO.play, 'Default quality', 'Preferred stream height when a server offers a choice', qLabel) +
      setValueRow('subLang', ICO.search, 'Default subtitles', '', subLabel) +
      setValueRow('audio', ICO.mic, 'Default audio', '', S.audio === 'dub' ? 'Dub' : 'Sub') +
      setValueRow('speed', ICO.clock, 'Default speed', 'Playback speed when a stream starts', (S.defaultSpeed || 1) + '×') +
      setValueRow('pinned', ICO.eye, 'Stream server', 'Which site is tried first when you press Play', pinnedLabel()) +
      setToggleRow('autoplayNext', ICO.play, 'Auto-play next episode', 'Play the next episode when one finishes') +
      setValueRow('countdown', ICO.clock, 'Auto-play countdown', '', S.autoplayCountdown + ' seconds').replace('class="set-row ripple"', 'class="set-row ripple" id="set-countdown-row" style="display:' + (S.autoplayNext ? 'flex' : 'none') + '"') +
      setToggleRow('rememberPos', ICO.clock, 'Remember my place', 'Resume where you left off, on any episode') +
      '<div class="set-row" style="cursor:default">' + setRowIcon(ICO.eye) + '<span class="sr-txt"><b>Touch</b><small>Tap to show controls · double-tap sides to seek ±10s · drag the time bar to scrub with frame preview</small></span></div>' +
      setToggleRow('miniPlayer', ICO.play, 'Mini-player in background', 'Shrink to picture-in-picture when you leave the app while watching') +
      setToggleRow('dataSaver', ICO.download, 'Data saver', 'Prefer smaller streams on metered connections') +
      '</div></div>';
  }
  if (page === 'subtitles') {
    return '<div class="set-group" style="margin-top:10px"><div class="set-card" style="padding:14px 16px 6px">' +
      '<div class="sub-preview"><span class="spk">PREVIEW</span><div class="sub-line sz-' + S.subSize[0] + ' bg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid') + '" id="set-sub-line" style="color:' + esc(S.subColor) + '">Subtitle text looks like this</div></div>' +
      '<div class="set-row" style="cursor:default;padding-left:0;padding-right:0"><span class="sr-txt"><b>Text size</b></span>' +
      '<span class="segmented" style="flex:none">' + [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']].map(function (o) {
        return '<button type="button" data-subsize="' + o[0] + '" class="' + (S.subSize === o[0] ? 'on' : '') + '">' + o[1] + '</button>';
      }).join('') + '</span></div>' +
      '<div class="set-row" style="cursor:default;padding-left:0;padding-right:0;border-top:1px solid var(--line)"><span class="sr-txt"><b>Background</b></span>' +
      '<span class="segmented" style="flex:none">' + [['solid', 'Solid'], ['trans', 'Translucent'], ['none', 'None']].map(function (o) {
        return '<button type="button" data-subbg="' + o[0] + '" class="' + (S.subBg === o[0] ? 'on' : '') + '">' + o[1] + '</button>';
      }).join('') + '</span></div>' +
      '<div class="set-row" style="cursor:default;padding-left:0;padding-right:0;border-top:1px solid var(--line)"><span class="sr-txt"><b>Text color</b></span>' +
      '<span style="display:flex;gap:8px">' + [['#ffffff', 'White'], ['#ffe45e', 'Yellow'], ['#7de8ff', 'Cyan']].map(function (o) {
        return '<button type="button" class="swatch ripple' + (S.subColor === o[0] ? ' on' : '') + '" data-subcolor="' + o[0] + '" aria-label="' + o[1] + ' text" style="width:32px;height:32px;padding:2px"><i style="background:' + o[0] + '"></i></button>';
      }).join('') + '</span></div>' +
      '</div></div>';
  }
  if (page === 'catalog') {
    return '<div class="set-group" style="margin-top:10px"><div class="set-card">' +
      setValueRow('contentMode', ICO.compass, 'Content mode', 'Anime catalog, live-action catalog, or both', { anime: 'Anime', live: 'Live-action', everything: 'Everything' }[S.contentMode || 'anime'] || 'Anime') +
      '</div><p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin:9px 6px 0">Everything merges the anime and live-action catalogs. Stream sites follow the mode — live-action uses the live site list, and the anime airing schedule only shows in anime modes.</p></div>' +
      '<div class="set-group"><h3>Stream sites</h3><div class="set-card" id="set-sites-card" style="padding:6px 0">' +
      '<div style="display:flex;gap:8px;padding:13px 16px 0"><button type="button" class="select-pill ripple" id="set-import-sites">Import sites…</button><button type="button" class="select-pill ripple" id="set-sites-refresh">Reload list</button></div>' +
      '<div style="padding:10px 16px 2px;color:var(--muted);font-size:13px" id="set-sites-note">Loading sites from the engine…</div>' +
      '<div id="set-sites-list"></div></div></div>' +
      '<div class="set-group"><h3>API pack</h3><div class="set-card" style="padding:15px 16px 13px">' +
      '<div id="pack-status" style="color:var(--muted);font-size:12.5px;line-height:1.55">Checking…</div>' +
      '<div style="display:flex;gap:8px;margin-top:12px"><input id="pack-url" type="url" placeholder="Pack update URL (optional)" spellcheck="false" style="flex:1;min-width:0;height:42px;border-radius:11px;background:var(--panel2);border:1px solid var(--line2);padding:0 12px;color:var(--text);font-size:13px;outline:none">' +
      '<button type="button" class="btn-primary ripple" id="pack-update" style="height:42px;flex:none">Update</button>' +
      '<button type="button" class="btn-ghost ripple" id="pack-import" style="height:42px;flex:none">Import file…</button></div>' +
      '<small style="color:var(--muted2);display:block;margin-top:10px;font-size:11.5px;line-height:1.5">Updating pulls the latest provider pack and restarts the engine. Imports are hash-validated — a bad pack is rejected and the current one kept.</small></div></div><div style="height:26px"></div>';
  }
  if (page === 'data') {
    var dlMB = (state.downloads || []).reduce(function (a, d) { return a + d.sizeMB * (d.progress / 100); }, 0);
    var stateKB = Math.round(JSON.stringify(state).length / 1024);
    return '<div class="set-group" style="margin-top:10px"><div class="set-card" style="padding:15px 16px 5px">' +
      '<div style="display:flex;justify-content:space-between;font-size:13px"><b>On this device</b><span style="color:var(--muted)">' + Math.round(dlMB) + ' MB downloads · ' + stateKB + ' KB app data</span></div>' +
      '<div class="storage-bar"><i style="width:' + Math.max(2, Math.min(96, dlMB / 5120 * 100)) + '%;background:var(--accent)"></i></div>' +
      '<div style="padding-bottom:10px"></div>' +
      setValueRow('clearcache', ICO.trash, 'Clear cache', 'Search and catalog cache — your lists and history stay', '') +
      setValueRow('export', ICO.download, 'Export app backup', 'Save lists, history, ratings and settings as a netszsu file', '') +
      setValueRow('import', ICO.plus, 'Import app backup', 'Restore from a netszsu backup file', '') +
      '<div class="sheet-sec" style="margin:16px 0 4px;padding:0">Import from other apps</div>' +
      setValueRow('anilist-import', ICO.user, 'Import AniList list', 'Pull a public AniList username’s lists into yours', '') +
      setValueRow('mal-import', ICO.user, 'Import MyAnimeList list', 'Pull a public MyAnimeList username’s lists into yours', '') +
      setValueRow('aniyomi-export', ICO.download, 'Export Aniyomi library', 'Your lists as an Aniyomi/Tachiyomi-style entries file', '') +
      setValueRow('aniyomi-import', ICO.plus, 'Import Aniyomi backup…', 'Tachiyomi/Aniyomi backup (.tachibk / .aniyomibk) or library JSON', '') +
      '<button type="button" class="set-row ripple" id="set-reset" style="color:var(--danger)">' + setRowIcon('<span style="color:var(--danger)">!</span>') +
      '<span class="sr-txt"><b style="color:var(--danger)">Reset app data</b><small>Removes lists, history, downloads and settings</small></span></button>' +
      '</div></div>';
  }
  /* about */
  return '<div class="set-group" style="margin-top:10px"><div class="set-card">' +
    '<div class="set-row" style="cursor:default">' + setRowIcon(ICO.play) + '<span class="sr-txt"><b>netszsu</b><small>App version 7.0.0 · UI build 2.1</small></span></div>' +
    '<div class="set-row" style="cursor:default;border-top:1px solid var(--line)">' + setRowIcon(ICO.eye) + '<span class="sr-txt"><b>Engine</b><small id="set-engine-val">' + (ENG.ok ? 'Connected · ' + ENG.ms + ' ms' : 'Checking…') + '</small></span></div>' +
    setValueRow('checkupdate', ICO.check, 'Check for updates', '', '') +
    setValueRow('shortcuts', ICO.list, 'Keyboard shortcuts', '', '') +
    setValueRow('v3ui', ICO.play, 'Open UI v3 — Pixel Console', 'Preview in a new tab', '') +
    setValueRow('classic', ICO.play, 'Open the classic UI', 'The previous web interface, in a new tab', '') +
    setValueRow('licences', ICO.bookmark, 'Open-source licences', '', '') +
    '</div></div>';
}
function escapeHtmlSafe(s) { return String(s||''); }
function bindSettings(root) {
  root.querySelectorAll('[data-setpage]').forEach(function (b) {
    b.onclick = function () { setPage = b.dataset.setpage; renderSettings(); };
  });
  var setBack = root.querySelector('#set-back');
  if (setBack) setBack.onclick = function () { setPage = null; renderSettings(); };
  root.querySelectorAll('[data-pref]').forEach(function (b) {
    b.onclick = function () {
      var k = b.dataset.pref;
      S[k] = !S[k]; save();
      var sw = b.querySelector('.switch');
      if (sw) sw.classList.toggle('on', S[k]);
      applyPrefs();
      if (k === 'autoplayNext') {
        var cd = root.querySelector('#set-countdown-row');
        if (cd) cd.style.display = S.autoplayNext ? 'flex' : 'none';
      }
      toast(b.querySelector('b').textContent + (S[k] ? ' on' : ' off'));
    };
  });
  root.querySelectorAll('[data-subsize]').forEach(function (b) {
    b.onclick = function () {
      S.subSize = b.dataset.subsize; save(); applyPrefs();
      b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
      var line = root.querySelector('#set-sub-line');
      if (line) { line.classList.remove('sz-s', 'sz-m', 'sz-l'); line.classList.add('sz-' + S.subSize[0]); }
    };
  });
  root.querySelectorAll('[data-subbg]').forEach(function (b) {
    b.onclick = function () {
      S.subBg = b.dataset.subbg; save(); applyPrefs();
      b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
      var line = root.querySelector('#set-sub-line');
      if (line) { line.classList.remove('bg-solid', 'bg-trans', 'bg-none'); line.classList.add('bg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid')); }
    };
  });
  root.querySelectorAll('[data-subcolor]').forEach(function (b) {
    b.onclick = function () {
      S.subColor = b.dataset.subcolor; save(); applyPrefs();
      b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
      var line = root.querySelector('#set-sub-line');
      if (line) line.style.color = S.subColor;
    };
  });
  root.querySelectorAll('[data-set]').forEach(function (b) {
    b.onclick = function () { settingsAction(b.dataset.set); };
  });
  var impBtn = root.querySelector('#set-import-sites');
  if (impBtn) impBtn.onclick = function () { openImportSitesSheet(); };
  var relBtn = root.querySelector('#set-sites-refresh');
  if (relBtn) relBtn.onclick = function () { loadSitesIntoSettings(root); toast('Site list refreshed'); };
  var packUrl = root.querySelector('#pack-url');
  if (packUrl) {
    try { packUrl.value = localStorage.getItem('netszsu_pack_url') || ''; } catch (e) {}
    packUrl.addEventListener('change', function () { try { localStorage.setItem('netszsu_pack_url', packUrl.value || ''); } catch (e) {} });
  }
  var packStatus = root.querySelector('#pack-status');
  if (packStatus) refreshPackStatus(packStatus);
  var packUpd = root.querySelector('#pack-update');
  if (packUpd) packUpd.onclick = function () {
    var b = window.NetszsuShell || null;
    if (!b) { toast('Run netsuzu update-api in Termux, or open the Android app'); return; }
    try {
      var u = packUrl ? packUrl.value.trim() : '';
      var msg = u ? b.pullApiPack(u) : b.updateApiPack();
      toast(msg || 'Updating API pack…');
    } catch (e) { toast('Update failed: ' + e.message); }
  };
  var packImp = root.querySelector('#pack-import');
  if (packImp) packImp.onclick = function () {
    var b = window.NetszsuShell || null;
    if (!b || !b.importApiPack) { toast('Open the Android app to import a pack file'); return; }
    try { toast(b.importApiPack() || 'Choose a pack ZIP…'); } catch (e) { toast('Import failed: ' + e.message); }
  };
  var prof = root.querySelector('#set-profile-row');
  if (prof) prof.onclick = function () { openProfileSheet(); };
  var reset = root.querySelector('#set-reset');
  if (reset) reset.onclick = async function () {
    if (await confirmDialog('Reset app data?', 'This permanently removes your lists, history, downloads, ratings and settings stored in this app. This cannot be undone.', 'Reset everything')) {
      try { localStorage.removeItem('netszsu-app2-state-v1'); } catch (e) {}
      location.reload();
    }
  };
}
async function settingsAction(act) {
  if (act === 'theme') {
    var body = openSheet('Theme', '<div>' + (window.THEMES || []).map(function (th) {
      var on = (S.theme || 'pure-black') === th.key;
      return '<button type="button" class="sheet-row ripple" data-theme-pick="' + th.key + '">' +
        '<span class="theme-dots">' + th.sw.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join('') + '</span>' +
        '<span class="sr-txt"><b>' + esc(th.label) + '</b><small>' + esc(th.sub) + '</small></span>' +
        (on ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join('') + '</div><p style="color:var(--muted);font-size:12.5px;line-height:1.55;margin:12px 4px 0">Picking a theme also applies its suggested accent colour. You can still fine-tune the accent separately.</p>');
    body.querySelectorAll('[data-theme-pick]').forEach(function (b) {
      b.onclick = function () {
        var th = (window.THEMES || []).find(function (x) { return x.key === b.dataset.themePick; });
        S.theme = b.dataset.themePick;
        if (th) S.accent = th.accent;
        save(); closeSheet(); applyPrefs(); renderSettings();
        toast('Theme: ' + (th ? th.label : b.dataset.themePick));
      };
    });
    return;
  }
  if (act === 'radius') {
    var rv = await pick('Corner style', [
      { label: 'Sharp', sub: 'Crisp squared corners', value: 'sharp', checked: (S.radius || 'soft') === 'sharp' },
      { label: 'Soft', sub: 'Balanced rounding (default)', value: 'soft', checked: (S.radius || 'soft') === 'soft' },
      { label: 'Pill', sub: 'Extra-round posters and cards', value: 'pill', checked: S.radius === 'pill' }
    ]);
    if (rv != null) { S.radius = rv; save(); applyPrefs(); renderSettings(); }
    return;
  }
  if (act === 'contentMode') {
    var mv = await pick('Content mode', [
      { label: 'Anime', sub: 'AniList catalog and anime sites', value: 'anime', checked: (S.contentMode || 'anime') === 'anime' },
      { label: 'Live-action', sub: 'Movies and TV series catalogs and sites', value: 'live', checked: S.contentMode === 'live' },
      { label: 'Everything', sub: 'Anime and live-action merged', value: 'everything', checked: S.contentMode === 'everything' }
    ]);
    if (mv != null && mv !== (S.contentMode || 'anime')) {
      S.contentMode = mv; stashProfileData(S.profile.name); save();
      if (typeof renderPicker === 'function') renderPicker();
      toast('Catalog mode: ' + mv + ' — reloading');
      loadCatalog().then(function () { renderHome(); if (curTab === 'discover') renderDiscover(); });
    }
    renderSettings();
    return;
  }
  if (act === 'speed') {
    var sp = await pick('Default speed', [0.5, 0.75, 1, 1.25, 1.5, 2].map(function (n) { return { label: n + '×', value: n, checked: Math.abs((S.defaultSpeed || 1) - n) < 0.01 }; }));
    if (sp != null) { S.defaultSpeed = sp; save(); renderSettings(); }
    return;
  }
  if (act === 'pinned') {
    var mode2 = S.contentMode === 'live' ? 'live' : 'anime';
    var sd = await backendApi('/api/sites?mode=' + mode2).catch(function () { return { sites: [] }; });
    var sites2 = sd.sites || [];
    var opts2 = [{ label: 'Auto', sub: 'Fastest reliable server first', value: '', checked: !S.pinnedSite }].concat(sites2.map(function (s) {
      return { label: window.siteCodename(s.url), sub: 'Stream server', value: s.url, checked: S.pinnedSite === s.url };
    }));
    if (!sites2.length) { toast('No sites loaded yet — open Stream sites first'); return; }
    var pv = await pick('Stream server', opts2);
    if (pv != null) { S.pinnedSite = pv; save(); renderSettings(); toast(pv ? 'Preferred server set' : 'Back to Auto server'); }
    return;
  }
  if (act === 'anilist-import') { importAniListUser(); return; }
  if (act === 'mal-import') { importMALUser(); return; }
  if (act === 'aniyomi-export') { exportAniyomi(); return; }
  if (act === 'aniyomi-import') { importAniyomiFile(); return; }

  if (act === 'density') {
    var v = await pick('Interface density', [
      { label: 'Comfortable', sub: 'Roomier spacing', value: 'cozy', checked: S.density !== 'compact' },
      { label: 'Compact', sub: 'Denser lists and grids', value: 'compact', checked: S.density === 'compact' }
    ]);
    if (v != null) { S.density = v; save(); applyPrefs(); renderSettings(); }
  } else if (act === 'quality') {
    var q = await pick('Default quality', [['auto', 'Auto — best available'], ['1080', '1080p Full HD'], ['720', '720p HD'], ['480', '480p'], ['360', '360p — data saver']].map(function (o) { return { label: o[1], value: o[0], checked: S.quality === o[0] }; }));
    if (q != null) { S.quality = q; save(); renderSettings(); toast('Default quality set'); }
  } else if (act === 'subLang') {
    var s = await pick('Default subtitles', [['any', 'Any — track default'], ['en', 'English'], ['ja', 'Japanese'], ['es', 'Spanish'], ['off', 'Off']].map(function (o) { return { label: o[1], value: o[0], checked: S.subLang === o[0] }; }));
    if (s != null) { S.subLang = s; save(); renderSettings(); }
  } else if (act === 'audio') {
    var a = await pick('Default audio', [
      { label: 'Sub', sub: 'Original audio with subtitles', value: 'sub', checked: S.audio !== 'dub' },
      { label: 'Dub', sub: 'English dubbed audio when offered', value: 'dub', checked: S.audio === 'dub' }
    ]);
    if (a != null) { S.audio = a; save(); renderSettings(); }
  } else if (act === 'countdown') {
    var c = await pick('Auto-play countdown', [4, 8, 15, 30].map(function (n) { return { label: n + ' seconds', value: n, checked: S.autoplayCountdown === n }; }));
    if (c != null) { S.autoplayCountdown = c; save(); renderSettings(); }
  } else if (act === 'clearcache') {
    try { Object.keys(localStorage).filter(function (k) { return k.indexOf('netszsu-cache') === 0; }).forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    toast('Cache cleared'); renderSettings();
  } else if (act === 'export') {
    if (window.saveTextDownload && window.saveTextDownload('netszsu-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(state, null, 2))) return;
    var blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    var a2 = document.createElement('a');
    a2.href = URL.createObjectURL(blob);
    a2.download = 'netszsu-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a2); a2.click(); a2.remove();
    setTimeout(function () { URL.revokeObjectURL(a2.href); }, 2000);
    toast('Backup downloaded');
  } else if (act === 'import') {
    var fi = document.createElement('input');
    fi.type = 'file'; fi.accept = 'application/json,.json';
    fi.onchange = function () {
      var f = fi.files && fi.files[0];
      if (!f) return;
      f.text().then(function (txt) {
        try {
          var parsed = JSON.parse(txt);
          if (!parsed || !parsed.lists) throw new Error('bad');
          Object.keys(parsed).forEach(function (k) { state[k] = parsed[k]; });
          if (window.normalizeLists) window.normalizeLists();
          save(); applyPrefs(); renderSettings(); renderLibrary(); renderDownloads(); renderHome();
          toast('Backup imported');
        } catch (e) { toast('That file isn’t a netszsu backup'); }
      });
    };
    fi.click();
  } else if (act === 'checkupdate') {
    toast('Checking for updates…');
    var r = await enginePing();
    updateConnPill(r);
    setTimeout(function () { toast(r.ok ? 'You’re up to date (UI build 2.0)' : 'Can’t reach the engine right now'); }, 500);
  } else if (act === 'shortcuts') {
    openSheet('Keyboard shortcuts', '<table class="kbd-table">' +
      rowK('1 – 5', 'Switch tabs') + rowK('/', 'Search') + rowK('Esc', 'Close sheets and menus') +
      rowK('Space / K', 'Play or pause (player)') + rowK('J / L', 'Back / forward 10s (player)') +
      rowK('← →', 'Seek 5s (player)') + rowK('↑ ↓', 'Volume (player)') + rowK('M', 'Mute (player)') +
      rowK('F', 'Fullscreen (player)') + rowK('S', 'Skip intro / outro segment') + rowK('[ ]', 'Playback speed (player)') +
      '</table><p style="color:var(--muted);font-size:13px;line-height:1.5;margin-top:14px">Shortcuts work with a keyboard attached. On touch screens, use the on-screen controls and gestures instead.</p>');
  } else if (act === 'v2ui') {
    window.open('/v3', '_blank');
  } else if (act === 'classic') {
    window.open('http://127.0.0.1:8792/', '_blank');
  } else if (act === 'licences') {
    openSheet('Open-source licences', '<p style="color:var(--muted);font-size:13.5px;line-height:1.65">Built with hls.js (Apache-2.0, bundled locally — no CDN). Catalog data and artwork come from AniList. Video playback uses the browser’s own media engine.</p>' +
      '<p style="color:var(--muted);font-size:13.5px;line-height:1.65">Streams come from your configured servers.</p>');
  }
}
function rowK(k, d) { return '<tr><td>' + esc(d) + '</td><td style="text-align:right"><kbd>' + esc(k) + '</kbd></td></tr>'; }
function loadSitesIntoSettings(root) {
  var note = root.querySelector('#set-sites-note'), list = root.querySelector('#set-sites-list');
  if (!note || !list) return;
  Promise.all([
    backendApi('/api/sites?mode=' + (S.contentMode === 'live' ? 'live' : 'anime')).catch(function () { return { sites: [] }; }),
    enginePing()
  ]).then(function (res) {
    var sites = (res[0] && res[0].sites) || [];
    ENG.sites = sites; ENG.stats = res[1].stats || ENG.stats; ENG.ok = res[1].ok;
    if (!root.querySelector('#set-sites-list')) return;
    if (!sites.length) {
      note.textContent = ENG.ok ? 'No stream sites are imported in the engine yet.' : 'Can’t reach the engine, so sites can’t be listed right now.';
      list.innerHTML = '';
      return;
    }
    note.textContent = sites.length + ' sites imported — only enabled sites are searched when you press Play.';
    list.innerHTML = sites.map(function (site) {
      var st = ENG.stats[site.url] || { ok: 0, fail: 0 };
      var tot = (st.ok || 0) + (st.fail || 0);
      var pct = tot ? Math.round(st.ok / tot * 100) : 0;
      var off = (S.disabledSites || []).indexOf(site.url) >= 0;
      return '<div class="set-row" style="cursor:default">' +
        '<span class="sr-txt"><b>' + esc(window.siteCodename(site.url)) + '</b><small>' + (tot ? ' · ✓ ' + st.ok + ' · ✗ ' + st.fail + (st.avg ? ' · avg ' + Math.round(st.avg) + 's' : '') : ' · not tried yet') + '</small>' +
        (tot ? '<span class="reliability"><i style="width:' + pct + '%;background:' + (pct >= 60 ? 'var(--ok)' : pct >= 30 ? '#a98a5f' : 'var(--danger)') + '"></i></span>' : '') +
        '</span><button type="button" class="switch' + (off ? '' : ' on') + '" data-site-toggle="' + esc(site.url) + '" aria-label="Toggle site"></button></div>';
    }).join('') +
      '<button type="button" class="set-row ripple" id="set-sites-reset">' + setRowIcon(ICO.check) + '<span class="sr-txt"><b>Enable all sites</b></span></button>';
    list.querySelectorAll('[data-site-toggle]').forEach(function (b) {
      b.onclick = function () {
        var url = b.dataset.siteToggle;
        S.disabledSites = S.disabledSites || [];
        var i = S.disabledSites.indexOf(url);
        if (i >= 0) { S.disabledSites.splice(i, 1); b.classList.add('on'); }
        else { S.disabledSites.push(url); b.classList.remove('on'); }
        save();
      };
    });
    var rst = list.querySelector('#set-sites-reset');
    if (rst) rst.onclick = function () { S.disabledSites = []; save(); toast('All sites enabled'); loadSitesIntoSettings($('#view-settings')); };
  });
}
window.renderSettings = renderSettings;

/* ---------- profile & notifications sheets ---------- */
function openProfileSheet() {
  S.profiles = S.profiles && S.profiles.length ? S.profiles : [(S.profile && S.profile.name) || 'Guest'];
  var body = openSheet('Profile',
    '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;padding:8px 0 4px">' +
    '<span class="avatar lg">' + esc(((S.profile.name || 'G')[0] || 'G').toUpperCase()) + '</span>' +
    '<b style="font-size:19px;margin-top:11px">' + esc(S.profile.name || 'Guest') + '</b>' +
    '<small style="color:var(--muted)">Watching profile on this device</small></div>' +
    '<div class="sheet-sec">Profiles on this device</div>' +
    S.profiles.map(function (p) {
      var cur = p === S.profile.name;
      return '<button type="button" class="sheet-row ripple" data-profile="' + esc(p) + '"><span class="avatar" style="width:38px;height:38px">' + esc((p[0] || 'G').toUpperCase()) + '</span><span class="sr-txt"><b>' + esc(p) + '</b><small>' + (cur ? 'Current profile' : 'Tap to switch') + ' · ' + esc(profileModeLabel(p)) + '</small></span>' + (cur ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join('') +
    '<button type="button" class="sheet-row ripple" id="prof-new">' + '<span class="sr-icon">' + ICO.plus + '</span><span class="sr-txt"><b>New profile</b><small>Create a separate profile for lists and history</small></span></button>' +
    '<button type="button" class="sheet-row ripple" id="prof-rename">' + '<span class="sr-icon">' + ICO.sliders + '</span><span class="sr-txt"><b>Rename profile</b><small>Change the name of the current profile</small></span></button>');
  body.querySelectorAll('[data-profile]').forEach(function (b) {
    b.onclick = function () {
      switchProfile(b.dataset.profile); closeSheet(); renderPicker();
      toast('Profile switched to ' + S.profile.name);
    };
  });
  var nw = body.querySelector('#prof-new');
  if (nw) nw.onclick = async function () {
    var name = await showDialog({ title: 'New profile', msg: 'Name the new profile. It starts with empty lists and history.', input: true, placeholder: 'e.g. Alex', okLabel: 'Create' });
    if (name) {
      if (S.profiles.indexOf(name) < 0) S.profiles.push(name);
      setProfileMode(name, await pickProfileMode());
      switchProfile(name); openProfileSheet();
      toast('Profile “' + name + '” created — its own lists and history');
    }
  };
  var rn = body.querySelector('#prof-rename');
  if (rn) rn.onclick = async function () {
    var name = await showDialog({ title: 'Rename profile', input: true, value: S.profile.name, okLabel: 'Save name' });
    if (name) {
      var old = S.profile.name;
      S.profiles = S.profiles.map(function (p) { return p === old ? name : p; });
      if (state.profileData && state.profileData[old] && !state.profileData[name]) state.profileData[name] = state.profileData[old];
      if (state.profileData) delete state.profileData[old];
      S.profile.name = name; save(); applyPrefs(); openProfileSheet();
    }
  };
}
function openNotifsSheet() {
  var list = (state.notifs || []).slice().sort(function (a, b) { return b.ts - a.ts; });
  var html = '';
  if (list.length) {
    html += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-bottom:6px">' +
      '<button type="button" class="select-pill ripple" id="notif-readall">Mark all read</button>' +
      '<button type="button" class="select-pill ripple" id="notif-clear" style="color:var(--danger)">Clear all</button></div>';
  }
  html += list.length ? list.map(function (n) {
    var it = n.item ? reg(n.item) : null;
    return '<button type="button" class="notif-row ripple' + (n.read ? '' : ' unread') + '" data-notif="' + n.id + '">' +
      (it && it.cover ? '<img src="' + esc(it.cover) + '" alt="">' : '<span class="avatar" style="width:44px;height:44px;border-radius:12px">' + ICO.bell + '</span>') +
      '<span style="flex:1;min-width:0"><b>' + esc(n.title) + '</b><p>' + esc(n.body) + '</p></span><time>' + fmtClock(n.ts) + '</time></button>';
  }).join('') :
    '<div class="empty-state"><div class="es-icon">' + ICO.bell + '</div><b>No notifications</b><p>New episodes and download updates will appear here.</p></div>';
  var body = openSheet('Notifications', html);
  var ra = body.querySelector('#notif-readall');
  if (ra) ra.onclick = function () { (state.notifs || []).forEach(function (n) { n.read = true; }); save(); refreshBadges(); openNotifsSheet(); };
  var cl = body.querySelector('#notif-clear');
  if (cl) cl.onclick = async function () {
    if (await confirmDialog('Clear notifications?', 'All notifications will be removed.', 'Clear all')) {
      state.notifs = []; save(); refreshBadges(); openNotifsSheet();
    }
  };
  body.querySelectorAll('[data-notif]').forEach(function (b) {
    b.onclick = function () {
      var n = (state.notifs || []).find(function (x) { return x.id === b.dataset.notif; });
      if (n) { n.read = true; save(); refreshBadges(); }
      closeSheet();
      if (n && n.item && n.item.id) setTimeout(function () { openDetail(n.item.id); }, 180);
    };
  });
}

/* ---------- DETAIL SCREEN ---------- */
var dtItem = null, dtGql = null, dtTab = 'overview', dtAudio = 'sub', dtPart = 1, dtSeason = null, dtOpenFlag = false, dtEpDesc = false;
var dtCache = {};
function totalEps(it) {
  return (it && (it.episodes || it.airedEpisodes)) || (dtGql && dtGql.episodes) || 1;
}
function nextUnwatched(it) {
  var w = watchedSet(it.id), tot = totalEps(it);
  for (var e = 1; e <= tot; e++) if (!w[e]) return e;
  return Math.max(1, tot);
}
function openDetail(id) {
  var it = findItem(id);
  dtItem = it ? reg(it) : null;
  if (!dtItem) { toast('Couldn’t find that title'); return; }
  dtTab = (S.detailTab && S.detailTab[dtItem.id]) || 'overview';
  dtAudio = S.audio || 'sub';
  dtPart = 1;
  dtGql = dtCache[dtItem.id] || null;
  dtOpenFlag = true;
  var d = $('#detail');
  d.hidden = false;
  requestAnimationFrame(function () { d.classList.add('open'); });
  $('#detail-scroll').scrollTop = 0;
  renderDetail();
  if (/^\d+$/.test(String(dtItem.id))) fetchDetailGql(dtItem.id);
  else fetchLiveDetail(dtItem);
}
function closeDetail(instant) {
  if (!dtOpenFlag && !$('#detail').classList.contains('open')) return;
  dtOpenFlag = false;
  var d = $('#detail');
  dTvCleanup();
  d.classList.remove('open');
  setTimeout(function () { if (!dtOpenFlag) d.hidden = true; }, instant ? 0 : 340);
}
window.openDetail = openDetail; window.closeDetail = closeDetail;
function dTvCleanup() {}
function fetchDetailGql(id) {
  var q = 'query($id:Int){ Media(id:$id,type:ANIME){ id title{english romaji native} bannerImage coverImage{extraLarge large color} description(asHtml:false) averageScore popularity favourites episodes duration format status season seasonYear genres synonyms studios(isMain:true){nodes{name}} characters(perPage:16,sort:ROLE){edges{node{name{full} image{large}} role voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}} recommendations(perPage:12,sort:RATING_DESC){nodes{mediaRecommendation{id title{english romaji} coverImage{large} averageScore format seasonYear bannerImage}}}} }';
  fetch('https://graphql.anilist.co', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query: q, variables: { id: Number(id) } })
  }).then(function (r) { return r.json(); }).then(function (res) {
    var m = res && res.data && res.data.Media;
    if (!m || !dtItem || String(dtItem.id) !== String(id)) return;
    dtGql = m; dtCache[id] = m;
    var merged = reg(Object.assign({}, dtItem, {
      title: (m.title && (m.title.english || m.title.romaji)) || dtItem.title,
      english: m.title && m.title.english, romaji: m.title && m.title.romaji, native: m.title && m.title.native,
      banner: m.bannerImage || dtItem.banner, cover: (m.coverImage && (m.coverImage.extraLarge || m.coverImage.large)) || dtItem.cover,
      score: m.averageScore ? Math.round(m.averageScore / 10) : dtItem.score, popularity: m.popularity || dtItem.popularity,
      episodes: m.episodes || dtItem.episodes, format: m.format || dtItem.format, status: m.status || dtItem.status,
      season: m.season || dtItem.season, year: m.seasonYear || dtItem.year, genres: m.genres || dtItem.genres,
      synonyms: m.synonyms || dtItem.synonyms, description: m.description || dtItem.description, color: (m.coverImage && m.coverImage.color) || dtItem.color
    }));
    dtItem = merged;
    if (dtOpenFlag) renderDetail();
  }).catch(function () { /* keep backend snapshot */ });
}
function fmtStatus(s) {
  return { FINISHED: 'Finished', RELEASING: 'Airing', NOT_YET_RELEASED: 'Upcoming', CANCELLED: 'Cancelled', HIATUS: 'On hiatus' }[s] || (s || '—');
}
function starsHtml(id, current) {
  var out = '';
  for (var i = 1; i <= 10; i++) out += '<button type="button" data-rate="' + i + '" data-rate-id="' + id + '" class="' + (i <= (current || 0) ? 'lit' : '') + '" aria-label="Rate ' + i + '">★</button>';
  return out;
}
function renderDetail() {
  var it = dtItem; if (!it) return;
  var g = dtGql || {};
  var fav = inList('favourites', it.id);
  var inAnyList = listsContaining(it.id).length > 0;
  var myRating = (S.ratings || {})[String(it.id)] || 0;
  var tot = totalEps(it);
  var heroImg = it.banner || it.cover;
  var html = '';
  var hasBanner = !!it.banner;
  html += '<div class="dt-hero">' +
    '<img class="bg' + (hasBanner ? '' : ' blurBg') + '" src="' + esc(heroImg) + '" alt="" loading="eager" fetchpriority="high">' +
    (!hasBanner && it.cover ? '<img class="dt-poster" src="' + esc(it.cover) + '" alt="" loading="eager">' : '') +
    '' +
    '<div class="dt-grad"></div>' +
    '<button type="button" class="dt-back ripple" id="dt-back" aria-label="Back">' + ICO.back.replace('width="22" height="22"', 'width="20" height="20"') + '</button>' +
    '<div class="dt-hero-body' + (hasBanner ? '' : ' hasPoster') + '">' +
    '<div class="hs-badges">' + (it.score ? '<span class="hs-badge accent">★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '') +
    (it.status ? '<span class="hs-badge">' + esc(fmtStatus(it.status)) + '</span>' : '') + (it.format ? '<span class="hs-badge">' + esc(it.format) + '</span>' : '') + '</div>' +
    '<h1 class="dt-title">' + esc(it.title) + '</h1>' +
    (it.romaji && it.romaji !== it.title ? '<p class="dt-native">' + esc(it.romaji) + '</p>' : '') +
    '<div class="dt-meta"><span>' + esc([it.year, it.format, tot + (tot === 1 ? ' episode' : ' episodes'), it.status ? fmtStatus(it.status) : ''].filter(Boolean).join(' · ')) + '</span></div>' +
    '</div></div>';
  html += '<div class="dt-actions2">' +
    '<button type="button" class="btn-primary dt-play ripple" id="dt-play">' + ICO.playLg + 'Play episode ' + nextUnwatched(it) + '</button>' +
    '<div class="dt-roundrow">' +
    '<button type="button" class="dt-round ripple' + (inAnyList ? ' on' : '') + '" id="dt-list" aria-label="Manage lists"><span class="dt-ic">' + ICO.bookmark + '</span><span class="dt-round-lbl">' + (inAnyList ? 'Saved' : 'List') + '</span></button>' +
    '<button type="button" class="dt-round ripple" id="dt-download"><span class="dt-ic">' + ICO.download + '</span><span class="dt-round-lbl">Save</span></button>' +
    '<button type="button" class="dt-round ripple" id="dt-share"><span class="dt-ic">' + ICO.share + '</span><span class="dt-round-lbl">Share</span></button>' +
    '<button type="button" class="dt-round ripple' + (myRating ? ' on' : '') + '" id="dt-rate"><span class="dt-ic">' + ICO.star + '</span><span class="dt-round-lbl">' + (myRating ? myRating + '/10' : 'Rate') + '</span></button>' +
    '</div></div>';
  var isLiveItem = !!(it.cmId || it.tvId || /^cmtt/i.test(String(it.id)) || /^tv\d+/i.test(String(it.id))) || S.contentMode === 'live';
  if (isLiveItem) {
    var alangs = [['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['pt', 'Português']];
    var alPref = S.audioLangPref || 'en';
    html += '<div style="padding:12px var(--pad) 0"><div class="segmented" style="flex-wrap:wrap">' +
      alangs.map(function (L) {
        return '<button type="button" data-dt-audiolang="' + L[0] + '" class="' + (alPref === L[0] ? 'on' : '') + '" style="font-size:12px;padding:7px 4px">' + L[1] + '</button>';
      }).join('') + '</div><p style="color:var(--muted);font-size:11.5px;margin:7px 2px 0">Audio language — all tracks in player settings → Audio</p></div>';
  } else {
    html += '<div style="padding:12px var(--pad) 0"><div class="segmented">' +
      '<button type="button" data-dt-audio="sub" class="' + (dtAudio !== 'dub' ? 'on' : '') + '">Sub</button>' +
      '<button type="button" data-dt-audio="dub" class="' + (dtAudio === 'dub' ? 'on' : '') + '">Dub</button></div></div>';
  }
  html += '<div class="dt-tabs segmented">' +
    [['overview', 'Overview'], ['episodes', 'Episodes'], ['cast', 'Cast'], ['more', 'More like this']].map(function (t) {
      return '<button type="button" data-dt-tab="' + t[0] + '" class="' + (dtTab === t[0] ? 'on' : '') + '">' + t[1] + '</button>';
    }).join('') + '</div>';
  html += '<div class="dt-body" id="dt-body">' + dtTabHtml(it, g) + '</div>';
  var sc = $('#detail-scroll');
  sc.innerHTML = html;
  bindDetail(it);

}
function dtTabHtml(it, g) {
  if (dtTab === 'episodes') return episodesHtml(it);
  if (dtTab === 'cast') return castHtml(it, g);
  if (dtTab === 'more') return moreHtml(it, g);
  return overviewHtml(it, g);
}
function stripHtml(s) { return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '').trim(); }
function overviewHtml(it, g) {
  var desc = stripHtml(it.description || '');
  var myRating = (S.ratings || {})[String(it.id)] || 0;
  var containing = listsContaining(it.id);
  var studio = g && g.studios && g.studios.nodes && g.studios.nodes[0] ? g.studios.nodes[0].name : '';
  var html = '<p class="syn" id="dt-syn">' + esc(desc.length > 260 ? desc.slice(0, 260).trim() + '…' : desc) + '</p>';
  if (desc.length > 260) html += '<button type="button" class="read-more" id="dt-readmore">Read more</button>';
  html += '<div class="stat-tiles">' +
    '<div class="stat-tile"><b>' + (it.score ? '★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) : '—') + '</b><small>SCORE</small></div>' +
    '<div class="stat-tile"><b>' + fmtNum(g.popularity || it.popularity) + '</b><small>POPULARITY</small></div>' +
    '<div class="stat-tile"><b>' + fmtNum(g.favourites || 0) + '</b><small>FAVOURITES</small></div>' +
    '<div class="stat-tile"><b>' + totalEps(it) + '</b><small>EPISODES</small></div></div>';
  if ((it.genres || []).length) {
    html += '<div class="genre-chips">' + it.genres.map(function (gn) { return '<button type="button" class="chip ripple" data-dt-genre="' + esc(gn) + '">' + esc(gn) + '</button>'; }).join('') + '</div>';
  }
  html += '<div class="detail-rows">' +
    drow('Status', fmtStatus(it.status)) +
    drow('Season', [it.season, it.year].filter(Boolean).join(' ') || '—') +
    (studio ? drow('Studio', studio) : '') +
    (g.duration ? drow('Episode length', g.duration + ' min') : '') +
    drow('Format', it.format || '—') +
    (it.native ? drow('Native title', it.native) : '') +
    ((it.synonyms || []).length ? drow('Also known as', it.synonyms.slice(0, 3).join(', ')) : '') +
    '</div>';
  html += '<h3 style="font-size:16px;margin:24px 0 4px">Your lists</h3>';
  html += containing.length
    ? '<div class="genre-chips">' + containing.map(function (l) { return '<span class="chip on" style="cursor:default">✓ ' + esc(l.label) + '</span>'; }).join('') + '</div>'
    : '<p style="color:var(--muted);font-size:13.5px;margin:6px 0 0">Not in any of your lists yet.</p>';
  html += '<button type="button" class="btn-ghost ripple" id="dt-manage-lists" style="margin-top:12px">Manage lists</button>';
  html += '<h3 style="font-size:16px;margin:26px 0 4px">Stream sources</h3>' +
    '<p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin:0 0 10px">Find a stream plays right away from the fastest server. Search all servers checks every imported site in parallel and lists what each one offers.</p>' +
    '<div style="display:flex;gap:9px"><button type="button" class="btn-ghost ripple" id="dt-findstream" style="flex:1">Find a stream</button>' +
    '<button type="button" class="btn-primary ripple" id="dt-batch" style="flex:1">Search all servers</button></div>';
  html += '<h3 style="font-size:16px;margin:26px 0 8px">Your rating</h3>' +
    '<div class="stars" id="dt-stars" style="justify-content:flex-start">' + starsHtml(it.id, myRating) + '</div>' +
    '<small id="dt-rating-txt" style="color:var(--muted);display:block;margin-top:7px;font-size:12.5px">' + (myRating ? 'You rated this ' + myRating + '/10' : 'Tap a star to rate this title') + '</small>';
  return html;
}
function drow(k, v) { return '<div class="drow"><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>'; }
function episodesHtml(it) {
  if (Array.isArray(it.episodesList) && it.episodesList.length) {
    var seasons = [];
    it.episodesList.forEach(function (e) { if (seasons.indexOf(e.season) < 0) seasons.push(e.season); });
    seasons.sort(function (a, b) { return a - b; });
    if (dtSeason == null || seasons.indexOf(dtSeason) < 0) {
      var nu = nextUnwatched(it);
      var hit = it.episodesList.find(function (e) { return e.number === nu; });
      dtSeason = hit ? hit.season : seasons[0];
    }
    var w2 = watchedSet(it.id);
    var html2 = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:13px">' +
      '<span style="color:var(--muted);font-size:13px;font-weight:600">' + it.episodesList.length + ' episodes · ' + seasons.length + (seasons.length === 1 ? ' season' : ' seasons') + '</span>' +
      '<span style="display:flex;gap:8px;align-items:center">' + (seasons.length > 1 ? '<button type="button" class="select-pill ripple" id="dt-season">Season ' + dtSeason + ' \u25BE</button>' : '') + '<button type="button" class="select-pill ripple" id="dt-ep-order">' + (dtEpDesc ? 'Oldest first' : 'Newest first') + '</button><button type="button" class="select-pill ripple" id="dt-shuffle-ep">Shuffle ep</button>' + '<button type="button" class="select-pill ripple" id="dt-mark-season">Mark watched</button></span></div>';
    it.episodesList.filter(function (e) { return e.season === dtSeason; }).sort(function (a, b) { return dtEpDesc ? b.number - a.number : a.number - b.number; }).forEach(function (e) {
      var isW = !!w2[e.number];
      html2 += '<div class="ep-row"><button type="button" class="ep-main ripple" data-dt-play-ep="' + e.number + '">' +
        '<span class="ep-num">' + e.number + '</span>' +
        '<img class="ep-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' +
        '<span class="ep-txt"><b>' + esc(e.name || ('Episode ' + e.number)) + '</b><small>' + esc(e.airdate || ('Episode ' + e.number)) + '</small></span>' +
        (isW ? '<span class="ep-watched">\u2713</span>' : '') + '</button>' +
        '<span class="list-actions"><button type="button" class="mini-btn" data-epwatch="' + e.number + '" aria-label="Toggle watched">' + (isW ? ICO.check : ICO.eye) + '</button>' +
        '<button type="button" class="mini-btn" data-epdl="' + e.number + '" aria-label="Download episode">' + ICO.download + '</button></span></div>';
    });
    return html2;
  }
  var tot = totalEps(it);
  var per = 12;
  var parts = Math.max(1, Math.ceil(tot / per));
  if (dtPart > parts) dtPart = parts;
  var from = (dtPart - 1) * per + 1, to = Math.min(tot, dtPart * per);
  var w = watchedSet(it.id);
  var html = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:13px">' +
    '<span style="color:var(--muted);font-size:13px;font-weight:600">' + (it.airedEpisodes && tot > it.airedEpisodes ? it.airedEpisodes + ' aired · episode ' + it.airedEpisodes + ' latest' : tot + (tot === 1 ? ' episode' : ' episodes')) + '</span>' +
    '<span style="display:flex;gap:8px;align-items:center">' + (parts > 1 ? '<button type="button" class="select-pill ripple" id="dt-part">Part ' + dtPart + ' ▾</button>' : '') + '<button type="button" class="select-pill ripple" id="dt-ep-order">' + (dtEpDesc ? 'Oldest first' : 'Newest first') + '</button><button type="button" class="select-pill ripple" id="dt-shuffle-ep">Shuffle ep</button>' + '<button type="button" class="select-pill ripple" id="dt-mark-season">Mark watched</button></span></div>';
  var g = dtGql || {};
  for (var ep = dtEpDesc ? to : from; dtEpDesc ? ep >= from : ep <= to; ep += dtEpDesc ? -1 : 1) {
    var isW = !!w[ep];
    html += '<div class="ep-row">' +
      '<button type="button" class="ep-main ripple" data-dt-play-ep="' + ep + '">' +
      '<span class="ep-num">' + ep + '</span>' +
      '<img class="ep-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' +
      '<span class="ep-txt"><b>Episode ' + ep + '</b><small>' + (g.duration ? g.duration + ' min' : 'Episode ' + ep) + '</small></span>' +
      (isW ? '<span class="ep-watched" title="Watched">✓</span>' : '') +
      '</button>' +
      '<span class="list-actions">' +
      '<button type="button" class="mini-btn' + (isW ? '' : '') + '" data-epwatch="' + ep + '" aria-label="Mark episode watched as ' + (isW ? 'unwatched' : 'watched') + '">' + (isW ? ICO.check : ICO.eye) + '</button>' +
      '<button type="button" class="mini-btn" data-epdl="' + ep + '" aria-label="Download episode ' + ep + '">' + ICO.download + '</button>' +
      '</span></div>';
  }
  return html;
}
function castHtml(it, g) {
  var edges = g && g.characters && g.characters.edges ? g.characters.edges : [];
  if (!edges.length) return '<div class="empty-state"><div class="es-icon">'+ICO.user+'</div><b>Cast loading</b><p>Character and voice-actor details would appear here once the catalog responds.</p></div>';
  return '<div class="cast-row">' + edges.map(function (e) {
    var ch = e.node || {};
    var va = e.voiceActors && e.voiceActors[0] ? e.voiceActors[0] : null;
    return '<div class="cast-item"><img loading="lazy" src="' + esc((ch.image && ch.image.large) || '') + '" alt=""><b>' + esc((ch.name && ch.name.full) || '') + '</b>' +
      (va ? '<small>' + esc((va.name && va.name.full) || '') + '</small>' : '') + '</div>';
  }).join('') + '</div>' +
  '<p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin-top:8px">Character names with their Japanese voice actors.</p>';
}
function moreHtml(it, g) {
  var recs = [];
  var nodes = g && g.recommendations && g.recommendations.nodes ? g.recommendations.nodes : [];
  nodes.forEach(function (n) {
    var m = n.mediaRecommendation;
    if (m) recs.push(reg({
      id: String(m.id), title: (m.title && (m.title.english || m.title.romaji)) || '',
      english: m.title && m.title.english, romaji: m.title && m.title.romaji,
      cover: m.coverImage && m.coverImage.large, banner: m.bannerImage || '', score: m.averageScore ? Math.round(m.averageScore / 10) : null,
      format: m.format || '', year: m.seasonYear || null
    }));
  });
  if (recs.length < 6) {
    var genres = it.genres || [];
    POOL.concat(CAT.trending, CAT.popular).forEach(function (x) {
      if (recs.length >= 12) return;
      if (String(x.id) === String(it.id)) return;
      if (recs.some(function (r) { return String(r.id) === String(x.id); })) return;
      if ((x.genres || []).some(function (gn) { return genres.indexOf(gn) >= 0; })) recs.push(reg(x));
    });
  }
  if (!recs.length) return '<div class="empty-state"><div class="es-icon">'+ICO.play+'</div><b>Nothing similar yet</b><p>Recommendations for this title will show up here.</p></div>';
  return '<div class="grid-cards" style="padding:0">' + recs.slice(0, 12).map(function (r) { return posterCard(r); }).join('') + '</div>';
}
function bindDetail(it) {
  var sc = $('#detail-scroll');
  var back = sc.querySelector('#dt-back');
  if (back) back.onclick = function () { closeDetail(); };
  var play = sc.querySelector('#dt-play');
  if (play) play.onclick = function () { playItem(it, nextUnwatched(it), dtAudio); };
  var listBtn = sc.querySelector('#dt-list');
  if (listBtn) listBtn.onclick = function () { openListPicker(it); };
  var dl = sc.querySelector('#dt-download');
  if (dl) dl.onclick = function () { addDownload(it, nextUnwatched(it)); };
  var sh = sc.querySelector('#dt-share');
  if (sh) sh.onclick = function () { shareItem(it); };
  var rate = sc.querySelector('#dt-rate');
  if (rate) rate.onclick = function () { openRateSheet(it); };
  sc.querySelectorAll('[data-dt-audio]').forEach(function (b) {
    b.onclick = function () { dtAudio = b.dataset.dtAudio; S.audio = dtAudio; save(); renderDetail(); };
  });
  sc.querySelectorAll('[data-dt-audiolang]').forEach(function (b) {
    b.onclick = function () { S.audioLangPref = b.dataset.dtAudiolang; save(); renderDetail(); };
  });
  sc.querySelectorAll('[data-dt-tab]').forEach(function (b) {
    b.onclick = function () {
      dtTab = b.dataset.dtTab;
      S.detailTab = S.detailTab || {}; S.detailTab[it.id] = dtTab; save();
      renderDetail();
    };
  });
  var rm = sc.querySelector('#dt-readmore');
  if (rm) {
    var fullDesc = stripHtml(it.description || '');
    var expanded = false;
    rm.onclick = function () {
      var syn = sc.querySelector('#dt-syn');
      expanded = !expanded;
      if (syn) syn.textContent = expanded ? fullDesc : fullDesc.slice(0, 260).trim() + '\u2026';
      rm.textContent = expanded ? 'Show less' : 'Read more';
    };
  }
  var fsb = sc.querySelector('#dt-findstream');
  if (fsb) fsb.onclick = function () { playItem(it, nextUnwatched(it), dtAudio); };
  var batb = sc.querySelector('#dt-batch');
  if (batb) batb.onclick = function () { if (window.openBatchServers) openBatchServers(it, nextUnwatched(it), dtAudio); };
  var ml = sc.querySelector('#dt-manage-lists');
  if (ml) ml.onclick = function () { openListPicker(it); };
  sc.querySelectorAll('[data-dt-genre]').forEach(function (b) {
    b.onclick = function () {
      discGenre = b.dataset.dtGenre; discType = 'All'; discMode = 'browse'; discQ = '';
      closeDetail();
      setTimeout(function () { switchTab('discover', { force: true }); }, 160);
    };
  });
  sc.querySelectorAll('[data-rate]').forEach(function (b) {
    b.onclick = function () { setRating(it, Number(b.dataset.rate)); };
  });
  /* episodes */
  var seasonBtn = sc.querySelector('#dt-season');
  if (seasonBtn) seasonBtn.onclick = async function () {
    var seasons2 = [];
    (it.episodesList || []).forEach(function (e) { if (seasons2.indexOf(e.season) < 0) seasons2.push(e.season); });
    seasons2.sort(function (a, b) { return a - b; });
    var v2 = await pick('Season', seasons2.map(function (s) { return { label: 'Season ' + s, sub: (it.episodesList.filter(function (e) { return e.season === s; }).length + ' episodes'), value: s, checked: dtSeason === s }; }));
    if (v2 != null) { dtSeason = v2; renderDetail(); }
  };
  var partBtn = sc.querySelector('#dt-part');
  if (partBtn) partBtn.onclick = async function () {
    var tot = totalEps(it), parts = Math.ceil(tot / 12);
    var opts = [];
    for (var p = 1; p <= parts; p++) opts.push({ label: 'Part ' + p, sub: 'Episodes ' + ((p - 1) * 12 + 1) + '–' + Math.min(tot, p * 12), value: p, checked: dtPart === p });
    var v = await pick('Episodes', opts);
    if (v != null) { dtPart = v; renderDetail(); }
  };
  sc.querySelectorAll('[data-dt-play-ep]').forEach(function (b) {
    b.onclick = function () { playItem(it, Number(b.dataset.dtPlayEp), dtAudio); };
  });
  sc.querySelectorAll('[data-epwatch]').forEach(function (b) {
    b.onclick = function (e) {
      e.stopPropagation();
      var ep = Number(b.dataset.epwatch);
      var nowW = toggleWatched(it.id, ep);
      toast(nowW ? 'Episode ' + ep + ' marked as watched' : 'Episode ' + ep + ' marked as unwatched', 'Undo', function () { toggleWatched(it.id, ep); renderDetail(); });
      renderDetail();
    };
  });
  sc.querySelectorAll('[data-epdl]').forEach(function (b) {
    b.onclick = function (e) { e.stopPropagation(); addDownload(it, Number(b.dataset.epdl)); };
  });
  var markSeasonBtn = sc.querySelector('#dt-mark-season');
  if (markSeasonBtn) markSeasonBtn.onclick = function () {
    var targets = [];
    if (Array.isArray(it.episodesList) && it.episodesList.length) {
      targets = it.episodesList.filter(function (e) { return e.season === dtSeason; }).map(function (e) { return e.number; });
    } else {
      var tot3 = totalEps(it), per3 = 12, f3 = (dtPart - 1) * per3 + 1, t3 = Math.min(tot3, dtPart * per3);
      for (var e3 = f3; e3 <= t3; e3++) targets.push(e3);
    }
    if (!targets.length) return;
    var wset3 = watchedSet(it.id);
    var allW3 = targets.every(function (n) { return wset3[n]; });
    targets.forEach(function (n) { if (allW3 ? wset3[n] : !wset3[n]) toggleWatched(it.id, n); });
    toast(allW3 ? 'Marked unwatched' : 'Marked watched (' + targets.length + ' episodes)');
    renderDetail();
  };
  var epOrderBtn = sc.querySelector('#dt-ep-order');
  if (epOrderBtn) epOrderBtn.onclick = function () { dtEpDesc = !dtEpDesc; renderDetail(); };
  var shuffleBtn = sc.querySelector('#dt-shuffle-ep');
  if (shuffleBtn) shuffleBtn.onclick = function () {
    var epN = 1;
    if (Array.isArray(it.episodesList) && it.episodesList.length) {
      epN = it.episodesList[Math.floor(Math.random() * it.episodesList.length)].number;
    } else {
      epN = 1 + Math.floor(Math.random() * Math.max(1, totalEps(it)));
    }
    playItem(it, epN, dtAudio);
  };
}
function setRating(it, n) {
  S.ratings = S.ratings || {};
  if (S.ratings[String(it.id)] === n) delete S.ratings[String(it.id)];
  else S.ratings[String(it.id)] = n;
  save();
  var cur = S.ratings[String(it.id)] || 0;
  var stars = $('#dt-stars');
  if (stars) stars.innerHTML = starsHtml(it.id, cur);
  var txt = $('#dt-rating-txt');
  if (txt) txt.textContent = cur ? 'You rated this ' + cur + '/10' : 'Tap a star to rate this title';
  var rateBtn = $('#dt-rate');
  if (rateBtn) {
    rateBtn.classList.toggle('on', !!cur);
    var lbl = rateBtn.querySelector('.dt-round-lbl');
    if (lbl) lbl.textContent = cur ? cur + '/10' : 'Rate';
  }
  vibrate(10);
}
function shareItem(it) {
  var url = 'https://anilist.co/anime/' + it.id;
  var payload = { title: it.title, text: it.title, url: url };
  if (navigator.share) {
    navigator.share(payload).catch(function () {});
  } else if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(function () { toast('Link copied'); }, function () { toast('Copy failed — ' + url); });
  } else toast(url);
}
window.shareItem = shareItem;

/* list picker + rating sheets */
function openListPicker(it) {
  function render() {
    var keys = allListKeys();
    var body = openSheet('Your lists',
      '<p style="color:var(--muted);font-size:13px;margin:0 6px 8px;line-height:1.5">Choose which lists “' + esc(it.title) + '” belongs to.</p>' +
      keys.map(function (l) {
        var inside = inList(l.key, it.id);
        return '<button type="button" class="sheet-row ripple" data-listtoggle="' + esc(l.key) + '">' +
          '<span class="sr-icon">' + ICO.bookmark + '</span>' +
          '<span class="sr-txt"><b>' + esc(l.label) + '</b><small>' + listItems(l.key).length + ' titles</small></span>' +
          (inside ? '<span class="sheet-check">✓</span>' : '') + '</button>';
      }).join('') +
      '<button type="button" class="sheet-row ripple" id="lp-new"><span class="sr-icon">' + ICO.plus + '</span><span class="sr-txt"><b>New list</b><small>Create a list and add this title to it</small></span></button>');
    body.querySelectorAll('[data-listtoggle]').forEach(function (b) {
      b.onclick = function () {
        var key = b.dataset.listtoggle;
        var lbl = (allListKeys().find(function (l) { return l.key === key; }) || {}).label || 'list';
        if (inList(key, it.id)) { listRemove(key, it.id); toast('Removed from ' + lbl); }
        else { listAdd(key, it); toast('Added to ' + lbl); }
        vibrate(8);
        render();
        refreshAfterListChange(it.id);
      };
    });
    var nw = body.querySelector('#lp-new');
    if (nw) nw.onclick = async function () {
      var name = await showDialog({ title: 'New list', input: true, placeholder: 'List name', okLabel: 'Create & add' });
      if (name) {
        state.lists.custom = state.lists.custom || [];
        state.lists.custom.push({ name: name, items: [snap(it)] });
        save();
        toast('Added to “' + name + '”');
        render(); refreshAfterListChange(it.id);
      }
    };
  }
  render();
}
function openRateSheet(it) {
  var cur = (S.ratings || {})[String(it.id)] || 0;
  var body = openSheet('Rate this title',
    '<div style="text-align:center;padding:10px 0 2px"><img src="' + esc(it.cover) + '" alt="" style="width:84px;border-radius:12px;border:1px solid var(--line)">' +
    '<b style="display:block;margin-top:12px;font-size:16px">' + esc(it.title) + '</b>' +
    '<small id="rate-sheet-txt" style="color:var(--muted);display:block;margin-top:4px">' + (cur ? 'Your rating: ' + cur + '/10' : 'Tap a star') + '</small></div>' +
    '<div class="stars" id="rate-sheet-stars" style="margin-top:10px">' + starsHtml(it.id, cur) + '</div>' +
    '<div style="display:flex;gap:9px;margin-top:20px"><button type="button" class="btn-ghost ripple" id="rate-clear" style="flex:1">Clear rating</button>' +
    '<button type="button" class="btn-primary ripple" id="rate-done" style="flex:1">Done</button></div>');
  body.querySelectorAll('[data-rate]').forEach(function (b) {
    b.onclick = function () {
      setRating(it, Number(b.dataset.rate));
      var now = (S.ratings || {})[String(it.id)] || 0;
      var stars = body.querySelector('#rate-sheet-stars');
      if (stars) stars.innerHTML = starsHtml(it.id, now);
      var t = body.querySelector('#rate-sheet-txt');
      if (t) t.textContent = now ? 'Your rating: ' + now + '/10' : 'Tap a star';
    };
  });
  body.querySelector('#rate-clear').onclick = function () {
    delete S.ratings[String(it.id)]; save(); setRating(it, (S.ratings[String(it.id)] || 0));
    openRateSheet(it);
  };
  body.querySelector('#rate-done').onclick = function () { closeSheet(); };
}
function refreshAfterListChange(id) {
  /* sync any visible add-to-list buttons (hero + etc.) without a full re-render */
  var icons = window.ICO || {};
  $$('[data-addlist]').forEach(function (b) {
    if (String(b.dataset.addlist) !== String(id)) return;
    var on = inList('favourites', id);
    b.classList.toggle('on', on);
    if (icons.check && icons.plus) b.innerHTML = on ? icons.check : icons.plus;
    b.setAttribute('aria-label', on ? 'Remove from My List' : 'Add to My List');
  });
  if (dtOpenFlag && dtItem && String(dtItem.id) === String(id)) renderDetail();
  if (curTab === 'library') renderLibrary();
}
window.refreshAfterListChange = refreshAfterListChange;

/* long-press / context item actions */
function openItemActions(id) {
  var it = findItem(id); if (!it) return;
  it = reg(it);
  var fav = inList('favourites', it.id);
  var nextEp = nextUnwatched(it);
  var body = openSheet(it.title,
    '<div style="display:flex;gap:13px;align-items:center;padding:4px 6px 12px"><img src="' + esc(it.cover) + '" alt="" style="width:52px;height:70px;border-radius:10px;object-fit:cover">' +
    '<div style="min-width:0"><b style="font-size:15px;display:block;line-height:1.35">' + esc(it.title) + '</b>' +
    '<small style="color:var(--muted);font-size:12px">' + [it.year, it.format, it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small></div></div>' +
    row('ia-play', ICO.play, 'Play episode ' + nextEp, it.episodes === 1 ? 'Play the movie' : 'Resume from where you left off') +
    row('ia-details', ICO.search, 'Open details', 'Episodes, cast and your lists') +
    row('ia-list', fav ? ICO.check : ICO.plus, fav ? 'Remove from My List' : 'Add to My List', '') +
    row('ia-download', ICO.download, 'Download episode ' + nextEp, 'Save for offline watching') +
    row('ia-share', ICO.share, 'Share', 'Copy the AniList link') +
    row('ia-openlink', ICO.eye, 'Open on AniList', 'anilist.co/anime/' + it.id));
  function row(act, icon, title, sub) {
    return '<button type="button" class="sheet-row ripple" data-ia="' + act + '">' + '<span class="sr-icon">' + icon + '</span><span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span></button>';
  }
  body.querySelectorAll('[data-ia]').forEach(function (b) {
    b.onclick = function () {
      var act = b.dataset.ia;
      closeSheet();
      if (act === 'ia-play') setTimeout(function () { playItem(it, nextEp, S.audio); }, 160);
      else if (act === 'ia-details') setTimeout(function () { openDetail(it.id); }, 160);
      else if (act === 'ia-list') {
        if (fav) { var g = listRemove('favourites', it.id); toast('Removed from My List', 'Undo', function () { if (g) listAdd('favourites', g); refreshAfterListChange(it.id); }); }
        else { listAdd('favourites', it); toast('Added to My List'); }
        refreshAfterListChange(it.id);
      } else if (act === 'ia-download') addDownload(it, nextEp);
      else if (act === 'ia-share') shareItem(it);
      else if (act === 'ia-openlink') window.open('https://anilist.co/anime/' + it.id, '_blank');
    };
  });
}
window.openItemActions = openItemActions;

/* engine connection pill */
function updateConnPill(r) {
  ENG.ok = r.ok; ENG.ms = r.ms; if (r.stats) ENG.stats = r.stats;
  var dot = $('#conn-pill .conn-dot'), txt = $('#conn-text');
  if (dot) dot.className = 'conn-dot ' + (r.ok ? 'ok' : 'bad');
  if (txt) txt.textContent = r.ok ? 'Engine connected · ' + r.ms + ' ms' : 'Engine offline';
  var ev = $('#set-engine-val');
  if (ev) ev.textContent = r.ok ? 'Connected · ' + r.ms + ' ms · via local proxy' : 'Offline — engine on :8792 not answering';
}
window.updateConnPill = updateConnPill;

/* ---------- init ---------- */
function initApp() {
  /* splash timers first: never let a later init failure strand the user
     on the splash/black screen. */
  var splashAt = Date.now(), catDone = false;
  var splashStatusEl = $('#splash-status');
  if (splashStatusEl) splashStatusEl.textContent = 'Starting';
  function tryHideSplash(force) {
    var sp = $('#splash');
    if (!sp) return;
    if (!force && (!catDone || Date.now() - splashAt < 800)) { setTimeout(function () { tryHideSplash(false); }, 160); return; }
    sp.classList.add('hide');
    if (window.showPicker) showPicker();
    setTimeout(function () { if (sp.parentElement) sp.remove(); }, 620);
  }
  setTimeout(function () { tryHideSplash(false); }, 820);
  setTimeout(function () { tryHideSplash(true); }, 3400);
  /* registry seed from stored snapshots */
  ['favourites', 'watching', 'plan', 'completed', 'dropped'].forEach(function (k) { (state.lists[k] || []).forEach(reg); });
  (state.lists.custom || []).forEach(function (c) { (c.items || []).forEach(reg); });
  (state.continue || []).forEach(function (c) { reg(c.item); });
  (state.history || []).forEach(function (h) { reg(h.item); });
  (state.downloads || []).forEach(function (d) { reg(d.item); });
  (state.notifs || []).forEach(function (n) { if (n.item) reg(n.item); });
  if (!S.profiles || !S.profiles.length) S.profiles = [(S.profile && S.profile.name) || 'Guest'];
  state.watchedEps = state.watchedEps || {};
  state.detailTab = state.detailTab || {};
  state.ui = state.ui || {};

  buildNav();
  applyPrefs();
  renderPicker();
  populatePickerBg();
  /* picker stays hidden unless showPicker() opens it (multi-profile only) */
  switchTab('home', { force: true });
  /* toolbar */
  var bell = $('#btn-tb-bell'); if (bell) bell.onclick = function () { openNotifsSheet(); };
  var refBtn = $('#btn-tb-refresh');
  if (refBtn) refBtn.onclick = function () {
    toast('Refreshing…');
    loadCatalog().then(function () {
      if (curTab === 'home') renderHome();
      if (curTab === 'discover') renderDiscover();
      if (curTab === 'library') renderLibrary();
      if (curTab === 'downloads') renderDownloads();
      toast('Refreshed');
    });
  };
  var av = $('#btn-tb-avatar'); if (av) av.onclick = function () { openProfileSheet(); };
  var rp = $('#rail-profile'); if (rp) rp.onclick = function () { openProfileSheet(); };
  var tsh = $('#btn-tb-search');
  if (tsh) tsh.onclick = function () { switchTab('discover', { force: true, focusSearch: true }); };
  var rndBtn = $('#btn-tb-random');
  if (rndBtn) rndBtn.onclick = function () {
    var pool = [].concat(CAT.trending, CAT.popular, CAT.top, CAT.movies).filter(Boolean);
    if (!pool.length) { toast('Catalog still loading — try again in a moment'); return; }
    var pickIt = reg(pool[Math.floor(Math.random() * pool.length)]);
    openDetail(pickIt.id);
  };
  var tsi = $('#tb-search-input');
  if (tsi) {
    var deb = null;
    tsi.addEventListener('input', function () {
      clearTimeout(deb);
      deb = setTimeout(function () {
        if (curTab !== 'discover') switchTab('discover', { force: true });
        setDiscQuery(tsi.value);
      }, 450);
    });
    tsi.addEventListener('keydown', function (e) { if (e.key === 'Enter') { clearTimeout(deb); switchTab('discover', { force: true }); setDiscQuery(tsi.value); } });
  }
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = /INPUT|TEXTAREA|SELECT/.test(tag);
    if (window.playerIsOpen && playerIsOpen()) return; /* player handles its own keys */
    if (e.key === 'Escape') {
      if (sheetOpen()) closeSheet();
      else if (dtOpenFlag) closeDetail();
      return;
    }
    if (typing) return;
    if (e.key === '/') { e.preventDefault(); switchTab('discover', { force: true, focusSearch: true }); }
    var tabs = ['home', 'discover', 'library', 'downloads', 'settings'];
    var n = Number(e.key);
    if (n >= 1 && n <= 5 && !dtOpenFlag) switchTab(tabs[n - 1]);
  });
  window.addEventListener('offline', function () { toast('You’re offline — downloads and lists still work'); updateConnPill({ ok: false, ms: 0 }); });
  window.addEventListener('online', function () { toast('Back online'); enginePing().then(updateConnPill); });
  enginePing().then(updateConnPill);
  setInterval(function () { enginePing().then(updateConnPill); }, 45000);
  refreshBadges();
  loadCatalog().then(function () {
    catDone = true;
    if (splashStatusEl) splashStatusEl.textContent = 'Ready';
    if (curTab === 'home') renderHome();
    if (curTab === 'discover') renderDiscover();
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initApp);
else initApp();

/* ---------- API pack / site import / external imports ---------- */
function refreshPackStatus(el) {
  var b = window.NetszsuShell || null;
  var v = '';
  try { v = b && b.packVersion ? String(b.packVersion() || '') : ''; } catch (e) {}
  el.textContent = v
    ? 'Bundled pack ' + v + '. Update applies the newest pack and restarts the engine.'
    : 'Place a pack ZIP in Download and run netsuzu update-api or import-api in Termux, or open the Android app to update/import here.';
}
function openImportSitesSheet() {
  var body = openSheet('Import stream sites',
    '<p style="color:var(--muted);font-size:13px;line-height:1.55;margin:2px 4px 12px">Paste a directory URL (a page listing many sites) or a single site URL. Directory imports follow the page and add every site found.</p>' +
    '<input id="imp-url" type="url" value="https://everythingmoe.com" spellcheck="false" placeholder="https://…"' +
    ' style="width:100%;height:48px;border-radius:12px;background:var(--panel2);border:1px solid var(--line2);padding:0 14px;color:var(--text);font-size:14px;outline:none;margin-bottom:12px">' +
    '<div style="display:flex;gap:9px"><button type="button" class="btn-primary ripple" id="imp-go" style="flex:1">Import directory</button>' +
    '<button type="button" class="btn-ghost ripple" id="imp-single" style="flex:1">Import as single site</button></div>' +
    '<p style="color:var(--muted2);font-size:11.5px;line-height:1.5;margin:12px 4px 0">Imported sites follow your current content mode (' + esc(S.contentMode || 'anime') + '). You can enable or disable each site in the list below.</p>');
  async function doImport(single) {
    var input = body.querySelector('#imp-url');
    var url = (input.value || '').trim();
    if (!/^https?:\/\//i.test(url)) { toast('Enter a valid URL'); return; }
    var mode = S.contentMode === 'live' ? 'live' : 'anime';
    var payload = single
      ? { sites: [{ name: (url.replace(/^https?:\/\//i, '').split('/')[0]), url: url }], mode: mode }
      : { url: url, mode: mode };
    toast('Importing sites…');
    try {
      var data = await backendApi('/api/sites/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      closeSheet();
      toast('Imported ' + ((data && data.count) || 0) + ' site(s)');
      ENG.sites = [];
      if (curTab === 'settings') renderSettings();
    } catch (e) { toast('Import failed: ' + e.message); }
  }
  body.querySelector('#imp-go').onclick = function () { doImport(false); };
  body.querySelector('#imp-single').onclick = function () { doImport(true); };
}
async function importAniListUser() {
  var name = await showDialog({ title: 'Import AniList list', msg: 'Enter a public AniList username. Their anime lists will be merged into yours (existing titles are kept, no duplicates).', input: true, placeholder: 'AniList username', okLabel: 'Import lists' });
  if (!name) return;
  toast('Fetching “' + name + '”’s lists…');
  var q = 'query($u:String){ MediaListCollection(userName:$u,type:ANIME,sort:UPDATED_TIME_DESC){ lists{ name status entries{ status media{ id title{english romaji} coverImage{extraLarge} bannerImage averageScore format seasonYear episodes genres } } } } }';
  try {
    var res = await fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query: q, variables: { u: name } })
    }).then(function (r) { return r.json(); });
    var lists = (((res || {}).data || {}).MediaListCollection || {}).lists || [];
    if (!lists.length) { toast('No public lists found for “' + name + '”'); return; }
    var count = 0;
    var statusMap = { CURRENT: 'watching', PLANNING: 'plan', COMPLETED: 'completed', DROPPED: 'dropped', PAUSED: 'watching', REPEATING: 'watching' };
    lists.forEach(function (l) {
      var key = statusMap[l.status] || 'favourites';
      (l.entries || []).forEach(function (en) {
        var m = en.media; if (!m) return;
        var item = reg({
          id: String(m.id), title: (m.title && (m.title.english || m.title.romaji)) || '', english: m.title && m.title.english, romaji: m.title && m.title.romaji,
          cover: m.coverImage && m.coverImage.extraLarge, banner: m.bannerImage || '', score: m.averageScore ? Math.round(m.averageScore / 10) : null,
          format: m.format || '', year: m.seasonYear || null, episodes: m.episodes || 0, genres: m.genres || []
        });
        if (!inList(key, item.id)) { listAdd(key, item); count++; }
      });
    });
    save(); toast('Imported ' + count + ' titles from AniList');
    if (curTab === 'library') renderLibrary();
    if (curTab === 'home') renderHome();
  } catch (e) { toast('AniList import failed — check the username and connection'); }
}
function exportAniyomi() {
  var entries = [];
  allListKeys().forEach(function (l) {
    listItems(l.key).forEach(function (it) {
      entries.push({ title: it.title, url: 'https://anilist.co/anime/' + it.id, category: l.label });
    });
  });
  if (window.saveTextDownload && window.saveTextDownload('netszsu-aniyomi-library.json', JSON.stringify({ libraryEntries: entries }, null, 2))) return;
  var blob = new Blob([JSON.stringify({ libraryEntries: entries }, null, 2)], { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'netszsu-aniyomi-library.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  toast('Exported ' + entries.length + ' entries');
}
function parseTachiyomiBackup(bytes) {
  /* Minimal protobuf reader for Tachiyomi/Aniyomi backups.
     Varints here include 64-bit source ids (9-10 bytes): they must be
     consumed fully or every following field desyncs. Values are kept as
     JS numbers via multiply-accumulate (precise enough for lengths;
     ids are never used numerically). */
  function readVarint(buf, pos) {
    var v = 0, s = 0;
    while (pos < buf.length && s < 70) {
      var byte = buf[pos++];
      v += (byte & 0x7f) * Math.pow(2, s);
      if (!(byte & 0x80)) break;
      s += 7;
    }
    return [v, pos];
  }
  function parseMsg(buf, start, end) {
    var fields = {}, pos = start;
    while (pos < end) {
      var tk = readVarint(buf, pos); pos = tk[1];
      var field = Math.floor(tk[0] / 8), wire = tk[0] % 8;
      if (field === 0) break;
      if (wire === 0) {
        var v = readVarint(buf, pos); pos = v[1];
        (fields[field] = fields[field] || []).push(v[0]);
      } else if (wire === 2) {
        var l = readVarint(buf, pos); var len = l[0]; pos = l[1];
        if (len < 0 || pos + len > end) break;
        (fields[field] = fields[field] || []).push(buf.slice(pos, pos + len));
        pos += len;
      } else if (wire === 5) { pos += 4; }
      else if (wire === 1) { pos += 8; }
      else break;
    }
    return fields;
  }
  var decoder = null;
  try { decoder = new TextDecoder('utf-8', { fatal: false }); } catch (e) {}
  function strOf(b) {
    if (!b || typeof b === 'number' || !decoder) return '';
    try { return decoder.decode(b); } catch (e) { return ''; }
  }
  function isText(s) {
    if (!s || s.length < 2) return false;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c === 0xFFFD || (c < 32 && c !== 10 && c !== 9)) return false;
    }
    return true;
  }
  function entryFromMessage(f) {
    /* Old Tachiyomi BackupManga: 1=url(text) 2=title 3=source 4=thumbnailUrl.
       New Aniyomi BackupAnime:   1=sourceId(varint) 2=url 3=title 9=thumbnailUrl.
       The type of field 1 distinguishes the two layouts. */
    var first1 = (f[1] || [])[0];
    var isNew = typeof first1 === 'number';
    var title = '', url = '', cover = '';
    if (isNew) {
      title = strOf((f[3] || [])[0]); url = strOf((f[2] || [])[0]); cover = strOf((f[9] || [])[0]);
    } else {
      title = strOf((f[2] || [])[0]); url = strOf((f[1] || [])[0]); cover = strOf((f[4] || [])[0]);
    }
    if (!isText(title) || title.length <= 1) {
      /* heuristics fallback: shortest URL-free text field that is not a description */
      var cands = [];
      Object.keys(f).forEach(function (k) {
        var t = strOf((f[k] || [])[0]);
        if (isText(t) && t.length > 3 && t.indexOf('http') !== 0 && t.length < 200) cands.push(t);
      });
      cands.sort(function (a, b) { return a.length - b.length; });
      title = cands.length ? cands[0] : '';
    }
    if (!isText(title) || title.length <= 1) return null;
    cover = (cover && cover.indexOf('http') === 0) ? cover : '';
    if (!url && !cover) {
      var anyUrl = '';
      Object.keys(f).forEach(function (k) {
        if (anyUrl) return;
        var t = strOf((f[k] || [])[0]);
        if (t.indexOf('http') === 0) anyUrl = t;
      });
      url = anyUrl;
    }
    var urlLike = url && (url.indexOf('http') === 0 || url.indexOf('/') >= 0);
    if (!urlLike && !cover) return null; /* categories/sources have neither */
    return { title: title.trim(), url: String(url || '').trim(), cover: cover };
  }
  var out = [];
  var top = parseMsg(bytes, 0, bytes.length);
  Object.keys(top).sort(function (a, b) { return a - b; }).forEach(function (fn) {
    (top[fn] || []).forEach(function (raw) {
      if (typeof raw === 'number' || !raw.length) return;
      var ent = entryFromMessage(parseMsg(raw, 0, raw.length));
      if (ent) out.push(ent);
    });
  });
  return out;
}
function importAniyomiFile() {
  var fi = document.createElement('input');
  fi.type = 'file';
  fi.accept = '.json,.tachibk,.aniyomibk,application/json,application/octet-stream';
  fi.onchange = async function () {
    var f = fi.files && fi.files[0];
    if (!f) return;
    var entries = [];
    var isBinary = /\.(tachibk|aniyomibk)$/i.test(f.name);
    try {
      var buf = await f.arrayBuffer();
      var bytes = new Uint8Array(buf);
      if (!isBinary && bytes[0] === 0x1f && bytes[1] === 0x8b) isBinary = true;
      if (isBinary) {
        if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
          if (typeof DecompressionStream === 'undefined') { toast('This browser can’t decompress .tachibk backups'); return; }
          var ds = new DecompressionStream('gzip');
          var decompressed = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
          bytes = new Uint8Array(decompressed);
        }
        entries = parseTachiyomiBackup(bytes);
        if (!entries.length) { toast('No library entries found in that backup'); return; }
      } else {
        var parsed;
        try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { toast('That file isn’t a JSON library file'); return; }
        (function walk(node) {
          if (entries.length > 800 || !node || typeof node !== 'object') return;
          if (Array.isArray(node)) { node.forEach(walk); return; }
          var title = node.title || node.name;
          var url = node.url || node.link || node.anilistUrl || '';
          if (typeof title === 'string' && title) entries.push({ title: title, url: String(url || ''), cover: String(node.thumbnailUrl || node.cover || node.image || '') });
          Object.keys(node).forEach(function (k) { if (k !== 'title' && k !== 'name') walk(node[k]); });
        })(parsed);
      }
    } catch (e) {
      toast('Could not read that backup file');
      return;
    }
    /* Enrich AniList ids not already in the local registry, so imports
       land as real titles/covers instead of coverless stubs. */
    var missing = [], wantIds = {};
    entries.forEach(function (e) {
      var mm0 = String(e.url || '').match(/anilist\.co\/(?:anime|manga)\/(\d+)/);
      if (mm0 && !wantIds[mm0[1]] && !findItem(mm0[1])) { wantIds[mm0[1]] = 1; missing.push(mm0[1]); }
    });
    for (var bi = 0; bi < missing.length; bi++) {
      try {
        var byIdRes = await backendApi('/api/anilist/id/' + encodeURIComponent(missing[bi]));
        var biItem = byIdRes && byIdRes.item;
        if (biItem && biItem.id) reg(biItem);
      } catch (e2) { /* fall back to title stubs below */ }
    }
    var count = 0;
    var matchLookups = 0;
    for (var ei = 0; ei < entries.length; ei++) {
      var e = entries[ei];
      var m = String(e.url || '').match(/anilist\.co\/(?:anime|manga)\/(\d+)/);
      var item = m ? findItem(m[1]) : null;
      if (!item) {
        var byTitle = Object.keys(REG).map(function (k) { return REG[k]; }).find(function (x) { return x.title && x.title.toLowerCase() === String(e.title).trim().toLowerCase(); });
        item = byTitle || null;
      }
      if (!item && matchLookups < 80) {
        /* slug-based backups carry no AniList id: ask the engine to match by title */
        matchLookups++;
        try {
          var matchRes = await backendApi('/api/anilist/match?name=' + encodeURIComponent(e.title));
          var matched = matchRes && matchRes.item;
          if (matched && matched.id) item = reg(matched);
        } catch (e3) {}
      }
      if (!item) {
        var hid = 'imp' + Math.abs(String(e.title).split('').reduce(function (a, c) { return a * 31 + c.charCodeAt(0) | 0; }, 7) % 100000000);
        item = REG[hid] || reg({ id: hid, title: e.title, cover: e.cover || '', format: '', year: null });
      }
      if (item && !inList('favourites', item.id)) { listAdd('favourites', item); count++; }
    }
    save();
    toast(count ? 'Imported ' + count + ' titles into My List' : 'No new titles found in that file');
    if (curTab === 'library') renderLibrary();
  };
  fi.click();
}

/* ---------- live-action detail enrichment ---------- */
function fetchLiveDetail(it) {
  var path = null;
  if (/^cmtt/i.test(it.id) || it.cmId) path = '/api/cinemeta/id/' + encodeURIComponent(it.cmId || String(it.id).slice(2));
  else if (/^tv\d+/i.test(it.id) || it.tvId) path = '/api/tvmaze/id/' + encodeURIComponent(it.tvId || String(it.id).slice(2));
  if (!path) return;
  backendApi(path).then(function (d) {
    var item = d && d.item;
    if (!item || !dtItem || String(dtItem.id) !== String(it.id)) return;
    dtItem = reg(Object.assign({}, dtItem, item));
    if (dtOpenFlag) renderDetail();
  }).catch(function () {});
}

/* ---------- local files (server library) ---------- */
var LIBFILES = null, libFilesLoading = false;
function loadLibFiles() {
  if (LIBFILES || libFilesLoading) return;
  libFilesLoading = true;
  backendApi('/api/library').then(function (d) {
    LIBFILES = d || { items: [], root: '' };
    libFilesLoading = false;
    if (curTab === 'library' && (S.libSeg || 'lists') === 'files') renderLibrary();
  }).catch(function () {
    LIBFILES = { items: [], root: '', error: true };
    libFilesLoading = false;
    if (curTab === 'library' && (S.libSeg || 'lists') === 'files') renderLibrary();
  });
}
function fmtSize(bytes) {
  var mb = (bytes || 0) / 1048576;
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB';
  return Math.round(mb) + ' MB';
}
function filesHtml() {
  if (!LIBFILES) {
    loadLibFiles();
    return '<div class="list-rows" style="padding-top:14px">' + skeletonCards(4) + '</div>';
  }
  var items = LIBFILES.items || [];
  if (LIBFILES.error) {
    return '<div class="empty-state"><div class="es-icon">' + ICO.list + '</div><b>Couldn’t load local files</b><p>The engine didn’t answer. Your other library sections still work.</p><button type="button" class="btn-primary" id="files-retry">Try again</button></div>';
  }
  if (!items.length) {
    return '<div class="empty-state"><div class="es-icon">' + ICO.list + '</div><b>No local media files</b><p>No local media files found in the folder this server was started with. Start the player with a folder of videos to browse them here.</p>' +
      (LIBFILES.root ? '<small style="color:var(--muted2)">' + esc(LIBFILES.root) + '</small>' : '') + '</div>';
  }
  var groups = [], bySeries = {};
  items.forEach(function (it, idx) {
    var key = it.series || 'Other';
    if (!bySeries[key]) { bySeries[key] = []; groups.push({ name: key, items: [] }); }
    bySeries[key].push({ it: it, idx: idx });
  });
  var html = '<div class="tool-row"><span style="color:var(--muted);font-size:12.5px;font-weight:600">' + items.length + ' files on this server' + (LIBFILES.root ? ' · ' + esc(LIBFILES.root.split('/').slice(-2).join('/')) : '') + '</span></div>';
  groups.forEach(function (g) {
    html += '<div class="section-head" style="margin-top:18px"><h2 style="font-size:15px">' + esc(g.name) + '</h2><span style="color:var(--muted);font-size:12px">' + g.items.length + '</span></div><div style="padding:0 var(--pad)"><div class="group-list" style="margin:0">';
    g.items.forEach(function (e) {
      var it = e.it;
      var pr = LIBFILES.progress && LIBFILES.progress[it.id];
      var pct = pr && pr.duration ? Math.min(100, Math.round(pr.position / pr.duration * 100)) : 0;
      var meta = [it.season ? 'Season ' + it.season : '', it.episode ? 'Episode ' + it.episode : '', fmtSize(it.size), it.subtitle ? 'Subtitles included' : ''].filter(Boolean).join(' · ');
      html += '<div class="group-row"><span class="list-thumb wide pc-img noimg" data-letter="' + esc((it.title || '?')[0].toUpperCase()) + '" style="display:flex;align-items:center;justify-content:center"></span>' +
        '<span class="list-txt"><b>' + esc(it.title || it.name) + '</b><small>' + esc(meta) + '</small>' +
        (pct ? '<span class="progress-line"><i style="width:' + pct + '%"></i></span>' : '') + '</span>' +
        '<span class="list-actions"><button type="button" class="mini-btn" data-localplay="' + e.idx + '" aria-label="Play file">' + ICO.play + '</button></span></div>';
    });
    html += '</div></div>';
  });
  return html;
}
function bindFiles(root) {
  var retry = root.querySelector('#files-retry');
  if (retry) retry.onclick = function () { LIBFILES = null; libFilesLoading = false; renderLibrary(); };
  root.querySelectorAll('[data-localplay]').forEach(function (b) {
    b.onclick = function () {
      if (!LIBFILES || !window.playLocalFile) return;
      var file = LIBFILES.items[Number(b.dataset.localplay)];
      if (!file) return;
      var siblings = LIBFILES.items.filter(function (x) { return (x.series || 'Other') === (file.series || 'Other'); });
      playLocalFile(file, siblings, siblings.indexOf(file));
    };
  });
}

/* ---------- MyAnimeList import (via Jikan, public lists) ---------- */
async function importMALUser() {
  var name = await showDialog({ title: 'Import MyAnimeList list', msg: 'Enter a public MyAnimeList username. Their anime lists will be matched to catalog titles by MAL ID where possible and merged into yours (no duplicates). Private profiles can’t be read.', input: true, placeholder: 'MyAnimeList username', okLabel: 'Import lists' });
  if (!name) return;
  toast('Fetching “' + name + '”’s MAL lists…');
  var res;
  try {
    var r = await fetch('https://api.jikan.moe/v4/users/' + encodeURIComponent(name) + '/animelists');
    if (!r.ok) throw new Error('http ' + r.status);
    res = await r.json();
  } catch (e) {
    toast('Couldn’t fetch that MAL profile — private, wrong name, or rate-limited');
    return;
  }
  var found = [];
  var seen = {};
  (function walk(node, statusHint) {
    if (!node || typeof node !== 'object' || found.length > 400) return;
    if (Array.isArray(node)) { node.forEach(function (x) { walk(x, statusHint); }); return; }
    var malId = node.mal_id || node.malId || node.malID;
    var title = node.title || node.name;
    var st = String(node.status || node.watching_status || statusHint || '').toLowerCase();
    if (malId && title && !seen[malId] && (st || node.score !== undefined || node.progress !== undefined)) {
      seen[malId] = 1;
      found.push({ malId: Number(malId), title: String(title), status: st });
    }
    Object.keys(node).forEach(function (k) { if (k !== 'image_url' && k !== 'images') walk(node[k], node.status || statusHint); });
  })(res.data || res, '');
  if (!found.length) { toast('No readable anime entries on that MAL profile'); return; }
  var entries = found.slice(0, 150);
  function statusKey(st) {
    st = String(st || '').toLowerCase();
    if (st.indexOf('complet') >= 0) return 'completed';
    if (st.indexOf('drop') >= 0) return 'dropped';
    if (st.indexOf('plan') >= 0) return 'plan';
    if (st.indexOf('watch') >= 0 || st.indexOf('hold') >= 0 || st.indexOf('repeat') >= 0) return 'watching';
    return 'favourites';
  }
  function gqlByMal(ids) {
    var fields = 'id title{english romaji} coverImage{extraLarge large color} bannerImage averageScore format seasonYear episodes genres';
    var aliases = ids.map(function (id, i) { return 'a' + i + ': Media(idMal:' + Number(id) + ',type:ANIME){ ' + fields + ' }'; }).join(' ');
    return fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query: 'query { ' + aliases + ' }' })
    }).then(function (r) { return r.json(); }).then(function (d) { return (d && d.data) || {}; });
  }
  var byMal = {};
  for (var i = 0; i < entries.length; i += 40) {
    var chunk = entries.slice(i, i + 40);
    try {
      var data = await gqlByMal(chunk.map(function (e) { return e.malId; }));
      chunk.forEach(function (e, j) { if (data['a' + j]) byMal[e.malId] = data['a' + j]; });
    } catch (e) { /* fall back to title snapshots below */ }
  }
  var count = 0;
  entries.forEach(function (e) {
    var m = byMal[e.malId];
    var item = null;
    if (m) {
      item = reg({
        id: String(m.id), title: (m.title && (m.title.english || m.title.romaji)) || e.title,
        english: m.title && m.title.english, romaji: m.title && m.title.romaji,
        cover: m.coverImage && m.coverImage.extraLarge, banner: m.bannerImage || '',
        score: m.averageScore ? Math.round(m.averageScore / 10) : null,
        format: m.format || '', year: m.seasonYear || null, episodes: m.episodes || 0,
        genres: m.genres || [], color: (m.coverImage && m.coverImage.color) || ''
      });
    }
    if (!item) item = reg({ id: 'mal' + e.malId, title: e.title, cover: '', format: '', year: null });
    var key = statusKey(e.status);
    if (!inList(key, item.id)) { listAdd(key, item); count++; }
  });
  save();
  toast('Imported ' + count + ' titles from MyAnimeList' + (entries.length < found.length ? ' (first ' + entries.length + ')' : ''));
  if (curTab === 'library') renderLibrary();
  if (curTab === 'home') renderHome();
}

/* ---------- who's watching (launch profile picker) ---------- */
var pickerManage = false;
function avColor(name) {
  var h = 0, s = String(name || '?');
  for (var i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return 'hsl(' + (h % 360) + ' 72% 66%)';
}
function renderPicker() {
  var grid = $('#picker-grid');
  if (!grid) return;
  S.profiles = (S.profiles && S.profiles.length) ? S.profiles : [(S.profile && S.profile.name) || 'Guest'];
  var cur = S.profile && S.profile.name;
  grid.innerHTML = S.profiles.map(function (name, idx) {
    return '<button type="button" class="picker-tile ripple' + (name === cur ? ' current' : '') + '" data-picker="' + esc(name) + '" style="--i:' + idx + '">' +
      '<span class="picker-av" style="background:' + avColor(name) + '">' + esc((String(name).trim()[0] || 'G').toUpperCase()) +
      (pickerManage ? '<span class="picker-edit">' + ico('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', 14) + '</span>' : '') +
      '</span><span class="picker-name">' + esc(name) + '</span><span class="picker-mode">' + esc(profileModeLabel(name)) + '</span></button>';
  }).join('') +
    '<button type="button" class="picker-tile picker-add ripple" id="picker-add"><span class="picker-av">+</span><span class="picker-name">Add profile</span></button>';
  grid.querySelectorAll('[data-picker]').forEach(function (b) {
    b.onclick = function () {
      if (pickerManage) openProfileManage(b.dataset.picker);
      else selectProfile(b.dataset.picker);
    };
  });
  var add = grid.querySelector('#picker-add');
  if (add) add.onclick = async function () {
    var name = await showDialog({ title: 'New profile', msg: 'Name the new profile. It gets its own avatar colour and spot on this screen.', input: true, placeholder: 'e.g. Alex', okLabel: 'Create profile' });
    if (name) {
      if (S.profiles.indexOf(name) < 0) S.profiles.push(name);
      setProfileMode(name, await pickProfileMode());
      save(); renderPicker();
      toast('Profile “' + name + '” added — tap it to watch');
    }
  };
  var manageBtn = $('#picker-manage');
  if (manageBtn) {
    manageBtn.textContent = pickerManage ? 'Done' : 'Manage profiles';
    manageBtn.onclick = function () { pickerManage = !pickerManage; renderPicker(); };
  }
}
function populatePickerBg(force) {
  var track = $('#picker-bg-inner');
  if (!track || (track.childElementCount && !force)) return;
  var covers = [];
  Object.keys(REG).forEach(function (k) {
    var c = REG[k] && REG[k].cover;
    if (c && covers.indexOf(c) < 0) covers.push(c);
  });
  if (!covers.length) return;
  var html = '';
  for (var i = 0; i < 16; i++) html += '<img src="' + esc(covers[i % covers.length]) + '" alt="" loading="eager">';
  track.innerHTML = html;
}
function showPicker() {
  var pg = $('#pickerPage');
  if (!pg) return;
  populatePickerBg(true);
  renderPicker();
  pg.hidden = false;
  requestAnimationFrame(function () { requestAnimationFrame(function () { pg.classList.add('show'); }); });
}
/* ---------- per-profile data ----------
   Each profile owns its lists/history/continue/ratings/watched/downloads.
   Preferences (theme, quality, ...) stay shared. The live fields always
   hold the current profile's data; switching stashes/loads them. */
var PROFILE_FIELDS = ['lists', 'ratings', 'watchedEps', 'history', 'continue', 'downloads', 'downloadJobs', 'notifs', 'recentSearches'];
function profileFreshField(k) {
  if (k === 'lists') return { favourites: [], watching: [], plan: [], completed: [], dropped: [], custom: [] };
  if (k === 'ratings' || k === 'watchedEps') return {};
  return [];
}
function stashProfileData(name) {
  if (!name) return;
  state.profileData = state.profileData || {};
  var spec = {};
  try {
    PROFILE_FIELDS.forEach(function (k) {
      spec[k] = JSON.parse(JSON.stringify(state[k] === undefined ? profileFreshField(k) : state[k]));
    });
  } catch (e) { return; }
  spec.contentMode = state.contentMode || 'anime';
  state.profileData[name] = spec;
}
function profileModeLabel(name) {
  var m = (name === S.profile.name)
    ? (S.contentMode || 'anime')
    : (((state.profileData || {})[name] || {}).contentMode || 'anime');
  return { anime: 'Anime', live: 'Movies & TV', everything: 'Everything' }[m] || 'Anime';
}
function loadProfileData(name) {
  var spec = (state.profileData || {})[name] || {};
  PROFILE_FIELDS.forEach(function (k) {
    if (spec[k] === undefined) state[k] = profileFreshField(k);
    else { try { state[k] = JSON.parse(JSON.stringify(spec[k])); } catch (e) { state[k] = profileFreshField(k); } }
  });
  if (window.normalizeLists) window.normalizeLists();
  if (window.dedupeProgress) window.dedupeProgress();
  if (spec.contentMode) state.contentMode = spec.contentMode;
}
function seedRegistryFromLists() {
  ['favourites', 'watching', 'plan', 'completed', 'dropped'].forEach(function (k) { (state.lists[k] || []).forEach(reg); });
  (state.lists.custom || []).forEach(function (c) { (c.items || []).forEach(reg); });
  (state.continue || []).forEach(function (c) { reg(c.item); });
  (state.history || []).forEach(function (h) { reg(h.item); });
  (state.downloads || []).forEach(function (d) { reg(d.item); });
}
function switchProfile(name) {
  if (!name) return;
  S.profiles = (S.profiles && S.profiles.length) ? S.profiles : [(S.profile && S.profile.name) || 'Guest'];
  if (S.profiles.indexOf(name) < 0) S.profiles.push(name);
  var modeBefore = S.contentMode || 'anime';
  if (name !== S.profile.name) {
    stashProfileData(S.profile.name);
    S.profile.name = name;
    loadProfileData(name);
    if (dtOpenFlag) closeDetail(true);
  }
  if (!state.profileData) state.profileData = {};
  save();
  applyPrefs();
  seedRegistryFromLists();
  var modeChanged = (S.contentMode || 'anime') !== modeBefore;
  if (modeChanged && typeof loadCatalog === 'function') {
    loadCatalog().then(function () {
      if (curTab === 'home') renderHome();
      if (curTab === 'discover') renderDiscover();
    });
  }
  if (curTab === 'home') renderHome();
  if (curTab === 'library') renderLibrary();
  if (curTab === 'downloads') renderDownloads();
  if (curTab === 'settings') renderSettings();
  if (typeof renderPicker === 'function') renderPicker();
  refreshBadges();
}
window.switchProfile = switchProfile;
async function pickProfileMode() {
  var v = await pick('Profile for', [
    { label: 'Anime', sub: 'Anime catalog, lists and history', value: 'anime', checked: (S.contentMode || 'anime') === 'anime' },
    { label: 'Movies & TV', sub: 'Live-action movies and shows', value: 'live', checked: S.contentMode === 'live' },
    { label: 'Everything', sub: 'Anime and movies in one profile', value: 'everything', checked: S.contentMode === 'everything' }
  ]);
  return v == null ? (S.contentMode || 'anime') : v;
}
function setProfileMode(name, mode) {
  state.profileData = state.profileData || {};
  state.profileData[name] = Object.assign({}, state.profileData[name] || {}, { contentMode: mode });
}
function selectProfile(name) {
  switchProfile(name);
  if (curTab === 'settings') renderSettings();
  var pg = $('#pickerPage');
  if (pg) {
    pg.classList.add('hide');
    setTimeout(function () { pg.hidden = true; pg.classList.remove('show', 'hide'); }, 470);
  }
  pickerManage = false;
}
function openProfileManage(name) {
  var body = openSheet(name,
    '<button type="button" class="sheet-row ripple" id="pm-rename"><span class="sr-icon">' + ico('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', 19) + '</span><span class="sr-txt"><b>Rename profile</b></span></button>' +
    '<button type="button" class="sheet-row ripple" id="pm-delete"><span class="sr-icon" style="color:var(--danger)">' + ICO.trash + '</span><span class="sr-txt"><b style="color:var(--danger)">Delete profile</b></span></button>');
  body.querySelector('#pm-rename').onclick = async function () {
    var nn = await showDialog({ title: 'Rename profile', input: true, value: name, okLabel: 'Save name' });
    if (nn) {
      S.profiles = S.profiles.map(function (p) { return p === name ? nn : p; });
      if (state.profileData && state.profileData[name] && !state.profileData[nn]) state.profileData[nn] = state.profileData[name];
      if (state.profileData) delete state.profileData[name];
      if (S.profile.name === name) S.profile.name = nn;
      save(); applyPrefs(); closeSheet(); renderPicker();
    }
  };
  body.querySelector('#pm-delete').onclick = async function () {
    if (!(await confirmDialog('Delete profile?', '“' + name + '” and its own lists and history will be removed.', 'Delete profile'))) return;
    var wasCurrent = S.profile.name === name;
    S.profiles = S.profiles.filter(function (p) { return p !== name; });
    if (!S.profiles.length) S.profiles = ['Guest'];
    if (state.profileData) delete state.profileData[name];
    if (wasCurrent) {
      S.profile.name = S.profiles[0];
      loadProfileData(S.profiles[0]);
    }
    save(); applyPrefs(); closeSheet(); renderPicker();
    if (curTab === 'library') renderLibrary(); else if (curTab === 'home') renderHome();
    refreshBadges();
    toast('Profile deleted');
  };
}
window.showPicker = showPicker;
