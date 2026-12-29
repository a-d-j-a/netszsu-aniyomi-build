function ico(paths, size) {
  return '<svg width="' + (size || 21) + '" height="' + (size || 21) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
}
function icoFill(paths, size) {
  return '<svg width="' + (size || 21) + '" height="' + (size || 21) + '" viewBox="0 0 24 24" fill="currentColor">' + paths + '</svg>';
}
var ICO = {
  home: ico('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>'),
  compass: ico('<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>'),
  bookmark: ico('<path d="M6 3h12v18l-6-4.5L6 21z"/>'),
  download: ico('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 21h16"/>'),
  sliders: ico('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>'),
  play: icoFill('<path d="M8 5v14l11-7z"/>', 20),
  playLg: icoFill('<path d="M8 5v14l11-7z"/>', 24),
  plus: ico('<path d="M12 5v14M5 12h14"/>', 20),
  check: ico('<path d="m4.5 12.5 5 5 10-11"/>', 20),
  x: ico('<path d="M5 5l14 14M19 5 5 19"/>', 18),
  chevR: ico('<path d="m9 5 7 7-7 7"/>', 18),
  star: icoFill('<path d="M12 2.6l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5L12 17.5l-5.8 3.05 1.1-6.5L2.6 9.45l6.5-.95z"/>', 18),
  share: ico('<circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="6" r="2.6"/><circle cx="18" cy="18" r="2.6"/><path d="m8.3 10.8 7.4-3.6M8.3 13.2l7.4 3.6"/>', 20),
  trash: ico('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>', 19),
  clock: ico('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>', 19),
  back: ico('<path d="m14.5 5-7 7 7 7"/>', 22),
  pause: icoFill('<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>', 19),
  eye: ico('<path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z"/><circle cx="12" cy="12" r="3"/>', 19),
  grid: ico('<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>', 19),
  list: ico('<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>', 19),
  mic: ico('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>', 19),
  search: ico('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>', 19),
  user: ico('<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a8 8 0 0 1 15 0"/>', 22),
  bell: ico('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>', 19)
};
window.ICO = ICO; window.ico = ico; window.icoFill = icoFill;/* netszsu UI v3 — classic-inspired redesign (served at /v3). Shares the
   v2 core (state, sheets, downloads, progress) and the proven player. */
'use strict';
var ENG = { ok: false, ms: 0, stats: {}, sites: [] };
var UIV = window.__UIVARIANT || 'pixel';
var REG = {};
function reg(it) {
  if (!it || !it.id) return it;
  var s = snap(it);
  s.score = s.score == null ? null : Number(s.score);
  s.year = s.year ? Number(s.year) : null;
  REG[String(s.id)] = Object.assign(REG[String(s.id)] || {}, s);
  return REG[String(s.id)];
}
window.reg = reg;
function findItem(id) {
  id = String(id);
  if (REG[id]) return REG[id];
  var pools = [CAT.trending, CAT.popular, CAT.top, CAT.movies, CAT.upcoming, CAT.airing];
  for (var i = 0; i < pools.length; i++) {
    var hit = (pools[i] || []).find(function (x) { return String(x.id) === id; });
    if (hit) return reg(hit);
  }
  var all = [].concat(listItems('favourites'), listItems('watching'), listItems('plan'), listItems('completed'), listItems('dropped'),
    (state.continue || []).map(function (c) { return c.item; }), (state.history || []).map(function (h) { return h.item; }));
  var hit2 = all.find(function (x) { return x && String(x.id) === id; });
  return hit2 ? reg(hit2) : null;
}
window.findItem = findItem;

var CAT = { trending: [], popular: [], top: [], movies: [], upcoming: [], airing: [] };
var POOL = [];
var catLoaded = false, catError = '';
function buildPool() {
  var seen = {}, out = [];
  [CAT.popular, CAT.trending, CAT.top, CAT.movies].forEach(function (arr) {
    (arr || []).forEach(function (it) { if (it && !seen[it.id]) { seen[it.id] = 1; out.push(it); } });
  });
  POOL = out;
}
window.buildPool = buildPool;
function loadCatalog() {
  if (window.setAppLoading) window.setAppLoading(true);
  var mode = S.contentMode || 'anime';
  function fetchInto(store, specs) {
    return Promise.all(specs.map(function (sp) {
      return backendApi(sp[1]).then(function (d) { store[sp[0]] = (d.items || []).map(reg); return true; })
        .catch(function () { store[sp[0]] = store[sp[0]] || []; return false; });
    }));
  }
  var animeSpecs = [['trending', '/api/anilist/trending'], ['popular', '/api/anilist/popular'], ['top', '/api/anilist/top'], ['movies', '/api/anilist/movies'], ['upcoming', '/api/anilist/upcoming'], ['airing', '/api/anilist/airing']];
  var liveSpecs = [['trending', '/api/tvmaze/schedule?limit=14'], ['popular', '/api/tvmaze/popular?limit=30'], ['movies', '/api/cinemeta/top?type=movie&limit=25'], ['airing', '/api/cinemeta/top?type=series&limit=25']];
  function finish(okFlags) {
    catLoaded = true;
    if (window.setAppLoading) window.setAppLoading(false);
    catError = okFlags.some(Boolean) ? '' : 'Could not reach the engine or the catalog. Check the connection and try again.';
    buildPool();
  }
  if (mode === 'live') {
    CAT.trending = []; CAT.popular = []; CAT.movies = []; CAT.airing = []; CAT.top = []; CAT.upcoming = [];
    return fetchInto(CAT, liveSpecs).then(function (res) {
      if (!CAT.trending.length) CAT.trending = (CAT.popular || []).slice(0, 14);
      CAT.top = (CAT.popular || []).slice(12, 24);
      CAT.upcoming = [];
      finish(res);
    });
  }
  if (mode === 'everything') {
    var live = { trending: [], popular: [], movies: [], airing: [] };
    return Promise.all([fetchInto(CAT, animeSpecs), fetchInto(live, liveSpecs)]).then(function (both) {
      ['trending', 'popular', 'movies', 'airing'].forEach(function (k) {
        var seen = {}, merged = [];
        (CAT[k] || []).concat(live[k] || []).forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
        CAT[k] = merged;
      });
      finish([both[0].some(Boolean), both[1].some(Boolean)]);
    });
  }
  return fetchInto(CAT, animeSpecs).then(finish);
}
window.loadCatalog = loadCatalog;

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
  d.dataset.theme = S.theme || 'graphite';
  d.dataset.radius = S.radius || 'soft';
  d.dataset.fulldark = S.fullDark ? 'true' : 'false';
  d.dataset.expand = S.desktopExpand === false ? 'false' : 'true';
  d.style.setProperty('--accent', S.accent || '#c3c9d1');
  d.style.setProperty('--accent-ink', accentInk(S.accent));
  if (UIV === 'aniyomi') { d.style.setProperty('--accent', '#d0bcff'); d.style.setProperty('--accent-ink', '#381e72'); }
  var initial = ((S.profile && S.profile.name) || 'G').trim().charAt(0).toUpperCase() || 'G';
  $$('.avatar').forEach(function (a) { a.textContent = initial; });
  var pn = $('#rail-profile-name'); if (pn) pn.textContent = (S.profile && S.profile.name) || 'Guest';
  var pm = $('#rail-profile-mode'); if (pm) pm.textContent = profileModeLabel(S.profile && S.profile.name);
  if (window.applySubPrefs) applySubPrefs();
}
window.applyPrefs = applyPrefs;

/* ---------- profiles (per-profile data + content mode) ---------- */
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
    if (typeof dtOpenFlag !== 'undefined' && dtOpenFlag) closeDetail(true);
  }
  if (!state.profileData) state.profileData = {};
  save();
  applyPrefs();
  seedRegistryFromLists();
  var modeChanged = (S.contentMode || 'anime') !== modeBefore;
  if (modeChanged) {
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
function avColor(name) {
  var h = 0, s = String(name || '?');
  for (var i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return 'hsl(' + (h % 360) + ' 45% 62%)';
}
var pickerManage = false;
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
    var name = await showDialog({ title: 'New profile', msg: 'Name the new profile. It gets its own lists, history and catalog mode.', input: true, placeholder: 'e.g. Alex', okLabel: 'Create profile' });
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
function populatePickerBg() {
  var inner = $('#picker-bg-inner');
  if (!inner) return;
  var imgs = [];
  [CAT.trending, CAT.popular, CAT.top].forEach(function (arr) {
    (arr || []).forEach(function (it) { if (it && (it.banner || it.cover)) imgs.push(it.banner || it.cover); });
  });
  imgs = imgs.slice(0, 16);
  if (!imgs.length) return;
  inner.innerHTML = imgs.map(function (u) { return '<img loading="lazy" src="' + esc(u) + '" alt="">'; }).join('');
}
function showPicker() {
  var pg = $('#pickerPage');
  if (!pg) return;
  populatePickerBg();
  renderPicker();
  pg.hidden = false;
  requestAnimationFrame(function () { requestAnimationFrame(function () { pg.classList.add('show'); }); });
}
function selectProfile(name) {
  switchProfile(name);
  var pg = $('#pickerPage');
  if (pg) {
    pg.classList.add('hide');
    setTimeout(function () { pg.hidden = true; pg.classList.remove('show', 'hide'); }, 470);
  }
  pickerManage = false;
}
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
    if (!S.profiles.length) S.profiles = ['Anime'];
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

/* ---------- navigation ---------- */
var curTab = 'home';
window.currentTab = function () { return curTab; };
var TABS = [
  { key: 'home', label: 'Home', icon: ICO.home },
  { key: 'discover', label: 'Discover', icon: ICO.compass },
  { key: 'library', label: 'My List', icon: ICO.bookmark },
  { key: 'downloads', label: 'Downloads', icon: ICO.download },
  { key: 'settings', label: 'Settings', icon: ICO.sliders }
];
/* AniYomi navigation (default style as configured on-device):
   Anime / Manga / Updates / Browse / More, with History folded
   into More.  The Manga slot is our second (live-action) library:
   profiles keep anime and live-action lists/history separate, and
   AniYomi's anime/manga libraries are separate in exactly the
   same way. */
if (UIV === 'aniyomi') {
  ICO.heart = ico('<path d="M12 20.7C6.4 17 3 13.6 3 9.8 3 7.2 5 5 7.6 5c1.7 0 3.4.9 4.4 2.3C13 5.9 14.7 5 16.4 5 19 5 21 7.2 21 9.8c0 3.8-3.4 7.2-9 10.9z"/>', 20);
  var _anTabs = { home: 'Anime', downloads: 'Updates', library: 'History', discover: 'Browse', settings: 'More' };
  var _anIcons = {
    home: ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z" fill="currentColor" stroke="none"/>', 21),
    downloads: ICO.clock,
    library: ICO.eye,
    discover: ICO.compass,
    settings: ico('<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>', 21),
  };
  var _anOrder = { home: 0, downloads: 1, library: 2, discover: 3, settings: 4 };
  TABS.forEach(function (t) {
    if (_anTabs[t.key]) t.label = _anTabs[t.key];
    if (_anIcons[t.key]) t.icon = _anIcons[t.key];
  });
  TABS.sort(function (a, b) { return ((_anOrder[a.key] != null ? _anOrder[a.key] : 9) - (_anOrder[b.key] != null ? _anOrder[b.key] : 9)); });
}
function buildNav() {
  var topnav = $('#topnav');
  if (topnav) {
    topnav.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="nz-menu-btn ripple" data-tab="' + t.key + '">' + t.label.toUpperCase() + '</button>';
    }).join('');
  }
  var railNav = $('#rail-nav');
  if (railNav) {
    railNav.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="rail-item ripple" data-tab="' + t.key + '">' + t.icon + '<span>' + t.label + '</span></button>';
    }).join('');
  }
  var tb = $('#tabbar');
  if (tb) {
    tb.innerHTML = TABS.map(function (t) {
      var badge = t.key === 'downloads' ? '<span class="tab-badge" id="tab-badge-downloads" hidden></span>' : '';
      return '<button type="button" class="tab-btn ripple" data-tab="' + t.key + '"><span class="tab-icon">' + t.icon + badge + '</span><span>' + t.label + '</span></button>';
    }).join('');
  }
  document.querySelectorAll('[data-tab]').forEach(function (b) {
    b.onclick = function () { switchTab(b.dataset.tab); };
  });
}
function switchTab(key, opts) {
  opts = opts || {};
  if (curTab === key && !opts.force) {
    var v = $('#view-' + key);
    if (v) v.scrollTop = 0;
    return;
  }
  curTab = key;
  if (UIV === 'aniyomi') {
    document.body.dataset.anTab = key;
    _anToolbarBind();
    var _tbWord = document.querySelector('.tb-brand span');
    var _curTabObj = TABS.find(function (t) { return t.key === curTab; });
    if (_tbWord && _curTabObj) _tbWord.textContent = _curTabObj.label;
  }
  TABS.forEach(function (t) {
    var v = $('#view-' + t.key);
    if (v) v.hidden = t.key !== key;
  });
  document.querySelectorAll('[data-tab]').forEach(function (b) {
    b.classList.toggle('active', b.dataset.tab === curTab);
  });
  if (key === 'home') renderHome();
  if (key === 'discover') { renderDiscover(); if (opts.focusSearch) setTimeout(function () { var i = $('#disc-search'); if (i) i.focus(); }, 80); }
  if (key === 'library') renderLibrary();
  if (key === 'downloads') renderDownloads();
  if (key === 'settings') {
    renderSettings();
    if (UIV === 'aniyomi') prependAnMore();
  }
  closeDetail(true);
  if (!opts.keepScroll) {
    var cv = $('#view-' + key);
    if (cv && key !== 'home') cv.scrollTop = 0;
  }
}
window.switchTab = switchTab;
function refreshBadges() {
  var b = $('#tab-badge-downloads');
  var n = dlActiveCount();
  if (b) { b.hidden = !n; b.textContent = n; }
  var bell = $('#bell-dot');
  var unread = (state.notifs || []).some(function (x) { return !x.read; });
  if (bell) bell.hidden = !unread;
}
window.refreshBadges = refreshBadges;
window.onNotifsChanged = function () { refreshBadges(); };
window.onDownloadsChanged = function () {
  refreshBadges();
  if (curTab === 'downloads') renderDownloads();
};
window.onDownloadsTick = function () {
  if (curTab === 'downloads') renderDownloads();
};
var LIBFILES = null, libFilesLoading = false;
window.invalidateDlLib = function () {
  LIBFILES = null;
  if (curTab === 'library' && (S.libSeg || 'lists') === 'files') renderLibrary();
  if (curTab === 'downloads') renderDownloads();
};

/* ---------- shared card builders ---------- */
function scoreBadge(it) {
  return it.score ? '<span class="nz-score">' + ICO.star.replace('width="18" height="18"', 'width="11" height="11"') + ' ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '';
}
function nzCard(it, cls) {
  it = reg(it);
  return '<button type="button" class="nz-card ripple ' + (cls || '') + '" data-open="' + it.id + '" data-long="' + it.id + '">' +
    '<span class="nz-poster">' + (it.cover ? '<img loading="lazy" src="' + esc(it.cover) + '" alt="">' : '<span class="nz-nocover">' + esc((it.title[0] || '?').toUpperCase()) + '</span>') + scoreBadge(it) + '</span>' +
    '<span class="nz-card-t">' + esc(it.title) + '</span>' +
    '<span class="nz-card-m">' + [it.year, it.format, it.episodes ? (it.episodes + ' ep') : ''].filter(Boolean).join(' · ') + '</span></button>';
}
window.nzCard = nzCard;
function skeletonCards(n) {
  var out = '';
  for (var i = 0; i < (n || 6); i++) out += '<div><div class="skeleton" style="aspect-ratio:2/3"></div><div class="skeleton" style="height:12px;margin-top:9px;width:80%"></div></div>';
  return out;
}
function railSection(title, items, seeallKey) {
  if (!items || !items.length) return '';
  return '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">' + esc(title) + '</h2>' +
    (seeallKey ? '<button type="button" data-seeall="' + esc(seeallKey) + '">See all</button>' : '') + '</div>' +
    '<div class="nz-rail">' + items.slice(0, 14).map(function (it) { return nzCard(it, 'rail-card'); }).join('') + '</div></div>';
}
function greetText() {
  var h = new Date().getHours();
  return h < 12 ? 'Good morning' : (h < 18 ? 'Good afternoon' : 'Good evening');
}

/* ---------- HOME ---------- */
var heroTimer = null, heroIdx = 0;
function pxSection(title, items, seeall) {
  if (!items || !items.length) return '';
  return '<div class="nz-section"><div class="nz-sec-head"><h2>// ' + esc(title) + '</h2>' +
    (seeall ? '<button type="button" data-seeall="' + esc(seeall) + '">SEE ALL ›</button>' : '') + '</div>' +
    '<div class="nz-grid">' + items.slice(0, 12).map(function (it) { return nzCard(it); }).join('') + '</div></div>';
}
function cwSectionHtml(cw) {
  if (!cw.length) return '';
  return '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">' + (UIV === 'pixel' ? '// CONTINUE' : (UIV === 'cinematic' ? 'Continue watching' : 'Continue watching')) + '</h2><button type="button" id="cw-clear">' + (UIV === 'pixel' ? 'CLEAR' : 'Clear') + '</button></div><div class="nz-rail">' + cw.map(function (c, i) {
    var it = reg(c.item);
    var left = c.dur && c.pos ? Math.max(0, Math.round((c.dur - c.pos) / 60)) : null;
    var pct = c.dur ? Math.min(100, Math.round(c.pos / c.dur * 100)) : 0;
    return '<button type="button" class="nz-cw-card ripple" data-play="' + it.id + '" data-ep="' + c.ep + '" data-long="' + it.id + '">' +
      '<span class="nz-cw-img"><img loading="lazy" src="' + esc(it.banner || it.cover) + '" alt="">' +
      '<span class="nz-cw-x" data-cw-remove="' + i + '" role="button" aria-label="Remove">✕</span>' +
      '<span class="nz-cw-disc">' + ICO.play + '</span>' +
      '<span class="progress-line"><i style="width:' + pct + '%"></i></span></span>' +
      '<span class="nz-cw-t">' + esc(it.title) + '</span>' +
      '<span class="nz-cw-m">Episode ' + c.ep + (left != null ? ' · ' + left + 'm left' : '') + '</span></button>';
  }).join('') + '</div></div>';
}
function edIndex(title, items, seeall) {
  if (!items || !items.length) return '';
  var rows = items.slice(0, 15).map(function (it, i) {
    it = reg(it);
    return '<div class="ed-row" data-open="' + it.id + '" data-long="' + it.id + '" role="button" tabindex="0">' +
      '<span class="ed-rank">' + String(i + 1).padStart(2, '0') + '</span>' +
      '<span class="ed-main"><b class="nz-serif">' + esc(it.title) + '</b><small>' + [it.year, it.format, it.episodes ? it.episodes + ' episodes' : '', it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small></span>' +
      (it.cover ? '<img class="ed-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' : '') +
      '<button type="button" class="mini-btn ed-play" data-play="' + it.id + '" data-ep="1" aria-label="Play">' + ICO.play + '</button></div>';
  }).join('');
  return '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">' + esc(title) + '</h2>' + (seeall ? '<button type="button" data-seeall="' + esc(seeall) + '">See all</button>' : '') + '</div>' + rows + '</div>';
}
function rmStageHtml(it) {
  it = reg(it);
  var inFav = inList('favourites', it.id);
  return '<img class="rm-stage-bg" src="' + esc(it.banner || it.cover) + '" alt="">' +
    '<div class="nz-hero-grad"></div>' +
    '<div class="nz-hero-body">' +
    '<div class="nz-hero-badges"><span class="nz-badge accent">#1 Trending</span>' + (it.score ? '<span class="nz-badge">★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '') + (it.year ? '<span class="nz-badge">' + esc(it.year) + '</span>' : '') + (it.format ? '<span class="nz-badge">' + esc(it.format) + '</span>' : '') + '</div>' +
    '<h2 class="nz-hero-title nz-serif">' + esc(it.title) + '</h2>' +
    '<p class="nz-hero-desc">' + esc((it.description || '').replace(/<[^>]*>/g, '')) + '</p>' +
    '<div class="nz-hero-actions">' +
    '<button type="button" class="nz-play ripple" data-play="' + it.id + '" data-ep="1">' + icoFill('<path d="M8 5v14l11-7z"/>', 19) + 'Play</button>' +
    '<button type="button" class="nz-round ripple' + (inFav ? ' on' : '') + '" data-addlist="' + it.id + '" aria-label="My List">' + (inFav ? ICO.check : ICO.plus) + '</button>' +
    '<button type="button" class="nz-round ripple" data-hero-info="' + it.id + '" aria-label="Details">' + ico('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>') + '</button>' +
    '</div></div>';
}
function rmSelect(i) {
  var feat = window.__rmFeat || [];
  if (!feat.length) return;
  heroIdx = ((i % feat.length) + feat.length) % feat.length;
  document.querySelectorAll('.rm-row').forEach(function (r, k) { r.classList.toggle('sel', k === heroIdx); });
  var st = document.getElementById('rm-stage');
  if (st) st.innerHTML = rmStageHtml(reg(feat[heroIdx]));
  var sel = document.querySelector('.rm-row.sel');
  if (sel) sel.scrollIntoView({ block: 'nearest' });
}
function renderHome() {
  var root = $('#view-home');
  if (!root) return;
  var cw = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
  var feat = (CAT.trending.length ? CAT.trending.slice(0, 5) : (CAT.popular || []).slice(0, 5));
  var html = '';
  if (UIV === 'classicplus') {
    if (feat.length) {
      html += '<div class="nz-hero" id="hero">' + feat.map(function (it, i) {
        it = reg(it);
        var inFav = inList('favourites', it.id);
        return '<div class="nz-hero-slide' + (i === heroIdx % feat.length ? ' on' : '') + '" data-hero="' + it.id + '">' +
          '<img class="nz-hero-bg" src="' + esc(it.banner || it.cover) + '" alt="" loading="' + (i === 0 ? 'eager' : 'lazy') + '">' +
          '<div class="nz-hero-grad"></div>' +
          '<div class="nz-hero-body">' +
          '<div class="nz-hero-badges"><span class="nz-badge accent">#1 Trending</span>' + (it.score ? '<span class="nz-badge">★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '') + (it.year ? '<span class="nz-badge">' + esc(it.year) + '</span>' : '') + (it.format ? '<span class="nz-badge">' + esc(it.format) + '</span>' : '') + '</div>' +
          '<h2 class="nz-hero-title nz-serif">' + esc(it.title) + '</h2>' +
          '<p class="nz-hero-desc">' + esc((it.description || '').replace(/<[^>]*>/g, '')) + '</p>' +
          '<div class="nz-hero-actions">' +
          '<button type="button" class="nz-play ripple" data-play="' + it.id + '" data-ep="1">' + icoFill('<path d="M8 5v14l11-7z"/>', 19) + 'Play</button>' +
          '<button type="button" class="nz-round ripple' + (inFav ? ' on' : '') + '" data-addlist="' + it.id + '" aria-label="My List">' + (inFav ? ICO.check : ICO.plus) + '</button>' +
          '<button type="button" class="nz-round ripple" data-hero-info="' + it.id + '" aria-label="Details">' + ico('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>') + '</button>' +
          '</div></div></div>';
      }).join('') + '<div class="nz-hero-dots" id="hero-dots">' + feat.map(function (_, i) { return '<button type="button" data-hero-dot="' + i + '" aria-label="Slide ' + (i + 1) + '"></button>'; }).join('') + '</div></div>';
    }
    html += cwSectionHtml(cw);
    if (!catLoaded || catError) {
      if (catError) {
        html += '<div class="empty-state"><div class="es-icon">' + ICO.eye + '</div><b>Couldn’t load the catalog</b><p>' + esc(catError) + ' Your lists, history and downloads are still here.</p><button type="button" class="btn-primary" id="home-retry">Try again</button></div>';
      } else {
        html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Trending</h2></div><div class="grid-cards">' + skeletonCards(6) + '</div></div>';
      }
    } else {
      var top10c = CAT.trending.slice(0, 10);
      if (top10c.length) {
        html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Top 10 today</h2><button type="button" data-seeall="trending">See all</button></div><div class="nz-rail nz-top10">' +
          top10c.map(function (it, i) {
            it = reg(it);
            return '<button type="button" class="nz-top10-card ripple" data-open="' + it.id + '" data-long="' + it.id + '"><span class="nz-top10-num nz-serif">' + (i + 1) + '</span><span class="pc-img">' + (it.cover ? '<img loading="lazy" src="' + esc(it.cover) + '" alt="">' : '') + scoreBadge(it) + '</span></button>';
          }).join('') + '</div></div>';
      }
      html += railSection('Trending now', CAT.trending, 'trending');
      html += genreTiles();
      html += railSection('Popular', CAT.popular, 'popular');
      html += railSection('Movies', CAT.movies, 'movies');
      html += railSection('Top rated', CAT.top, 'top');
      if (CAT.airing && CAT.airing.length && S.contentMode !== 'live') html += railSection('Airing schedule', CAT.airing, 'schedule');
    }
    root.innerHTML = html;
    bindHome(root);
    return;
  }
  if (UIV === 'classicwall') {
    html += '<div class="nz-greet"><small>' + esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })) + '</small><h1 class="nz-serif" style="font-size:24px">Good ' + (new Date().getHours() < 12 ? 'morning' : (new Date().getHours() < 18 ? 'afternoon' : 'evening')) + '</h1></div>';
    html += cwSectionHtml(cw);
    if (!catLoaded || catError) {
      if (catError) {
        html += '<div class="empty-state"><div class="es-icon">' + ICO.eye + '</div><b>Couldn’t load the catalog</b><p>' + esc(catError) + ' Your lists, history and downloads are still here.</p><button type="button" class="btn-primary" id="home-retry">Try again</button></div>';
      } else {
        html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Trending</h2></div><div class="nz-grid">' + skeletonCards(9) + '</div></div>';
      }
    } else {
      html += pxSection('TRENDING WALL', CAT.trending.slice(0, 18), 'trending');
      html += genreTiles();
      html += pxSection('POPULAR WALL', CAT.popular.slice(0, 18), 'popular');
      html += pxSection('MOVIES WALL', CAT.movies.slice(0, 18), 'movies');
    }
    root.innerHTML = html;
    bindHome(root);
    return;
  }
  if (UIV === 'aniyomi') {
    var anCats = [{ key: 'all', label: 'All' }].concat((window.allListKeys ? allListKeys() : []).map(function (l) { return { key: l.key, label: l.label }; }));
    var anCat = window.__anLibCat || 'all';
    var anItems = [];
    if (anCat === 'all') {
      var _seenIds = {};
      (window.allListKeys ? allListKeys() : []).forEach(function (l) {
        listItems(l.key).forEach(function (it) { if (!_seenIds[it.id]) { _seenIds[it.id] = 1; anItems.push(it); } });
      });
    } else {
      anItems = listItems(anCat).slice();
    }
    function anLibItemHtml(it) {
      it = reg(it);
      var wset = {};
      try { wset = watchedSet(it.id) || {}; } catch (e) {}
      var wcount = Object.keys(wset).length;
      var unseen = (it.episodes && wcount < it.episodes) ? (it.episodes - wcount) : 0;
      var dlc = (state.downloads || []).filter(function (d) { return d.item && String(d.item.id) === String(it.id); }).length;
      var badges = '';
      if (dlc || unseen) {
        badges = '<span class="an-lib-badges">' +
          (dlc ? '<span class="an-badge an-badge-dl">' + dlc + '</span>' : '') +
          (unseen ? '<span class="an-badge">' + unseen + '</span>' : '') +
          '</span>';
      }
      return '<button type="button" class="an-lib-item ripple" data-open="' + it.id + '" data-long="' + it.id + '">' +
        '<span class="an-lib-coverwrap">' + (it.cover ? '<img loading="lazy" src="' + esc(it.cover) + '" alt="">' : '') + badges + '</span>' +
        '<span class="an-lib-title">' + esc(it.title) + '</span></button>';
    }
    var _f2 = window.__anLibFilter || {};
    if (S.downloadedOnly) {
      anItems = anItems.filter(function (it) { return (state.downloads || []).some(function (d) { return d.item && String(d.item.id) === String(it.id); }); });
    }
    if (_f2.downloaded || _f2.unseen || _f2.started || _f2.bookmarked || _f2.completed || _f2.tracked) {
      anItems = anItems.filter(function (it) {
        var _w = {};
        try { _w = watchedSet(it.id) || {}; } catch (e) {}
        var _wc = Object.keys(_w).length;
        var _tot = it.episodes || 0;
        var _dl = (state.downloads || []).some(function (d) { return d.item && String(d.item.id) === String(it.id); });
        if (_f2.downloaded && !_dl) return false;
        if (_f2.unseen && !(_tot > _wc)) return false;
        if (_f2.started && !(_wc > 0 && (_tot === 0 || _wc < _tot))) return false;
        if (_f2.bookmarked && !inList('favourites', it.id)) return false;
        if (_f2.completed && !(_tot > 0 && _wc >= _tot)) return false;
        if (_f2.tracked && !((S.ratings || {})[String(it.id)] > 0)) return false;
        return true;
      });
    }
    var _sortK = window.__anLibSort || 'alpha';
    if (_sortK === 'alpha') anItems.sort(function (a, b) { return a.title.localeCompare(b.title); });
    else if (_sortK === 'total') anItems.sort(function (a, b) { return (b.episodes || 0) - (a.episodes || 0); });
    else if (_sortK === 'unseen') anItems.sort(function (a, b) {
      var _wa = {}; var _wb = {};
      try { _wa = watchedSet(a.id) || {}; } catch (e) {}
      try { _wb = watchedSet(b.id) || {}; } catch (e) {}
      return (((b.episodes || 0) - Object.keys(_wb).length) - ((a.episodes || 0) - Object.keys(_wa).length));
    });
    else if (_sortK === 'recent') anItems.sort(function (a, b) {
      var _ha = (state.history || []).find(function (h) { return String(h.item.id) === String(a.id); });
      var _hb = (state.history || []).find(function (h) { return String(h.item.id) === String(b.id); });
      return ((_hb && _hb.ts) || 0) - ((_ha && _ha.ts) || 0);
    });
    html += '<div class="an-cat-row">' + anCats.map(function (c) {
      return '<button type="button" class="an-cat-chip' + (anCat === c.key ? ' on' : '') + '" data-an-cat="' + esc(c.key) + '">' + esc(c.label) + '</button>';
    }).join('') + '</div>';
    if (catError && !anItems.length) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.eye + '</div><b>Couldn\u2019t load the catalog</b><p>' + esc(catError) + ' Your lists, history and downloads are still here.</p><button type="button" class="btn-primary" id="home-retry">Try again</button></div>';
    } else if (!anItems.length) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.bookmark + '</div><b>Your library is empty</b><p>Add series from Browse and they will live here, grouped by category.</p><button type="button" class="btn-primary" id="an-lib-browse">Browse</button></div>';
      if (catLoaded && CAT.trending && CAT.trending.length) {
        html += '<div class="nz-section"><div class="nz-sec-head"><h2>Trending</h2><button type="button" data-seeall="trending">See all</button></div><div class="nz-grid">' +
          CAT.trending.slice(0, 12).map(function (it) { return nzCard(it); }).join('') + '</div></div>';
      } else if (!catLoaded) {
        html += '<div class="nz-section"><div class="nz-sec-head"><h2>Trending</h2></div><div class="nz-grid">' + skeletonCards(9) + '</div></div>';
      }
    } else {
      var _cols = window.__anLibCols || 2;
      html += '<div class="an-lib-grid' + (window.__anLibBadges === false ? ' an-lib-nobadges' : '') + (window.__anLibTitles === false ? ' an-lib-notitles' : '') + '" style="grid-template-columns:repeat(' + _cols + ',1fr)">' + anItems.map(anLibItemHtml).join('') + '</div>';
    }
    root.innerHTML = html;
    root.querySelectorAll('[data-an-cat]').forEach(function (b) {
      b.onclick = function () {
        window.__anLibCat = b.dataset.anCat;
        renderHome();
        var _tbw = document.querySelector('.tb-brand span');
        if (_tbw) _tbw.textContent = b.dataset.anCat === 'all' ? 'Anime' : b.textContent;
        _anSetCountPill(anItemsCountFor(b.dataset.anCat));
      };
    });
    var abb = root.querySelector('#an-lib-browse');
    if (abb) abb.onclick = function () { switchTab('discover'); };
    bindHome(root);
    _anFilterTint();
    _anSetCountPill(anItemsCountFor(anCat));
    return;
  }
  /* pixel (default) */
  html += '<div class="nz-greet"><small>' + esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })) + '</small><h1 class="nz-pixel-title">NETSZSU<span class="nz-cursor" aria-hidden="true">_</span></h1><p class="nz-sub">PRESS START · SELECT A TITLE</p></div>';
  html += cwSectionHtml(cw);
  if (!catLoaded || catError) {
    if (catError) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.eye + '</div><b>Couldn’t load the catalog</b><p>' + esc(catError) + ' Your lists, history and downloads are still here.</p><button type="button" class="btn-primary" id="home-retry">Try again</button></div>';
    } else {
      html += '<div class="nz-section"><div class="nz-sec-head"><h2>// TRENDING</h2></div><div class="nz-grid">' + skeletonCards(9) + '</div></div>';
    }
  } else {
    html += pxSection('TRENDING', CAT.trending, 'trending');
    html += genreTiles();
    html += pxSection('POPULAR', CAT.popular, 'popular');
    html += pxSection('MOVIES', CAT.movies, 'movies');
    html += pxSection('TOP RATED', CAT.top, 'top');
    if (CAT.airing && CAT.airing.length && S.contentMode !== 'live') html += pxSection('AIRING', CAT.airing, 'schedule');
  }
  root.innerHTML = html;
  bindHome(root);
}
function genreTiles() {
  var genres = [];
  [CAT.trending, CAT.popular, POOL].forEach(function (arr) {
    (arr || []).forEach(function (it) { (it.genres || []).forEach(function (g) { if (genres.indexOf(g) < 0 && genres.length < 10) genres.push(g); }); });
  });
  if (!genres.length) return '';
  function coverFor(g) {
    var pool = POOL.concat(CAT.trending, CAT.popular);
    for (var i = 0; i < pool.length; i++) if ((pool[i].genres || []).indexOf(g) >= 0 && pool[i].banner) return pool[i].banner;
    for (var j = 0; j < pool.length; j++) if ((pool[j].genres || []).indexOf(g) >= 0) return pool[j].cover;
    return '';
  }
  return '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Browse genres</h2></div><div class="nz-genres">' +
    genres.map(function (g) {
      var c = coverFor(g);
      return '<button type="button" class="nz-genre ripple" data-genre-open="' + esc(g) + '">' + (c ? '<img loading="lazy" src="' + esc(c) + '" alt="">' : '') + '<b>' + esc(g) + '</b></button>';
    }).join('') + '</div></div>';
}
function bindHome(root) {
  var hero = root.querySelector('#hero');
  var slides = hero ? hero.querySelectorAll('.nz-hero-slide') : [];
  function setHero(i) {
    if (!slides.length) return;
    heroIdx = ((i % slides.length) + slides.length) % slides.length;
    slides.forEach(function (s, k) { s.classList.toggle('on', k === heroIdx); });
    root.querySelectorAll('[data-hero-dot]').forEach(function (d, k) { d.classList.toggle('on', k === heroIdx); });
  }
  setHero(heroIdx);
  if (heroTimer) clearInterval(heroTimer);
  if (slides.length > 1) {
    heroTimer = setInterval(function () { if (curTab === 'home' && !document.hidden && !window.playerIsOpen()) setHero(heroIdx + 1); }, 6000);
  }
  root.querySelectorAll('[data-hero-dot]').forEach(function (d) {
    d.onclick = function (e) { e.stopPropagation(); setHero(Number(d.dataset.heroDot)); };
  });
  root.querySelectorAll('[data-hero-info]').forEach(function (b) {
    b.onclick = function (e) { e.stopPropagation(); openDetail(b.dataset.heroInfo); };
  });
  root.querySelectorAll('[data-seeall]').forEach(function (b) {
    b.onclick = function () { discPresetFromHome(b.dataset.seeall); };
  });
  root.querySelectorAll('[data-genre-open]').forEach(function (b) {
    b.onclick = function () {
      discGenre = b.dataset.genreOpen; discType = 'All'; discMode = 'browse'; discQ = '';
      switchTab('discover', { force: true });
    };
  });
  var cwClear = root.querySelector('#cw-clear');
  if (cwClear) cwClear.onclick = async function () {
    if (!(await confirmDialog('Clear Continue Watching?', 'Removes every in-progress title. Your history and lists stay.', 'Clear all'))) return;
    var snapshot = (state.continue || []).slice();
    state.continue = []; save(); renderHome();
    toast('Continue Watching cleared', 'Undo', function () { state.continue = snapshot; save(); renderHome(); });
  };
  root.querySelectorAll('[data-cw-remove]').forEach(function (el) {
    el.addEventListener('click', function (e) {
      e.stopPropagation(); e.preventDefault();
      var idx = Number(el.dataset.cwRemove);
      var cwList = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var rec = cwList[idx];
      if (!rec) return;
      removeContinue(rec.item.id, rec.ep);
      toast('Removed from Continue watching', 'Undo', function () {
        state.continue.unshift(rec); if (window.dedupeProgress) window.dedupeProgress(); save(); renderHome();
      });
      renderHome();
    });
  });
  var retry = root.querySelector('#home-retry');
  if (retry) retry.onclick = function () { loadCatalog().then(function () { renderHome(); }); };
  if (UIV === 'remote') {
    root.querySelectorAll('[data-rm]').forEach(function (b) {
      b.onclick = function () { rmSelect(Number(b.dataset.rm)); };
    });
    if (!window.__rmKeyBound) {
      window.__rmKeyBound = true;
      document.addEventListener('keydown', function (e) {
        if (UIV !== 'remote' || curTab !== 'home' || dtOpenFlag || (window.playerIsOpen && playerIsOpen())) return;
        var feat = window.__rmFeat || [];
        if (!feat.length) return;
        var cur = heroIdx % feat.length;
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); rmSelect(cur + 1); }
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); rmSelect(cur - 1); }
        else if (e.key === 'Enter') { var it = reg(feat[cur]); if (it) openDetail(it.id); }
      });
    }
  }
}

function discPresetFromHome(key) {
  discMode = 'browse'; discQ = ''; discGenre = 'All';
  discType = key === 'movies' ? 'MOVIE' : 'All';
  discSort = key === 'top' ? 'score' : 'popular';
  switchTab('discover', { force: true });
}

/* ---------- DISCOVER ---------- */
var discQ = '', discMode = 'browse', discResults = [], discGenre = 'All', discType = 'All', discSort = 'popular';
var discGrid = S.discGrid || 'grid';
var DISC_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Slice of Life', 'Supernatural', 'Thriller'];
var DISC_TYPES = ['All', 'TV', 'MOVIE'];
function discBrowseItems() {
  var arr = POOL.slice();
  if (discGenre !== 'All') arr = arr.filter(function (it) { return (it.genres || []).indexOf(discGenre) >= 0; });
  if (discType !== 'All') arr = arr.filter(function (it) { return String(it.format || '').toUpperCase().indexOf(discType) === 0; });
  if (discSort === 'score') arr.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
  else if (discSort === 'year') arr.sort(function (a, b) { return (b.year || 0) - (a.year || 0); });
  else if (discSort === 'az') arr.sort(function (a, b) { return a.title.localeCompare(b.title); });
  return arr;
}
function renderDiscover() {
  var root = $('#view-discover');
  if (!root) return;
  if (UIV === 'aniyomi' && !window.__anBrowseCatalog) return renderAnBrowse(root);
  window.__anBrowseCatalog = false;
  if (UIV === 'classicplus') return renderDiscoverClassicPlus(root);
  if (UIV === 'classicwall') return renderDiscoverClassicWall(root);
  var html = '<div class="nz-head"><h1 class="nz-serif">Discover</h1><p>Browse the catalog</p></div>';
  html += '<div class="nz-disc-bar"><div class="search-field">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search titles…" autocomplete="off" value="' + esc(discQ) + '"></div>' +
    '<button type="button" class="select-pill ripple" id="disc-filters">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>Filters</span></button>' +
    '<button type="button" class="mini-icon-btn ripple" id="disc-gridtoggle" aria-label="Toggle grid or list"></button></div>';
  html += '<div class="nz-disc-chips" id="disc-chips"></div>';
  html += '<div class="nz-count" id="disc-count"></div>';
  html += '<div id="disc-results"></div>';
  var keepQ = discQ;
  root.innerHTML = html;
  if (UIV === 'aniyomi') {
    var _btabs = document.createElement('div');
    _btabs.className = 'an-seg-tabs';
    _btabs.innerHTML = [['popular', 'Popular'], ['year', 'Latest'], ['score', 'Top rated']].map(function (t) {
      return '<button type="button" class="an-cat-chip' + (discSort === t[0] ? ' on' : '') + '" data-an-btab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    root.insertBefore(_btabs, root.firstChild);
    _btabs.querySelectorAll('[data-an-btab]').forEach(function (b) {
      b.onclick = function () {
        discSort = b.dataset.anBtab;
        _btabs.querySelectorAll('[data-an-btab]').forEach(function (x) { x.classList.toggle('on', x === b); });
        renderDiscChrome(root);
      };
    });
  }
  var inp = root.querySelector('#disc-search');
  if (inp && keepQ) inp.value = keepQ;
  renderDiscChrome(root);
  bindDiscover(root);
}
function swRowsHtml(items) {
  if (!items.length) return '<div class="empty-state"><div class="es-icon">' + ICO.search + '</div><b>No matches</b><p>Nothing found. Try another title.</p></div>';
  return items.map(function (it, i) {
    it = reg(it);
    return '<button type="button" class="sw-row ripple" data-open="' + it.id + '" data-long="' + it.id + '"><span class="sw-rank">' + (i + 1) + '</span><span class="sw-title">' + esc(it.title) + '</span><span class="sw-year">' + esc(it.year || '—') + '</span><span class="sw-type">' + esc(it.format || '—') + '</span><span class="sw-score">' + (it.score ? '★ ' + it.score : '—') + '</span></button>';
  }).join('');
}
function discResultsHtml(items) {
  if (UIV === 'classicplus') return discListHtml(items);
  if (UIV === 'swiss') return swRowsHtml(items);
  return discGrid === 'list' ? discListHtml(items) : '<div class="grid-cards">' + items.map(function (it) { return nzCard(it); }).join('') + '</div>';
}
function renderDiscChrome(root) {
  if (!root) root = $('#view-discover');
  if (!root) return;
  var chips = root.querySelector('#disc-chips');
  var count = root.querySelector('#disc-count');
  var box = root.querySelector('#disc-results');
  var tog = root.querySelector('#disc-gridtoggle');
  if (tog) tog.innerHTML = discGrid === 'grid' ? ICO.list : ICO.grid;
  if (chips) {
    var recents = (discMode === 'browse' && !discQ) ? (state.recentSearches || []).slice(0, 5) : [];
    chips.innerHTML =
      (recents.length ? '<span class="nz-disc-lbl">Recent</span>' + recents.map(function (r) { return '<button type="button" class="chip ripple" data-disc-q="' + esc(r) + '">' + esc(r) + '</button>'; }).join('') : '') +
      '<span class="nz-disc-lbl">Genres</span>' +
      ['All'].concat(DISC_GENRES.slice(0, 10)).map(function (g) {
        return '<button type="button" class="chip ripple' + (discGenre === g ? ' on' : '') + '" data-disc-genre="' + esc(g) + '">' + esc(g) + '</button>';
      }).join('');
  }
  if (discMode === 'search') {
    if (count) count.textContent = discResults.length + ' titles for “' + discQ + '”';
    if (box) {
      box.innerHTML = discResults.length
        ? discResultsHtml(discResults)
        : '<div class="empty-state"><div class="es-icon">' + ICO.search + '</div><b>No matches</b><p>Nothing found for “' + esc(discQ) + '”. Try another title.</p></div>';
    }
  } else {
    var items = discBrowseItems();
    if (count) count.textContent = items.length + ' titles' + (discGenre !== 'All' ? ' · ' + discGenre : '') + (discType !== 'All' ? ' · ' + discType : '');
    if (box) {
      box.innerHTML = items.length
        ? discResultsHtml(items)
        : '<div class="empty-state"><div class="es-icon">' + ICO.compass + '</div><b>Nothing here</b><p>No titles match these filters yet.</p></div>';
    }
  }
}
function discListHtml(items) {
  return '<div style="padding:6px var(--pad) 0"><div class="group-list">' + items.map(function (it) {
    it = reg(it);
    return '<div class="group-row"><img class="list-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="" data-open="' + it.id + '" data-long="' + it.id + '" style="cursor:pointer">' +
      '<span class="list-txt" data-open="' + it.id + '"><b>' + esc(it.title) + '</b><small>' + [it.year, it.format, it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small></span>' +
      '<span class="list-actions"><button type="button" class="mini-btn" data-play="' + it.id + '" data-ep="1" aria-label="Play">' + ICO.play + '</button></span></div>';
  }).join('') + '</div></div>';
}
function bindDiscover(root) {
  var inp = root.querySelector('#disc-search');
  var deb = null;
  if (inp) inp.addEventListener('input', function () {
    clearTimeout(deb);
    deb = setTimeout(function () { setDiscQuery(inp.value); }, 450);
  });
  root.querySelectorAll('[data-disc-genre]').forEach(function (b) {
    b.onclick = function () { discGenre = b.dataset.discGenre; renderDiscChrome(root); };
  });
  root.querySelectorAll('[data-disc-q]').forEach(function (b) {
    b.onclick = function () { setDiscQuery(b.dataset.discQ); };
  });
  var tog = root.querySelector('#disc-gridtoggle');
  if (tog) tog.onclick = function () {
    discGrid = discGrid === 'grid' ? 'list' : 'grid';
    S.discGrid = discGrid; save();
    renderDiscChrome(root);
  };
  var fb = root.querySelector('#disc-filters');
  if (fb) fb.onclick = function () { openDiscFilters(); };
}
function openDiscFilters() {
  function radioRow(attr, val, label, sub, on) {
    return '<button type="button" class="sheet-row ripple" data-' + attr + '="' + esc(val) + '"><span class="sr-txt"><b>' + esc(label) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span><span class="radio-dot' + (on ? ' on' : '') + '"></span></button>';
  }
  function render() {
    var html = '<div class="sheet-sec">Type</div>' +
      DISC_TYPES.map(function (t) { return radioRow('df-type', t, t === 'All' ? 'All' : (t === 'TV' ? 'TV shows' : 'Movies'), '', discType === t); }).join('') +
      '<div class="sheet-sec">Sort by</div>' +
      [['popular', 'Popular'], ['score', 'Highest rated'], ['year', 'Newest first'], ['az', 'Title A–Z']].map(function (o) { return radioRow('df-sort', o[0], o[1], '', discSort === o[0]); }).join('') +
      '<button type="button" class="btn-primary ripple" id="df-done" style="width:100%;margin-top:18px">Show results</button>';
    var body = openSheet('Filters', html);
    body.querySelectorAll('[data-df-type]').forEach(function (b) { b.onclick = function () { discType = b.dataset.dfType; renderDiscChrome(); render(); }; });
    body.querySelectorAll('[data-df-sort]').forEach(function (b) { b.onclick = function () { discSort = b.dataset.dfSort; renderDiscChrome(); render(); }; });
    body.querySelector('#df-done').onclick = function () { closeSheet(); renderDiscChrome(); };
  }
  render();
}
function setDiscQuery(q, skipRecent) {
  discQ = q || '';
  var inp = $('#disc-search');
  if (inp) inp.value = discQ;
  drillSearch(discQ, skipRecent);
}
function renderDiscoverClassicPlus(root) {
  var html = '<div class="nz-head"><h1 class="nz-serif">Search</h1><p>Find something to watch</p></div>';
  html += '<div class="nz-disc-bar"><div class="search-field" style="border-radius:999px">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search titles…" autocomplete="off" value="' + esc(discQ) + '"></div>' +
    '<button type="button" class="select-pill ripple" id="disc-filters">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>Filters</span></button></div>';
  html += '<div class="nz-disc-chips" id="disc-chips"></div>';
  html += '<div class="nz-count" id="disc-count"></div>';
  html += '<div id="disc-results"></div>';
  root.innerHTML = html;
  bindDiscover(root);
  renderDiscChrome(root);
}
function renderDiscoverClassicWall(root) {
  var html = '<div class="nz-wall-bar"><div class="search-field nz-wall-search">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search the wall…" autocomplete="off" value="' + esc(discQ) + '"></div>' +
    '<div class="nz-disc-chips" id="disc-chips" style="padding:10px var(--pad) 0"></div>' +
    '<div class="nz-count" id="disc-count"></div></div>';
  html += '<div id="disc-results"></div>';
  root.innerHTML = html;
  bindDiscover(root);
  renderDiscChrome(root);
}
function renderDiscoverRemote(root) {
  function chanBtn(val, label, on) {
    return '<button type="button" class="rm-chan ripple' + (on ? ' on' : '') + '" data-rm-chan="' + esc(val) + '">' + esc(label) + '</button>';
  }
  var html = '<div class="nz-head"><h1 class="nz-serif">Browse</h1><p>Pick a channel, then a title</p></div>';
  html += '<div class="nz-disc-bar"><div class="search-field">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search titles…" autocomplete="off" value="' + esc(discQ) + '"></div>' +
    '<button type="button" class="select-pill ripple" id="disc-filters">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>Filters</span></button></div>';
  html += '<div class="rm-browse"><div class="rm-channels"><div class="nz-so-sec" style="margin-top:2px">Channels</div>' +
    chanBtn('ALL', 'All titles', discGenre === 'All' && discType === 'All') +
    chanBtn('TV', 'TV shows', discType === 'TV') +
    chanBtn('MOVIE', 'Movies', discType === 'MOVIE') +
    DISC_GENRES.slice(0, 8).map(function (g) { return chanBtn(g, g, discGenre === g && discType === 'All'); }).join('') +
    '</div><div class="rm-browse-main"><div class="nz-count" id="disc-count"></div><div id="disc-results"></div></div></div>';
  root.innerHTML = html;
  bindDiscover(root);
  root.querySelectorAll('[data-rm-chan]').forEach(function (b) {
    b.onclick = function () {
      var v = b.dataset.rmChan;
      discMode = 'browse'; discQ = ''; discResults = [];
      if (v === 'ALL') { discGenre = 'All'; discType = 'All'; }
      else if (v === 'TV' || v === 'MOVIE') { discType = v; discGenre = 'All'; }
      else { discGenre = v; discType = 'All'; }
      renderDiscover();
    };
  });
  renderDiscChrome(root);
}
function renderDiscoverSwiss(root) {
  var html = '<div class="nz-head"><h1>BROWSE</h1><p>Full index — tap a column to sort</p></div>';
  html += '<div class="nz-disc-bar"><div class="search-field">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search the index…" autocomplete="off" value="' + esc(discQ) + '"></div>' +
    '<button type="button" class="select-pill ripple" id="disc-filters">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>Filters</span></button></div>';
  html += '<div class="nz-count" id="disc-count"></div>';
  html += '<div class="nz-sw-table"><div class="nz-sw-thead"><span style="width:44px;flex:none">#</span><button type="button" data-sw-sort="az" class="' + (discSort === 'az' ? 'on' : '') + '" style="flex:1;text-align:left">TITLE</button><button type="button" data-sw-sort="year" class="' + (discSort === 'year' ? 'on' : '') + '" style="width:74px;flex:none;text-align:right">YEAR</button><button type="button" data-sw-sort="format" class="' + (discType !== 'All' ? 'on' : '') + '" style="width:74px;flex:none;text-align:right">TYPE</button><button type="button" data-sw-sort="score" class="' + (discSort === 'score' ? 'on' : '') + '" style="width:64px;flex:none;text-align:right">SCORE</button></div><div id="disc-results"></div></div>';
  root.innerHTML = html;
  bindDiscover(root);
  root.querySelectorAll('[data-sw-sort]').forEach(function (b) {
    b.onclick = function () {
      var k = b.dataset.swSort;
      if (k === 'format') {
        discType = discType === 'All' ? 'TV' : (discType === 'TV' ? 'MOVIE' : 'All');
      } else discSort = k;
      renderDiscover();
    };
  });
  renderDiscChrome(root);
}
function localTitleMatches(q) {
  var needle = String(q || '').trim().toLowerCase();
  if (!needle) return [];
  return POOL.filter(function (it) {
    var hay = [it.title, it.english, it.romaji, it.native].concat(it.synonyms || []).join(' ').toLowerCase();
    return hay.indexOf(needle) >= 0;
  }).slice(0, 30);
}
function backendTitleSearch(q) {
  var mode = S.contentMode || 'anime';
  function liveSearch() {
    var enc = encodeURIComponent(q);
    return Promise.all([
      backendApi('/api/tvmaze/search?q=' + enc + '&limit=20').then(function (d) { return d.items || []; }).catch(function () { return []; }),
      backendApi('/api/cinemeta/search?q=' + enc + '&type=series&limit=15').then(function (d) { return d.items || []; }).catch(function () { return []; }),
      backendApi('/api/cinemeta/search?q=' + enc + '&type=movie&limit=15').then(function (d) { return d.items || []; }).catch(function () { return []; })
    ]).then(function (lists) {
      var seen = {}, out = [];
      lists.forEach(function (arr) { arr.forEach(function (it) { var r = reg(it); if (!seen[r.id]) { seen[r.id] = 1; out.push(r); } }); });
      return out;
    });
  }
  function anilistSearch() {
    var query = 'query($s:String){ Page(perPage:30){ media(search:$s,type:ANIME,sort:SEARCH_MATCH){ id title{english romaji native} coverImage{extraLarge large color} bannerImage averageScore popularity episodes format status season seasonYear genres synonyms description(asHtml:false) } } }';
    return fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query: query, variables: { s: q } })
    }).then(function (r) { return r.json(); }).then(function (d) {
      var media = (((d || {}).data || {}).Page || {}).media || [];
      return media.map(function (m) {
        return reg({
          id: String(m.id), title: (m.title && (m.title.english || m.title.romaji)) || '', english: m.title && m.title.english, romaji: m.title && m.title.romaji, native: m.title && m.title.native,
          cover: m.coverImage && (m.coverImage.extraLarge || m.coverImage.large), banner: m.bannerImage || '', score: m.averageScore ? Math.round(m.averageScore / 10) : null,
          popularity: m.popularity || 0, episodes: m.episodes || 0, format: m.format || '', status: m.status || '', season: m.season || '', year: m.seasonYear || null,
          genres: m.genres || [], synonyms: m.synonyms || [], description: m.description || '', color: (m.coverImage && m.coverImage.color) || ''
        });
      });
    });
  }
  var jobs = [];
  if (mode === 'live') jobs = [liveSearch()];
  else if (mode === 'everything') jobs = [anilistSearch(), liveSearch()];
  else jobs = [anilistSearch()];
  return Promise.all(jobs.map(function (j) { return j.catch(function () { return []; }); })).then(function (lists) {
    var seen = {}, out = [];
    lists.forEach(function (arr) { arr.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; out.push(it); } }); });
    return out;
  });
}
function drillSearch(q, skipRecent) {
  q = (q || '').trim();
  if (!q) {
    discMode = 'browse'; discResults = [];
    renderDiscover();
    return;
  }
  discMode = 'search';
  if (!skipRecent) {
    state.recentSearches = [q].concat((state.recentSearches || []).filter(function (r) { return r.toLowerCase() !== q.toLowerCase(); })).slice(0, 8);
    save();
  }
  var root = $('#view-discover');
  function stillCurrent() { return discQ.trim().toLowerCase() === q.toLowerCase(); }
  function done(items) {
    discResults = items;
    if (!stillCurrent()) return;
    renderDiscover();
    var inp = $('#disc-search');
    if (inp) { inp.focus(); try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) {} }
  }
  /* instant local results first (already-loaded catalog), backend merges in */
  var local = localTitleMatches(q);
  if (local.length) {
    discResults = local;
    renderDiscChrome(root);
  } else if (root) {
    var box = root.querySelector('#disc-results');
    var count = root.querySelector('#disc-count');
    if (box) box.innerHTML = '<div class="grid-cards">' + skeletonCards(8) + '</div>';
    if (count) count.textContent = 'Searching…';
    renderDiscChrome(root);
  }
  backendTitleSearch(q).then(function (remote) {
    if (!stillCurrent()) return;
    var seen = {}, merged = [];
    discResults.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
    remote.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
    done(merged);
  }).catch(function () { done(local); });
}

/* ---------- full-screen search overlay ---------- */
function closeSearchOverlay() {
  var ov = document.getElementById('nz-search-overlay');
  if (ov) ov.remove();
}
window.closeSearchOverlay = closeSearchOverlay;
function openSearchOverlay() {
  closeSearchOverlay();
  var ov = document.createElement('div');
  ov.id = 'nz-search-overlay';
  ov.innerHTML = '<div class="nz-so-bar"><button type="button" class="icon-btn" id="nz-so-close" aria-label="Close search">' + ICO.back + '</button>' +
    '<div class="search-field" style="flex:1;margin:0">' + ICO.search + '<input id="nz-so-input" type="search" placeholder="Search titles…" autocomplete="off"></div></div>' +
    '<div class="nz-so-body" id="nz-so-body"></div>';
  document.body.appendChild(ov);
  var inp = ov.querySelector('#nz-so-input');
  var body = ov.querySelector('#nz-so-body');
  function rowHtml(it) {
    it = reg(it);
    return '<button type="button" class="nz-so-row ripple" data-open="' + it.id + '">' +
      (it.cover ? '<img loading="lazy" src="' + esc(it.cover) + '" alt="">' : '<span class="nz-so-nocover">' + esc((it.title[0] || '?').toUpperCase()) + '</span>') +
      '<span class="nz-so-main"><b>' + esc(it.title) + '</b><small>' + [it.year, it.format, it.episodes ? it.episodes + ' ep' : '', it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small></span>' +
      '<span class="nz-so-chev">›</span></button>';
  }
  function showInitial() {
    var html = '';
    var recents = state.recentSearches || [];
    if (recents.length) {
      html += '<div class="nz-so-sec">Recent searches</div><div class="nz-disc-chips" style="padding:0 0 6px">' + recents.map(function (r) { return '<button type="button" class="chip ripple" data-so-q="' + esc(r) + '">' + esc(r) + '</button>'; }).join('') + '</div>';
    }
    var trending = (CAT.trending || []).slice(0, 8);
    if (trending.length) html += '<div class="nz-so-sec">Trending now</div>' + trending.map(rowHtml).join('');
    if (!recents.length && !trending.length) html = '<div class="empty-state"><b>Search titles</b><p>Type to search the catalog.</p></div>';
    body.innerHTML = html;
  }
  function renderList(list, label) {
    body.innerHTML = (label ? '<div class="nz-so-sec">' + esc(label) + '</div>' : '') +
      (list.length ? list.map(rowHtml).join('') : '<div class="empty-state"><div class="es-icon">' + ICO.search + '</div><b>No matches</b><p>Nothing found. Try another title.</p></div>');
  }
  var deb = null, seq = 0;
  function runQuery(q) {
    var my = ++seq;
    q = (q || '').trim();
    if (!q) { showInitial(); return; }
    var local = localTitleMatches(q);
    renderList(local, local.length ? 'From your catalog' : '');
    backendTitleSearch(q).then(function (remote) {
      if (my !== seq) return;
      var seen = {}, merged = [];
      local.forEach(function (it) { seen[it.id] = 1; merged.push(it); });
      remote.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
      renderList(merged, merged.length ? 'Results for “' + q + '”' : '');
      state.recentSearches = [q].concat((state.recentSearches || []).filter(function (r) { return r.toLowerCase() !== q.toLowerCase(); })).slice(0, 8);
      save();
    }).catch(function () {});
  }
  inp.addEventListener('input', function () { clearTimeout(deb); deb = setTimeout(function () { runQuery(inp.value); }, 120); });
  inp.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSearchOverlay(); });
  ov.querySelector('#nz-so-close').onclick = closeSearchOverlay;
  body.addEventListener('click', function (e) {
    var chip = e.target.closest('[data-so-q]');
    if (chip) { inp.value = chip.dataset.soQ; runQuery(inp.value); inp.focus(); return; }
    if (e.target.closest('[data-open]')) closeSearchOverlay();
  });
  showInitial();
  setTimeout(function () { inp.focus(); }, 60);
}
window.openSearchOverlay = openSearchOverlay;

/* ---------- DETAIL ---------- */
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
  if (!d.dataset.bound) {
    d.dataset.bound = '1';
    d.addEventListener('click', function (e) { if (e.target === d) closeDetail(); });
  }
  requestAnimationFrame(function () { d.classList.add('open'); });
  $('#detail-scroll').scrollTop = 0;
  renderDetail();
  if (/^\d+$/.test(String(dtItem.id))) fetchDetailGql(dtItem.id);
  else fetchLiveDetail(dtItem);
}
window.openDetail = openDetail;
function closeDetail(instant) {
  if (!dtOpenFlag && !$('#detail').classList.contains('open')) return;
  dtOpenFlag = false;
  var d = $('#detail');
  d.classList.remove('open');
  setTimeout(function () { if (!dtOpenFlag) d.hidden = true; }, instant ? 0 : 340);
}
window.closeDetail = closeDetail;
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
  }).catch(function () {});
}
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
function fmtStatus(s) {
  return { FINISHED: 'Finished', RELEASING: 'Airing', NOT_YET_RELEASED: 'Upcoming', CANCELLED: 'Cancelled', HIATUS: 'On hiatus' }[s] || (s || '—');
}
function fmtNum(n) {
  n = Number(n || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(n);
}
function stripHtml(s) { return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '').trim(); }
function starsHtml(id, current) {
  var out = '';
  for (var i = 1; i <= 10; i++) out += '<button type="button" data-rate="' + i + '" data-rate-id="' + id + '" class="' + (i <= (current || 0) ? 'lit' : '') + '" aria-label="Rate ' + i + '">★</button>';
  return out;
}
function isLiveItemOf(it) {
  return !!(it && (it.cmId || it.tvId || /^cmtt/i.test(String(it.id)) || /^tv\d+/i.test(String(it.id)))) || S.contentMode === 'live';
}
function renderDetail() {
  var it = dtItem; if (!it) return;
  var g = dtGql || {};
  var inAnyList = listsContaining(it.id).length > 0;
  var myRating = (S.ratings || {})[String(it.id)] || 0;
  var tot = totalEps(it);
  var heroImg = it.banner || it.cover;
  var hasBanner = !!it.banner;
  var html = '';
  html += '<div class="nz-dt-hero">' +
    '<img class="nz-dt-bg' + (hasBanner ? '' : ' blurBg') + '" src="' + esc(heroImg) + '" alt="" loading="eager">' +
    (!hasBanner && it.cover ? '<img class="nz-dt-poster" src="' + esc(it.cover) + '" alt="">' : '') +
    '<div class="nz-dt-grad"></div>' +
    '<button type="button" class="dt-back ripple" id="dt-back" aria-label="Back">' + ICO.back.replace('width="22" height="22"', 'width="20" height="20"') + '</button>' +
    '<div class="nz-dt-hero-body">' +
    '<div class="nz-hero-badges">' + (it.score ? '<span class="nz-badge accent">★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '') +
    (it.status ? '<span class="nz-badge">' + esc(fmtStatus(it.status)) + '</span>' : '') + (it.format ? '<span class="nz-badge">' + esc(it.format) + '</span>' : '') + '</div>' +
    '<h1 class="nz-dt-title nz-serif">' + esc(it.title) + '</h1>' +
    (it.romaji && it.romaji !== it.title ? '<p class="nz-dt-native">' + esc(it.romaji) + '</p>' : '') +
    (UIV === 'aniyomi' ? '<p class="nz-dt-author">' + ICO.user + '<span>' + esc(((g.studios && g.studios.nodes && g.studios.nodes[0] && g.studios.nodes[0].name) || 'Unknown author')) + '</span></p>' : '') +
    '<div class="dt-meta"><span>' + esc([it.year, it.format, tot + (tot === 1 ? ' episode' : ' episodes'), it.status ? fmtStatus(it.status) : ''].filter(Boolean).join(' · ')) + '</span></div>' +
    '</div></div>';
  html += '<div class="nz-dt-actions">' +
    '<button type="button" class="nz-play-big ripple" id="dt-play"' + (UIV === 'aniyomi' && tot > 0 && Object.keys(watchedSet(it.id) || {}).length >= tot ? ' style="display:none"' : '') + '>' + ICO.playLg + ((UIV === 'aniyomi' && (state.continue || []).some(function (c) { return String(c.item.id) === String(it.id); })) ? 'Resume' : 'Play episode ' + nextUnwatched(it)) + '</button>' +
    '<div class="dt-roundrow">' +
    '<button type="button" class="dt-round ripple' + (inAnyList ? ' on' : '') + '" id="dt-list"><span class="dt-ic">' + ICO.bookmark + '</span><span class="dt-round-lbl">' + (UIV === 'aniyomi' ? (inAnyList ? 'In library' : 'Favorite') : (inAnyList ? 'Saved' : 'List')) + '</span></button>' +
    '<button type="button" class="dt-round ripple" id="dt-download"><span class="dt-ic">' + ICO.download + '</span><span class="dt-round-lbl">Save</span></button>' +
    '<button type="button" class="dt-round ripple" id="dt-share"><span class="dt-ic">' + ICO.share + '</span><span class="dt-round-lbl">Share</span></button>' +
    '<button type="button" class="dt-round ripple" id="dt-rate"><span class="dt-ic">' + ICO.star + '</span><span class="dt-round-lbl">' + (myRating ? myRating + '/10' : 'Rate') + '</span></button>' +
    '</div></div>';
  if (isLiveItemOf(it)) {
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
function renderAnOverview(it, g) {
  var desc = stripHtml(it.description || '');
  var html = '<p class="syn" id="dt-syn">' + esc(desc.length > 260 ? desc.slice(0, 260).trim() + '\u2026' : desc) + '</p>';
  if (desc.length > 260) html += '<button type="button" class="read-more" id="dt-readmore">Read more</button>';
  if ((it.genres || []).length) {
    html += '<div class="genre-chips">' + it.genres.map(function (gn) { return '<button type="button" class="chip ripple" data-dt-genre="' + esc(gn) + '">' + esc(gn) + '</button>'; }).join('') + '</div>';
  }
  html += episodesHtml(it);
  return html;
}
function dtTabHtml(it, g) {
  if (UIV === 'aniyomi') return renderAnOverview(it, g);
  if (dtTab === 'episodes') return episodesHtml(it);
  if (dtTab === 'cast') return castHtml(it, g);
  if (dtTab === 'more') return moreHtml(it, g);
  return overviewHtml(it, g);
}
function dRow(k, v) { return '<div class="drow"><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>'; }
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
    dRow('Status', fmtStatus(it.status)) +
    dRow('Season', [it.season, it.year].filter(Boolean).join(' ') || '—') +
    (studio ? dRow('Studio', studio) : '') +
    (g.duration ? dRow('Episode length', g.duration + ' min') : '') +
    dRow('Format', it.format || '—') +
    (it.native ? dRow('Native title', it.native) : '') +
    ((it.synonyms || []).length ? dRow('Also known as', it.synonyms.slice(0, 3).join(', ')) : '') +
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
function episodesHtml(it) {
  var orderBtn = '<button type="button" class="select-pill ripple" id="dt-ep-order">' + (dtEpDesc ? 'Oldest first' : 'Newest first') + '</button><button type="button" class="select-pill ripple" id="dt-shuffle-ep">Shuffle ep</button><button type="button" class="select-pill ripple" id="dt-mark-season">Mark watched</button>';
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
    var html2 = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:13px;flex-wrap:wrap;gap:8px">' +
      '<span style="color:var(--muted);font-size:13px;font-weight:600">' + it.episodesList.length + ' episodes · ' + seasons.length + (seasons.length === 1 ? ' season' : ' seasons') + '</span>' +
      '<span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' + (seasons.length > 1 ? '<button type="button" class="select-pill ripple" id="dt-season">Season ' + dtSeason + ' ▾</button>' : '') + orderBtn + '</span></div>';
    it.episodesList.filter(function (e) { return e.season === dtSeason; }).sort(function (a, b) { return dtEpDesc ? b.number - a.number : a.number - b.number; }).forEach(function (e) {
      var isW = !!w2[e.number];
      html2 += '<div class="ep-row"><button type="button" class="ep-main ripple" data-dt-play-ep="' + e.number + '">' +
        '<span class="ep-num">' + e.number + '</span>' +
        '<img class="ep-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' +
        '<span class="ep-txt"><b>' + (UIV === 'aniyomi' ? esc('Episode ' + e.number + (e.name ? ' - ' + e.name : '')) : esc(e.name || ('Episode ' + e.number))) + '</b><small>' + (UIV === 'aniyomi' ? esc(_anEpDate(e.airdate)) : esc(e.airdate || ('Episode ' + e.number))) + '</small></span>' +
        (isW ? '<span class="ep-watched">✓</span>' : '') + '</button>' +
        '<span class="list-actions"><button type="button" class="mini-btn" data-epwatch="' + e.number + '" aria-label="Toggle watched">' + (isW ? ICO.check : ICO.eye) + '</button>' +
        '<button type="button" class="mini-btn" data-epdl="' + e.number + '" aria-label="Download episode">' + ICO.download + '</button></span></div>';
    });
    return html2;
  }
  var tot = totalEps(it);
  var per = 24;
  var parts = Math.max(1, Math.ceil(tot / per));
  if (dtPart > parts) dtPart = parts;
  var from = (dtPart - 1) * per + 1, to = Math.min(tot, dtPart * per);
  var w = watchedSet(it.id);
  var html = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:13px;flex-wrap:wrap;gap:8px">' +
    '<span style="color:var(--muted);font-size:13px;font-weight:600">' + (it.airedEpisodes && tot > it.airedEpisodes ? it.airedEpisodes + ' aired · episode ' + it.airedEpisodes + ' latest' : tot + (tot === 1 ? ' episode' : ' episodes')) + '</span>' +
    '<span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' + (parts > 1 ? '<button type="button" class="select-pill ripple" id="dt-part">Part ' + dtPart + ' ▾</button>' : '') + orderBtn + '</span></div>';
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
      '<button type="button" class="mini-btn" data-epwatch="' + ep + '" aria-label="Toggle watched">' + (isW ? ICO.check : ICO.eye) + '</button>' +
      '<button type="button" class="mini-btn" data-epdl="' + ep + '" aria-label="Download episode">' + ICO.download + '</button>' +
      '</span></div>';
  }
  return html;
}
function castHtml(it, g) {
  var edges = (g && g.characters && g.characters.edges) || [];
  if (edges.length) {
    return '<div class="nz-rail" style="padding-top:4px">' + edges.map(function (e) {
      var va = (e.voiceActors || [])[0] || {};
      return '<div class="nz-cast-card"><img loading="lazy" src="' + esc((e.node.image || {}).large || '') + '" alt=""><b>' + esc(e.node.name.full) + '</b><small>' + esc(e.role || '') + '</small>' + (va.name ? '<small class="nz-cast-va">' + esc(va.name.full) + '</small>' : '') + '</div>';
    }).join('') + '</div>';
  }
  if (Array.isArray(it.cast) && it.cast.length) {
    return '<div class="nz-rail" style="padding-top:4px">' + it.cast.map(function (c) {
      return '<div class="nz-cast-card"><b>' + esc(typeof c === 'string' ? c : (c.name || '')) + '</b></div>';
    }).join('') + '</div>';
  }
  return '<div class="empty-state"><div class="es-icon">' + ICO.user + '</div><b>No cast listed</b><p>Cast information isn’t available for this title yet.</p></div>';
}
function moreHtml(it, g) {
  var recs = [];
  var nodes = g && g.recommendations && g.recommendations.nodes;
  if (nodes) {
    nodes.forEach(function (n) {
      var m = n.mediaRecommendation;
      if (m) recs.push(reg({ id: String(m.id), title: (m.title.english || m.title.romaji) || '', cover: (m.coverImage && m.coverImage.large) || '', banner: m.bannerImage || '', score: m.averageScore ? Math.round(m.averageScore / 10) : null, format: m.format || '', year: m.seasonYear || null }));
    });
  }
  if (!recs.length) {
    var gs = new Set(it.genres || []);
    recs = POOL.filter(function (x) { return String(x.id) !== String(it.id) && (x.genres || []).some(function (gn) { return gs.has(gn); }); });
  }
  if (!recs.length) return '<div class="empty-state"><div class="es-icon">' + ICO.play + '</div><b>Nothing similar yet</b><p>Recommendations for this title will show up here.</p></div>';
  return '<div class="grid-cards" style="padding:0">' + recs.slice(0, 12).map(function (r) { return nzCard(r); }).join('') + '</div>';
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
      if (syn) syn.textContent = expanded ? fullDesc : fullDesc.slice(0, 260).trim() + '…';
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
    var tot2 = totalEps(it), parts2 = Math.ceil(tot2 / 24);
    var opts = [];
    for (var p = 1; p <= parts2; p++) opts.push({ label: 'Part ' + p, sub: 'Episodes ' + ((p - 1) * 24 + 1) + '–' + Math.min(tot2, p * 24), value: p, checked: dtPart === p });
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
      var tot3 = totalEps(it), per3 = 24, f3 = (dtPart - 1) * per3 + 1, t3 = Math.min(tot3, dtPart * per3);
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
function refreshAfterListChange(id) {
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
function anItemsCountFor(catKey) {
  try {
    if (catKey === 'all') {
      var _seen = {};
      var _n = 0;
      (window.allListKeys ? allListKeys() : []).forEach(function (l) {
        listItems(l.key).forEach(function (it) { if (!_seen[it.id]) { _seen[it.id] = 1; _n++; } });
      });
      return _n;
    }
    return listItems(catKey).length;
  } catch (e) { return null; }
}
function _anDayLabel(ts) {
  var d = new Date(ts || 0);
  var mm = String(d.getMonth() + 1).padStart(2, '0');
  var dd = String(d.getDate()).padStart(2, '0');
  var yy = String(d.getFullYear()).slice(-2);
  return mm + '/' + dd + '/' + yy;
}
function _anRel(ts) {
  var d = new Date(ts || 0);
  var now = new Date();
  function _day(x) { return x.getFullYear() + '-' + (x.getMonth() + 1) + '-' + x.getDate(); }
  if (_day(d) === _day(now)) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  var y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (_day(d) === _day(y)) return 'Yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
function renderAnBrowse(root) {
  var mode = window.__anBrowseMode || 'anime';
  function tabsHtml() {
    return '<div class="an-cat-row">' +
      '<button type="button" class="an-cat-chip' + (mode === 'anime' ? ' on' : '') + '" data-an-bmode="anime">Anime Sources</button>' +
      '<button type="button" class="an-cat-chip' + (mode === 'live' ? ' on' : '') + '" data-an-bmode="live">Live-action Sources</button></div>';
  }
  root.innerHTML = tabsHtml() + '<div class="an-date-head" style="padding-top:14px">Loading sources\u2026</div>';
  root.querySelectorAll('[data-an-bmode]').forEach(function (b) { b.onclick = function () { window.__anBrowseMode = b.dataset.anBmode; renderAnBrowse(root); }; });
  var pinned = [];
  try { pinned = JSON.parse(localStorage.getItem('aniyomi-pinned-sites') || '[]'); } catch (e) {}
  function savePinned() { try { localStorage.setItem('aniyomi-pinned-sites', JSON.stringify(pinned)); } catch (e) {} }
  function icoBg(name) { var h = 0; for (var i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) % 360; return 'hsl(' + h + ' 45% 38%)'; }
  function rowHtml(sv, stats) {
    var isPin = pinned.indexOf(sv.url) >= 0;
    var st = (stats && stats[sv.url]) || {};
    var latest = !!(st && (st.ok || 0) > 0);
    return '<button type="button" class="an-src-row ripple" data-an-site="' + esc(sv.url) + '" data-an-sitename="' + esc(sv.name) + '">' +
      '<span class="an-src-ico" style="background:' + icoBg(sv.name) + '">' + esc((sv.name || '?').charAt(0).toUpperCase()) + '<img class="an-src-fav" src="https://www.google.com/s2/favicons?domain=' + esc(sv.host || '') + '&sz=64" alt="" loading="lazy" onerror="this.remove()"></span>' +
      '<span class="an-src-main"><b>' + esc(sv.name) + '</b><small>' + esc(mode === 'live' ? 'Movies & TV' : 'Anime') + '</small></span>' +
      (latest ? '<span class="an-src-latest">Latest</span>' : '') +
      '<span class="an-src-pin' + (isPin ? ' on' : '') + '" data-an-pin="' + esc(sv.url) + '" role="button" aria-label="Pin source">' + ICO.star + '</span></button>';
  }
  Promise.all([
    backendApi('/api/sites?mode=' + mode).catch(function () { return { sites: [] }; }),
    backendApi('/api/sites/stats').catch(function () { return { stats: {} }; }),
  ]).then(function (res) {
    var sites = (res[0] && res[0].sites) || [];
    var stats = (res[1] && res[1].stats) || {};
    var headEl = root.querySelector('.an-date-head');
    if (!sites.length) { if (headEl) headEl.textContent = 'No sources available'; return; }
    var byUrl = {};
    sites.forEach(function (sv) { byUrl[sv.url] = sv; });
    var lastUsed = null, bestTs = -1;
    Object.keys(stats).forEach(function (u) {
      var st2 = stats[u] || {};
      var ts2 = st2.last || st2.ts || 0;
      if (byUrl[u] && ts2 > bestTs && (st2.ok || 0) > 0) { bestTs = ts2; lastUsed = byUrl[u]; }
    });
    var pinnedSites = pinned.map(function (u) { return byUrl[u]; }).filter(Boolean);
    var rest = sites.filter(function (sv) { return !(lastUsed && sv.url === lastUsed.url) && pinned.indexOf(sv.url) < 0; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); });
    var html = '';
    if (lastUsed) html += '<div class="an-sec-head">Last used</div>' + rowHtml(lastUsed, stats);
    if (pinnedSites.length) html += '<div class="an-sec-head">Pinned</div>' + pinnedSites.map(function (sv) { return rowHtml(sv, stats); }).join('');
    html += '<div class="an-sec-head">All sources</div>' + rest.map(function (sv) { return rowHtml(sv, stats); }).join('');
    root.innerHTML = tabsHtml() + html;
    root.querySelectorAll('[data-an-bmode]').forEach(function (b) { b.onclick = function () { window.__anBrowseMode = b.dataset.anBmode; renderAnBrowse(root); }; });
    root.querySelectorAll('[data-an-pin]').forEach(function (el) {
      el.addEventListener('click', function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        var u2 = el.dataset.anPin;
        var ix = pinned.indexOf(u2);
        if (ix >= 0) pinned.splice(ix, 1); else pinned.push(u2);
        savePinned();
        renderAnBrowse(root);
      });
    });
    root.querySelectorAll('[data-an-site]').forEach(function (row) {
      row.addEventListener('click', function () {
        S.pinnedSite = row.dataset.anSite;
        save();
        toast('Source: ' + row.dataset.anSitename);
        window.__anBrowseCatalog = true;
        switchTab('discover');
      });
    });
  });
}
function prependAnMore() {
  if (S.incognito === undefined) S.incognito = false;
  var root = $('#view-settings');
  if (!root || root.querySelector('[data-anmore]')) return;
  var wrap = document.createElement('div');
  if (S.downloadedOnly === undefined) S.downloadedOnly = false;
  wrap.innerHTML =
    '<div class="an-logohead"><svg viewBox="0 0 28 28" width="72" height="72"><rect width="28" height="28" rx="8" fill="#211f26"/><path d="M11 8.5l8 5.5-8 5.5z" fill="#d0bcff"/></svg></div>' +
    setToggleRow('downloadedOnly', ICO.download, 'Downloaded only', 'Filters all entries in your library') +
    setToggleRow('incognito', ICO.eye, 'Incognito mode', 'Pauses watching history') +
    '<button type="button" class="set-row ripple" data-anmore="history">' + setRowIcon(ICO.clock) + '<span class="sr-txt"><b>History</b></span><span class="set-chev">\u203a</span></button>' +
    '<button type="button" class="set-row ripple" data-anmore="downloads">' + setRowIcon(ICO.download) + '<span class="sr-txt"><b>Download queue</b></span><span class="set-chev">\u203a</span></button>' +
    '<button type="button" class="set-row ripple" data-anmore="pack">' + setRowIcon(ICO.download) + '<span class="sr-txt"><b>Import provider pack</b><small>Learned sites from Termux (.zip)</small></span><span class="set-chev">\u203a</span></button>' +
    '<button type="button" class="set-row ripple" data-anmore="categories">' + setRowIcon(ICO.list) + '<span class="sr-txt"><b>Categories</b></span><span class="set-chev">\u203a</span></button>' +
    '<button type="button" class="set-row ripple" data-anmore="stats">' + setRowIcon(ICO.star) + '<span class="sr-txt"><b>Statistics</b></span><span class="set-chev">\u203a</span></button>' +
    '<div class="an-more-div"></div>';
  root.insertBefore(wrap, root.firstChild);
  root.querySelectorAll('[data-pref="incognito"],[data-pref="downloadedOnly"]').forEach(function (btn) {
    btn.onclick = function () {
      var k = btn.dataset.pref;
      S[k] = !S[k];
      save();
      var sw = btn.querySelector('.switch');
      if (sw) sw.classList.toggle('on', !!S[k]);
      if (k === 'incognito') toast(S.incognito ? 'Incognito on \u2014 history paused' : 'Incognito off');
    };
  });
  var hb = root.querySelector('[data-anmore="history"]');
  if (hb) hb.onclick = function () { switchTab('library'); };
  var db = root.querySelector('[data-anmore="downloads"]');
  if (db) db.onclick = function () { window.__anDlFlag = true; switchTab('downloads'); };
  var pk = root.querySelector('[data-anmore="pack"]');
  if (pk) pk.onclick = function () {
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.zip,application/zip';
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      toast('Importing pack\u2026');
      var rd = new FileReader();
      rd.onload = function () {
        var b64 = String(rd.result || '').split(',')[1] || '';
        backendApi('/api/pack/import', { method: 'POST', body: JSON.stringify({ zip_b64: b64 }) }).then(function (r) {
          if (r && r.ok) toast('Pack applied \u2014 engine restarting\u2026');
          else toast('Pack import failed: ' + ((r && (r.error || r.output)) || 'unknown error'));
        }).catch(function (e) { toast('Pack import failed: ' + e); });
      };
      rd.readAsDataURL(f);
    };
    inp.click();
  };
  var cb = root.querySelector('[data-anmore="categories"]');
  if (cb) cb.onclick = function () {
    var rows = (window.allListKeys ? allListKeys() : []).map(function (l) {
      return '<button type="button" class="sheet-row ripple" data-an-catgo="' + esc(l.key) + '"><span class="sr-icon">' + ICO.list + '</span><span class="sr-txt"><b>' + esc(l.label) + '</b><small>' + listItems(l.key).length + ' titles</small></span></button>';
    }).join('');
    var body = openSheet('Categories', '<div>' + rows + '</div>');
    body.querySelectorAll('[data-an-catgo]').forEach(function (b) {
      b.onclick = function () { window.__anLibCat = b.dataset.anCatgo; closeSheet(); switchTab('home'); };
    });
  };
  var sb = root.querySelector('[data-anmore="stats"]');
  if (sb) sb.onclick = function () {
    var histN = (state.history || []).length;
    var secs = (state.history || []).reduce(function (a2, h) { return a2 + (h.pos || 0); }, 0);
    var libN = 0;
    var _seen = {};
    (window.allListKeys ? allListKeys() : []).forEach(function (l) { listItems(l.key).forEach(function (it) { if (!_seen[it.id]) { _seen[it.id] = 1; libN++; } }); });
    var dlN = (state.downloads || []).length;
    openSheet('Statistics', '<div class="an-stats">' +
      '<div><b>' + libN + '</b><span>Titles in library</span></div>' +
      '<div><b>' + histN + '</b><span>Episodes watched</span></div>' +
      '<div><b>' + Math.round(secs / 3600) + 'h</b><span>Time watched</span></div>' +
      '<div><b>' + dlN + '</b><span>Downloads</span></div></div>');
  };
}
function _anSetCountPill(n) {
  var pill = document.getElementById('tb-count-pill');
  if (!pill) return;
  if (n == null || n === undefined) { pill.hidden = true; pill.textContent = ''; return; }
  pill.hidden = false;
  pill.textContent = String(n);
}
function _anToolbarBind() {
  var ff = document.getElementById('btn-tb-filter');
  if (ff && !ff.dataset.anBound) {
    ff.dataset.anBound = '1';
    ff.onclick = function () {
      if (document.body.dataset.anTab === 'discover') {
        var df = document.getElementById('disc-filters');
        if (df) df.click();
        return;
      }
      openAnLibFilter();
    };
  }
  var cal = document.getElementById('btn-tb-cal');
  if (cal && !cal.dataset.anBound) {
    cal.dataset.anBound = '1';
    cal.onclick = function () {
      window.__anUpShowAll = !window.__anUpShowAll;
      toast(window.__anUpShowAll ? 'Showing all updates' : 'Showing last 7 days');
      renderAnUpdates(document.getElementById('view-downloads'));
    };
  }
  var ch = document.getElementById('btn-tb-clearhist');
  if (ch && !ch.dataset.anBound) {
    ch.dataset.anBound = '1';
    ch.onclick = function () {
      if (!(state.history || []).length) { toast('History is already empty'); return; }
      confirmDialog('Clear history?', 'Removes every watched episode from your history.', 'Clear all').then(function (ok) {
        if (!ok) return;
        state.history = [];
        save();
        renderAnHistory(document.getElementById('view-library'));
        toast('History cleared');
      });
    };
  }
  var ov = document.getElementById('btn-tb-overflow');
  if (ov && !ov.dataset.anBound) {
    ov.dataset.anBound = '1';
    ov.onclick = function () {
      var body = openSheet('Library options',
        '<button type="button" class="sheet-row ripple" data-an-ov="update-lib">' + setRowIcon(ICO.refresh || ICO.clock) + '<span class="sr-txt"><b>Update library</b></span></button>' +
        '<button type="button" class="sheet-row ripple" data-an-ov="update-cat">' + setRowIcon(ICO.clock) + '<span class="sr-txt"><b>Update category</b></span></button>' +
        '<button type="button" class="sheet-row ripple" data-an-ov="random">' + setRowIcon(ICO.star) + '<span class="sr-txt"><b>Open random entry</b></span></button>');
      body.querySelectorAll('[data-an-ov]').forEach(function (b) {
        b.onclick = function () {
          closeSheet();
          if (b.dataset.anOv === 'random') {
            var rnd = document.getElementById('btn-tb-random');
            if (rnd) rnd.click();
            return;
          }
          toast('Updating library\u2026');
          loadCatalog().then(function () { renderHome(); toast('Library updated'); });
        };
      });
    };
  }
}
function _anFilterTint() {
  var ff = document.getElementById('btn-tb-filter');
  if (!ff) return;
  var F = window.__anLibFilter || {};
  var anyF = F.downloaded || F.unseen || F.started || F.bookmarked || F.completed || F.tracked;
  ff.style.color = anyF ? '#FFD54F' : '';
}
function openAnLibFilter() {
  var F = window.__anLibFilter || (window.__anLibFilter = { downloaded: false, unseen: false, started: false, bookmarked: false, completed: false, tracked: false });
  var SORTE = window.__anLibSort || 'alpha';
  var COLS = window.__anLibCols || 2;
  var showBadges = window.__anLibBadges !== false;
  var showTitles = window.__anLibTitles !== false;
  var activeTab = window.__anLibFilterTab || 'filter';
  function checkRow(key, label) {
    return '<button type="button" class="sheet-row ripple" data-an-f="' + key + '"><span class="an-check' + (F[key] ? ' on' : '') + '">' + (F[key] ? '\u2713' : '') + '</span><span class="sr-txt"><b>' + label + '</b></span></button>';
  }
  function radioRow(key, label, on) {
    return '<button type="button" class="sheet-row ripple" data-an-s="' + key + '"><span class="sr-txt"><b>' + label + '</b></span><span class="radio-dot' + (on ? ' on' : '') + '"></span></button>';
  }
  function renderSheet() {
    var tabs = [['filter', 'Filter'], ['sort', 'Sort'], ['display', 'Display']].map(function (t) {
      return '<button type="button" class="an-cat-chip' + (activeTab === t[0] ? ' on' : '') + '" data-an-ftab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    var pane = '';
    if (activeTab === 'filter') {
      pane = checkRow('downloaded', 'Downloaded') + checkRow('unseen', 'Unseen') + checkRow('started', 'Started') +
        checkRow('bookmarked', 'Bookmarked') + checkRow('completed', 'Completed') + checkRow('tracked', 'Tracked');
    } else if (activeTab === 'sort') {
      pane = radioRow('alpha', 'Alphabetical', SORTE === 'alpha') + radioRow('total', 'Total episodes', SORTE === 'total') +
        radioRow('unseen', 'Unseen count', SORTE === 'unseen') + radioRow('recent', 'Last read', SORTE === 'recent');
    } else {
      pane = radioRow('cols2', 'Grid size: Large (2)', COLS === 2) + radioRow('cols3', 'Grid size: Medium (3)', COLS === 3) +
        radioRow('cols4', 'Grid size: Small (4)', COLS === 4) +
        '<button type="button" class="sheet-row ripple" data-an-disp="badges"><span class="an-check' + (showBadges ? ' on' : '') + '">' + (showBadges ? '\u2713' : '') + '</span><span class="sr-txt"><b>Show badges</b></span></button>' +
        '<button type="button" class="sheet-row ripple" data-an-disp="titles"><span class="an-check' + (showTitles ? ' on' : '') + '">' + (showTitles ? '\u2713' : '') + '</span><span class="sr-txt"><b>Show titles</b></span></button>';
    }
    var body = openSheet('Filter', '<div class="an-seg-tabs" style="padding:0 0 10px">' + tabs + '</div><div>' + pane + '</div>');
    body.querySelectorAll('[data-an-ftab]').forEach(function (b) {
      b.onclick = function () { activeTab = b.dataset.anFtab; window.__anLibFilterTab = activeTab; renderSheet(); };
    });
    body.querySelectorAll('[data-an-f]').forEach(function (b) {
      b.onclick = function () { F[b.dataset.anF] = !F[b.dataset.anF]; renderSheet(); renderHome(); _anFilterTint(); };
    });
    body.querySelectorAll('[data-an-s]').forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.anS;
        if (k.indexOf('cols') === 0) window.__anLibCols = Number(k.slice(4));
        else window.__anLibSort = k;
        SORTE = window.__anLibSort || 'alpha';
        COLS = window.__anLibCols || 2;
        renderSheet();
      };
    });
    body.querySelectorAll('[data-an-disp]').forEach(function (b) {
      b.onclick = function () {
        if (b.dataset.anDisp === 'badges') { showBadges = !showBadges; window.__anLibBadges = showBadges; }
        else { showTitles = !showTitles; window.__anLibTitles = showTitles; }
        renderSheet();
        renderHome();
      };
    });
    return body;
  }
  renderSheet();
}
function _anEpDate(raw) {
  var sTxt = String(raw || '').trim();
  var d = sTxt && !isNaN(Date.parse(sTxt)) ? new Date(sTxt) : null;
  var base = d ? (String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0') + '/' + String(d.getFullYear()).slice(-2)) : sTxt;
  var aud = (typeof dtAudio !== 'undefined' && dtAudio === 'dub') ? 'DUBBED' : 'SUBBED';
  return (base ? base + ' \u00b7 ' : '') + aud;
}
function renderAnHistory(root) {
  var hist = (state.history || []).slice().sort(function (a, b) { return b.ts - a.ts; });
  var html = '';
  if (!hist.length) {
    html += '<div class="empty-state"><div class="es-icon">' + ICO.clock + '</div><b>No history yet</b><p>Series you watch will appear here, with your place saved.</p><button type="button" class="btn-primary an-go-browse">Browse</button></div>';
  } else {
    var lastDay = '';
    hist.forEach(function (h, i) {
      var it = reg(h.item);
      var dl = _anDayLabel(h.ts);
      if (dl !== lastDay) { html += '<div class="an-date-head">' + esc(dl) + '</div>'; lastDay = dl; }
      var isFavH = inList('favourites', it.id);
      html += '<div class="an-up-row" role="button" tabindex="0" data-long="' + it.id + '" data-an-play-id="' + it.id + '" data-an-play-ep="' + h.ep + '">' +
        (it.cover ? '<span class="an-up-coverwrap" data-an-cover-id="' + it.id + '"><img class="an-up-cover" loading="lazy" src="' + esc(it.cover) + '" alt=""></span>' : '') +
        '<span class="an-up-main"><b>' + esc(it.title) + '</b><small>Episode ' + h.ep + ' \u00b7 ' + _anRel(h.ts) + '</small></span>' +
        (isFavH ? '' : '<button type="button" class="an-up-iconbtn" data-an-hist-fav="' + i + '" aria-label="Add to library">' + ICO.heart + '</button>') +
        '<button type="button" class="an-up-iconbtn" data-an-hist-del="' + i + '" aria-label="Remove from history">' + ICO.trash + '</button></div>';
    });
  }
  root.innerHTML = html;
  root.querySelectorAll('[data-an-hist-del]').forEach(function (el) {
    el.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      var idx = Number(el.dataset.anHistDel);
      var sorted = (state.history || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var rec = sorted[idx];
      if (!rec) return;
      state.history = (state.history || []).filter(function (h) { return !(h.ts === rec.ts && h.ep === rec.ep && String(h.item.id) === String(rec.item.id)); });
      save();
      renderAnHistory(root);
      toast('Removed from history', 'Undo', function () {
        state.history.push(rec);
        if (window.dedupeProgress) window.dedupeProgress();
        save();
        renderAnHistory(root);
      });
    });
  });
  root.querySelectorAll('[data-an-hist-fav]').forEach(function (el) {
    el.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var idx = Number(el.dataset.anHistFav);
      var sortedF = (state.history || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var recF = sortedF[idx];
      if (!recF) return;
      listAdd('favourites', reg(recF.item));
      save();
      toast('Added to library');
      renderAnHistory(root);
    });
  });
  root.querySelectorAll('[data-an-play-id]').forEach(function (row) {
    row.addEventListener('click', function (ev) {
      if (ev.target.closest('[data-an-hist-del],[data-an-hist-fav]')) return;
      ev.stopPropagation();
      var coverEl = ev.target.closest('[data-an-cover-id]');
      if (coverEl) { openDetail(coverEl.dataset.anCoverId); return; }
      var itP = findItem(row.dataset.anPlayId);
      if (itP) playItem(itP, Number(row.dataset.anPlayEp || 1), null);
    });
  });
  var gb = root.querySelector('.an-go-browse');
  if (gb) gb.onclick = function () { switchTab('discover'); };
}
function renderAnUpdates(root) {
  var cw = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
  var _lastTs = 0;
  cw.forEach(function (c) { if (c.ts > _lastTs) _lastTs = c.ts; });
  (state.history || []).forEach(function (h) { if (h.ts > _lastTs) _lastTs = h.ts; });
  var _upTab = window.__anUpTab || 'anime';
  if (!window.__anUpShowAll) {
    var _cut = Date.now() - 7 * 86400e3;
    cw = cw.filter(function (c) { return c.ts >= _cut; });
  }
  cw = cw.filter(function (c) {
    var _live = false;
    try { _live = isLiveItemOf(reg(c.item)); } catch (e) {}
    return _upTab === 'live' ? _live : !_live;
  });
  var html = '<div class="an-cat-row">' +
    '<button type="button" class="an-cat-chip' + (_upTab === 'anime' ? ' on' : '') + '" data-an-uptab="anime">Anime</button>' +
    '<button type="button" class="an-cat-chip' + (_upTab === 'live' ? ' on' : '') + '" data-an-uptab="live">Manga</button></div>' +
    (_lastTs ? '<div class="an-lastupd">Library last updated: ' + new Date(_lastTs).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + '</div>' : '');
  if (cw.length) {
    var lastDay = '';
    cw.forEach(function (c, i) {
      var it = reg(c.item);
      var dl = _anDayLabel(c.ts);
      if (dl !== lastDay) { html += '<div class="an-date-head">' + esc(dl) + '</div>'; lastDay = dl; }
      html += '<div class="an-up-row" role="button" tabindex="0" data-open="' + it.id + '" data-long="' + it.id + '">' +
        (it.cover ? '<img class="an-up-cover" loading="lazy" src="' + esc(it.cover) + '" alt="">' : '') +
        '<span class="an-up-main"><b>' + esc(it.title) + '</b><small><span class="an-bullet">\u25cf</span>Ep. ' + c.ep + '</small></span>' +
        '<button type="button" class="an-up-dlbtn" data-an-dl="' + i + '" aria-label="Download episode">' + ICO.download + '</button>' +
        '</div>';
    });
  }
  if (catLoaded && CAT.airing && CAT.airing.length) {
    html += edIndex('Airing soon', CAT.airing, 'schedule');
  }
  if (!cw.length && !(CAT.airing && CAT.airing.length)) {
    html += '<div class="empty-state"><div class="es-icon">' + ICO.clock + '</div><b>No updates yet</b><p>New episodes from your library will appear here. Add series from Browse to get started.</p><button type="button" class="btn-primary an-go-browse">Browse</button></div>';
  }
  root.innerHTML = html;
  root.querySelectorAll('[data-an-cw-remove]').forEach(function (el) {
    el.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      var idx = Number(el.dataset.anCwRemove);
      var sorted = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var rec = sorted[idx];
      if (!rec) return;
      state.continue = (state.continue || []).filter(function (c) { return !(c.ts === rec.ts && c.ep === rec.ep && String(c.item.id) === String(rec.item.id)); });
      save();
      renderAnUpdates(root);
      toast('Removed from Continue watching', 'Undo', function () {
        state.continue.push(rec);
        if (window.dedupeProgress) window.dedupeProgress();
        save();
        renderAnUpdates(root);
      });
    });
  });
  root.querySelectorAll('[data-an-dl]').forEach(function (el) {
    el.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      var idx2 = Number(el.dataset.anDl);
      var sorted2 = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var rec2 = sorted2[idx2];
      if (rec2) addDownload(reg(rec2.item), rec2.ep);
    });
  });
  root.querySelectorAll('[data-an-uptab]').forEach(function (b) {
    b.onclick = function () { window.__anUpTab = b.dataset.anUptab; renderAnUpdates(root); };
  });
  var gb = root.querySelector('.an-go-browse');
  if (gb) gb.onclick = function () { switchTab('discover'); };
}
function renderLibrary() {
  var root = $('#view-library');
  if (!root) return;
  if (UIV === 'aniyomi') return renderAnHistory(root);
  var seg = S.libSeg || 'lists';
  var html = '<div class="nz-head"><h1 class="nz-serif">My List</h1><p>Your collection on this device</p></div>';
  html += '<div style="padding:14px var(--pad) 0"><div class="segmented">' +
    '<button type="button" data-lib-seg="lists" class="' + (seg === 'lists' ? 'on' : '') + '">My lists</button>' +
    '<button type="button" data-lib-seg="history" class="' + (seg === 'history' ? 'on' : '') + '">History</button>' +
    '<button type="button" data-lib-seg="files" class="' + (seg === 'files' ? 'on' : '') + '">Files</button></div></div>';
  if (seg === 'lists') {
    var curListLabel = S.libList === 'all' ? 'All lists' : (((allListKeys().find(function (l) { return l.key === S.libList; }) || {}).label) || 'My List');
    html += '<div style="display:flex;gap:8px;padding:14px var(--pad) 0">' +
      '<div class="search-field" style="flex:1;margin:0;min-width:0">' + ICO.search + '<input id="lib-search" type="search" placeholder="Search this list…" value="' + esc(libQuery) + '" autocomplete="off"></div>' +
      '<button type="button" class="select-pill ripple" id="lib-filterbtn" style="height:48px;flex:none">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>' + esc(curListLabel) + '</span></button></div>';
    var entries = libCurrentItems();
    html += '<div id="lib-content">';
    if (!entries.length) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.bookmark + '</div><b>Nothing here yet</b><p>' +
        (libQuery ? 'No titles in this list match “' + esc(libQuery) + '”.' : 'Titles you save will show up here. Find something to watch and tap “My List”.') +
        '</p><button type="button" class="btn-primary" data-lib-browse="1">Browse Discover</button></div>';
    } else if (S.libGrid === 'grid') {
      html += '<div class="grid-cards">' + entries.map(function (e) { return nzCard(e.item); }).join('') + '</div>';
    } else {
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
    }
    html += '</div>';
  } else if (seg === 'files') {
    html += '<div>' + filesHtml() + '</div>';
    root.innerHTML = html;
    bindLibrary(root);
    loadLibFiles();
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
  root.innerHTML = html;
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
      radioRow('lf-layout', 'list', 'List', 'Rows with artwork and actions', S.libGrid !== 'grid') +
      radioRow('lf-layout', 'grid', 'Grid', 'Poster grid', S.libGrid === 'grid') +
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
  var fb = root.querySelector('#lib-filterbtn');
  if (fb) fb.onclick = function () { openLibFilter(); };
  root.querySelectorAll('[data-lib-seg]').forEach(function (b) { b.onclick = function () { S.libSeg = b.dataset.libSeg; save(); renderLibrary(); }; });
  root.querySelectorAll('[data-lib-browse]').forEach(function (b) { b.onclick = function () { switchTab('discover'); }; });
  var ls = root.querySelector('#lib-search');
  if (ls) ls.addEventListener('input', function () {
    libQuery = ls.value;
    clearTimeout(ls._t);
    ls._t = setTimeout(function () {
      var pos = ls.selectionStart;
      renderLibrary();
      var ni = $('#lib-search');
      if (ni) { ni.focus(); try { ni.setSelectionRange(pos, pos); } catch (e) {} }
    }, 250);
  });
  root.querySelectorAll('[data-lib-remove]').forEach(function (b) {
    b.onclick = function (e) {
      e.stopPropagation();
      var parts = b.dataset.libRemove.split(':');
      var key = parts[0], id = parts.slice(1).join(':');
      var gone = listRemove(key, id);
      toast('Removed from list', 'Undo', function () { if (gone) listAdd(key, gone); renderLibrary(); });
      renderLibrary(); refreshBadges();
    };
  });
  root.querySelectorAll('[data-hist-remove]').forEach(function (b) {
    b.onclick = function (e) {
      e.stopPropagation();
      var hist = (state.history || []).slice().sort(function (a, c) { return c.ts - a.ts; });
      var rec = hist[Number(b.dataset.histRemove)];
      if (!rec) return;
      state.history = state.history.filter(function (h) { return !(String(h.item.id) === String(rec.item.id) && h.ep === rec.ep); });
      save(); toast('Removed from history', 'Undo', function () { state.history.unshift(rec); if (window.dedupeProgress) window.dedupeProgress(); save(); renderLibrary(); });
      renderLibrary();
    };
  });
  root.querySelectorAll('[data-file-play]').forEach(function (b) {
    b.onclick = function () {
      var items = (LIBFILES && LIBFILES.items) || [];
      var f = items[Number(b.dataset.filePlay)];
      if (f && window.playLocalFile) window.playLocalFile(f, items, Number(b.dataset.filePlay));
    };
  });
}
function fmtSize(bytes) {
  var mb = (bytes || 0) / 1048576;
  if (mb >= 1024) return (mb / 1024).toFixed(2) + ' GB';
  return Math.round(mb) + ' MB';
}
function filesHtml() {
  if (!LIBFILES) return '<div class="empty-state"><div class="es-icon">' + ICO.download + '</div><b>Loading files…</b></div>';
  if (LIBFILES.error) return '<div class="empty-state"><div class="es-icon">' + ICO.download + '</div><b>Couldn’t load files</b><p>The engine library couldn’t be reached.</p></div>';
  var items = LIBFILES.items || [];
  if (!items.length) return '<div class="empty-state"><div class="es-icon">' + ICO.download + '</div><b>No local media files</b><p>Episodes you download will appear here for offline watching.</p></div>';
  return '<div style="padding:6px var(--pad) 0"><div class="group-list">' + items.map(function (f, i) {
    return '<div class="group-row"><span class="list-txt"><b>' + esc(f.title || f.name || 'File') + '</b><small>' + esc(f.name || '') + ' · ' + fmtSize(f.size) + (f.subtitle ? ' · subtitles' : '') + '</small></span>' +
      '<span class="list-actions"><button type="button" class="mini-btn" data-file-play="' + i + '" aria-label="Play">' + ICO.play + '</button></span></div>';
  }).join('') + '</div></div>';
}
function loadLibFiles() {
  if (LIBFILES || libFilesLoading) return;
  libFilesLoading = true;
  backendApi('/api/library').then(function (d) {
    LIBFILES = d || { items: [], root: '' };
    libFilesLoading = false;
    if (curTab === 'library' && (S.libSeg || 'lists') === 'files') renderLibrary();
    if (curTab === 'downloads') renderDownloads();
  }).catch(function () {
    LIBFILES = { items: [], root: '', error: true };
    libFilesLoading = false;
    if (curTab === 'library' && (S.libSeg || 'lists') === 'files') renderLibrary();
    if (curTab === 'downloads') renderDownloads();
  });
}

/* ---------- DOWNLOADS ---------- */
function renderDownloads() {
  var root = $('#view-downloads');
  if (!root) return;
  if (UIV === 'aniyomi') {
    if (window.__anDlFlag) { window.__anDlFlag = false; }
    else return renderAnUpdates(root);
  }
  var jobs = (state.downloadJobs || []).slice();
  var active = jobs.filter(function (d) { return d.status === 'downloading'; });
  var failed = jobs.filter(function (d) { return d.status === 'failed'; });
  var html = '<div class="nz-head"><h1 class="nz-serif">Downloads</h1><p>Saved on this device — watch offline, no connection needed</p></div>';
  if (active.length) {
    html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Downloading</h2></div><div class="list-rows">' +
      active.map(function (d) { return dlJobCard(d); }).join('') + '</div></div>';
  }
  if (failed.length) {
    html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Needs attention</h2><button type="button" id="dl-clear-failed">Clear</button></div><div class="list-rows">' +
      failed.map(function (d) { return dlJobCard(d); }).join('') + '</div></div>';
  }
  if (!active.length && !failed.length) {
    html += '<div class="empty-state"><div class="es-icon">' + ICO.download + '</div><b>Nothing downloading</b><p>Tap Save on any episode to watch it offline here.</p></div>';
  }
  html += '<div class="nz-section"><div class="nz-sec-head"><h2 class="nz-serif">Downloaded</h2></div><div class="list-rows" id="dl-files">' + filesHtml() + '</div></div>';
  root.innerHTML = html;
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
  root.querySelectorAll('[data-file-play]').forEach(function (b) {
    b.onclick = function () {
      var items = (LIBFILES && LIBFILES.items) || [];
      var f = items[Number(b.dataset.filePlay)];
      if (f && window.playLocalFile) window.playLocalFile(f, items, Number(b.dataset.filePlay));
    };
  });
  loadLibFiles();
}
function dlJobCard(d) {
  var it = reg(d.item);
  var failed = d.status === 'failed';
  var statusTxt = failed
    ? ('Failed' + (d.note ? ' — ' + d.note : ''))
    : (d.progress ? 'Downloading · ' + d.progress + '%' : 'Downloading…');
  return '<div class="group-row"><img class="list-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' +
    '<span class="list-txt"><b>' + esc(it.title) + ' — E' + d.ep + '</b><small>' + esc(statusTxt) + '</small>' +
    (!failed ? '<span class="progress-line"><i style="width:' + (d.progress || 0) + '%"></i></span>' : '') + '</span>' +
    '<span class="list-actions">' +
    (failed
      ? '<button type="button" class="mini-btn" data-dl-retry="' + d.id + '" aria-label="Retry">' + ICO.play + '</button><button type="button" class="mini-btn danger" data-dl-dismiss="' + d.id + '" aria-label="Dismiss">' + ICO.x + '</button>'
      : '<button type="button" class="mini-btn danger" data-dl-cancel="' + d.id + '" aria-label="Cancel download">' + ICO.x + '</button>') +
    '</span></div>';
}

/* ---------- SETTINGS ---------- */
var setPage = null, setPageRendered = null;
function setRowIcon(icon) {
  return '<span class="sr-icon">' + icon + '</span>';
}
function setValueRow(act, icon, title, sub, val) {
  return '<button type="button" class="set-row ripple" data-set="' + act + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
    (val ? '<span class="set-val">' + esc(val) + '</span>' : '') + '<span class="sheet-check" style="opacity:.5">›</span></button>';
}
function setToggleRow(key, icon, title, sub) {
  return '<button type="button" class="set-row ripple" data-pref="' + key + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
    '<span class="switch' + (S[key] ? ' on' : '') + '"><i></i></span></button>';
}
function setCatRow(page, icon, title, sub) {
  return '<button type="button" class="set-row ripple set-cat-row" data-setpage="' + page + '">' + setRowIcon(icon) +
    '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
    '<span class="sheet-check" style="opacity:.5">›</span></button>';
}
function themeLabel() {
  var th = (window.THEMES || []).find(function (t) { return t.key === S.theme; });
  return th ? th.label : (S.theme || 'Graphite');
}
function radiusLabel() {
  return { sharp: 'Sharp', soft: 'Soft', pill: 'Pill' }[S.radius || 'soft'] || 'Soft';
}
function pinnedLabel() {
  return S.pinnedSite ? window.siteCodename(S.pinnedSite) : 'Auto (fastest reliable)';
}
function renderSettings() {
  var root = $('#view-settings');
  if (!root) return;
  var html = '';
  if (!setPage) {
    html += '<div class="nz-head"><h1 class="nz-serif">Settings</h1><p>Make netszsu yours</p></div>';
    html += '<div class="set-group" style="margin-top:6px"><div class="set-card">' +
      '<button type="button" class="set-row ripple" id="set-profile-row" style="padding:16px">' + setRowIcon('<span class="avatar" id="set-avatar" style="width:38px;height:38px">' + esc(((S.profile.name || 'G')[0] || 'G').toUpperCase()) + '</span>') +
      '<span class="sr-txt"><b id="set-profile-name">' + esc(S.profile.name || 'Guest') + '</b><small>' + esc(profileModeLabel(S.profile.name)) + ' profile · tap to switch</small></span>' +
      '<span class="sheet-check" style="opacity:.5">›</span></button>' +
      '</div></div>';
    html += '<div class="set-group"><div class="set-card">' +
      setCatRow('appearance', ICO.star, 'Appearance', 'Theme, density and motion') +
      setCatRow('playback', ICO.play, 'Playback', 'Quality, speed and auto-play') +
      setCatRow('subtitles', ICO.list, 'Subtitles', 'Size, background and colour') +
      setCatRow('catalog', ICO.compass, 'Catalog & sites', 'Content mode and stream servers') +
      setCatRow('data', ICO.download, 'Data & storage', 'Backups, imports and resets') +
      setCatRow('about', ICO.eye, 'About', 'Version, licences and shortcuts') +
      '</div></div>';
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
      setToggleRow('miniPlayer', ICO.play, 'Mini player', 'Keep a small player when you navigate away') +
      setToggleRow('dataSaver', ICO.download, 'Data saver', 'Prefer lower-quality streams on mobile data') +
      '</div></div>';
  }
  if (page === 'subtitles') {
    var sizeOpts = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];
    var bgOpts = [['solid', 'Solid'], ['trans', 'Translucent'], ['none', 'None']];
    var colOpts = [['#ffffff', 'White'], ['#ffe45e', 'Yellow'], ['#7de8ff', 'Cyan']];
    return '<div class="set-group" style="margin-top:10px"><div class="set-card" style="padding:15px 16px">' +
      '<div class="sub-preview"><span class="spk">PREVIEW</span><div class="sub-line sz-' + S.subSize[0] + ' bg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid') + '" id="set-sub-line" style="color:' + esc(S.subColor) + '">Subtitle text looks like this</div></div>' +
      '<div class="set-row" style="cursor:default"><span class="sr-txt"><b>Text size</b></span><span class="segmented" style="flex:none">' +
      sizeOpts.map(function (o) { return '<button type="button" data-subsize="' + o[0] + '" class="' + (S.subSize === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</span></div>' +
      '<div class="set-row" style="cursor:default;border-top:1px solid var(--line)"><span class="sr-txt"><b>Background</b></span><span class="segmented" style="flex:none">' +
      bgOpts.map(function (o) { return '<button type="button" data-subbg="' + o[0] + '" class="' + (S.subBg === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</span></div>' +
      '<div class="set-row" style="cursor:default;border-top:1px solid var(--line)"><span class="sr-txt"><b>Text colour</b></span><span style="display:flex;gap:8px">' +
      colOpts.map(function (o) { return '<button type="button" class="swatch ripple' + (S.subColor === o[0] ? ' on' : '') + '" data-subcolor="' + o[0] + '" aria-label="' + o[1] + ' text" style="width:32px;height:32px;padding:2px"><i style="background:' + o[0] + '"></i></button>'; }).join('') + '</span></div>' +
      '</div></div>';
  }
  if (page === 'catalog') {
    return '<div class="set-group" style="margin-top:10px"><div class="set-card" style="padding:15px 16px 5px">' +
      setValueRow('contentMode', ICO.compass, 'Content mode', 'Anime catalog, live-action catalog, or both', { anime: 'Anime', live: 'Live-action', everything: 'Everything' }[S.contentMode || 'anime'] || 'Anime') +
      '<div class="sheet-sec" style="margin:16px 0 4px;padding:0">Stream servers</div>' +
      '<p id="set-sites-note" style="color:var(--muted);font-size:12.5px;margin:0 2px 6px">Loading servers…</p>' +
      '<div id="set-sites-list"></div>' +
      '<div style="display:flex;gap:9px;margin:10px 0 14px"><button type="button" class="btn-ghost ripple" id="set-import-sites" style="flex:1">Import sites…</button><button type="button" class="btn-primary ripple" id="set-sites-refresh" style="flex:1">Reload list</button></div>' +
      '</div></div>';
  }
  if (page === 'data') {
    return '<div class="set-group" style="margin-top:10px"><div class="set-card" style="padding:15px 16px 5px">' +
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
  return '<div class="set-group" style="margin-top:10px"><div class="set-card">' +
    '<div class="set-row" style="cursor:default">' + setRowIcon(ICO.play) + '<span class="sr-txt"><b>netszsu</b><small>App version 7.0.0 · UI build 3.0 (preview)</small></span></div>' +
    '<div class="set-row" style="cursor:default;border-top:1px solid var(--line)">' + setRowIcon(ICO.eye) + '<span class="sr-txt"><b>Engine</b><small id="set-engine-val">' + (ENG.ok ? 'Connected · ' + ENG.ms + ' ms' : 'Checking…') + '</small></span></div>' +
    setValueRow('checkupdate', ICO.check, 'Check for updates', '', '') +
    setValueRow('shortcuts', ICO.list, 'Keyboard shortcuts', '', '') +
    setValueRow('v2ui', ICO.play, 'Open UI v2', 'The current main interface, in a new tab', '') +
    setValueRow('classic', ICO.play, 'Open the classic UI', 'The previous web interface, in a new tab', '') +
    setValueRow('licences', ICO.bookmark, 'Open-source licences', '', '') +
    '</div></div>';
}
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
      var on = (S.theme || 'graphite') === th.key;
      return '<button type="button" class="sheet-row ripple" data-theme-pick="' + th.key + '">' +
        '<span class="theme-dots">' + th.sw.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join('') + '</span>' +
        '<span class="sr-txt"><b>' + esc(th.label) + '</b><small>' + esc(th.sub) + '</small></span>' +
        (on ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join('') + '</div><p style="color:var(--muted);font-size:12.5px;line-height:1.55;margin:12px 4px 0">Picking a theme also applies its suggested accent colour.</p>');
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
  if (act === 'density') {
    var dv = await pick('Interface density', [
      { label: 'Comfortable', sub: 'Roomier spacing', value: 'cozy', checked: S.density !== 'compact' },
      { label: 'Compact', sub: 'Denser lists and grids', value: 'compact', checked: S.density === 'compact' }
    ]);
    if (dv != null) { S.density = dv; save(); applyPrefs(); renderSettings(); }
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
  if (act === 'quality') {
    var qv2 = await pick('Default quality', [['auto', 'Auto — best available'], ['1080', '1080p Full HD'], ['720', '720p HD'], ['480', '480p'], ['360', '360p — data saver']].map(function (o) { return { label: o[1], value: o[0], checked: S.quality === o[0] }; }));
    if (qv2 != null) { S.quality = qv2; save(); renderSettings(); toast('Default quality set'); }
    return;
  }
  if (act === 'subLang') {
    var sv2 = await pick('Default subtitles', [['any', 'Any — track default'], ['en', 'English'], ['ja', 'Japanese'], ['es', 'Spanish'], ['off', 'Off']].map(function (o) { return { label: o[1], value: o[0], checked: S.subLang === o[0] }; }));
    if (sv2 != null) { S.subLang = sv2; save(); renderSettings(); }
    return;
  }
  if (act === 'audio') {
    var av2 = await pick('Default audio', [
      { label: 'Sub', sub: 'Original audio with subtitles', value: 'sub', checked: S.audio !== 'dub' },
      { label: 'Dub', sub: 'English dubbed audio when offered', value: 'dub', checked: S.audio === 'dub' }
    ]);
    if (av2 != null) { S.audio = av2; save(); renderSettings(); }
    return;
  }
  if (act === 'speed') {
    var sp2 = await pick('Default speed', [0.5, 0.75, 1, 1.25, 1.5, 2].map(function (n) { return { label: n + '×', value: n, checked: Math.abs((S.defaultSpeed || 1) - n) < 0.01 }; }));
    if (sp2 != null) { S.defaultSpeed = sp2; save(); renderSettings(); }
    return;
  }
  if (act === 'countdown') {
    var cv2 = await pick('Auto-play countdown', [4, 8, 15, 30].map(function (n) { return { label: n + ' seconds', value: n, checked: S.autoplayCountdown === n }; }));
    if (cv2 != null) { S.autoplayCountdown = cv2; save(); renderSettings(); }
    return;
  }
  if (act === 'pinned') {
    var mode2 = S.contentMode === 'live' ? 'live' : 'anime';
    var sd = await backendApi('/api/sites?mode=' + mode2).catch(function () { return { sites: [] }; });
    var sites2 = sd.sites || [];
    if (!sites2.length) { toast('No sites loaded yet — open Catalog & sites first'); return; }
    var opts2 = [{ label: 'Auto', sub: 'Fastest reliable server first', value: '', checked: !S.pinnedSite }].concat(sites2.map(function (s) {
      return { label: window.siteCodename(s.url), sub: 'Stream server', value: s.url, checked: S.pinnedSite === s.url };
    }));
    var pv = await pick('Stream server', opts2);
    if (pv != null) { S.pinnedSite = pv; save(); renderSettings(); toast(pv ? 'Preferred server set' : 'Back to Auto server'); }
    return;
  }
  if (act === 'anilist-import') { importAniListUser(); return; }
  if (act === 'mal-import') { importMALUser(); return; }
  if (act === 'aniyomi-export') { exportAniyomi(); return; }
  if (act === 'aniyomi-import') { importAniyomiFile(); return; }
  if (act === 'clearcache') {
    try { Object.keys(localStorage).filter(function (k) { return k.indexOf('netszsu-cache') === 0; }).forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    toast('Cache cleared'); renderSettings();
    return;
  }
  if (act === 'export') {
    if (window.saveTextDownload && window.saveTextDownload('netszsu-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(state, null, 2))) return;
    var blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    var a2 = document.createElement('a');
    a2.href = URL.createObjectURL(blob);
    a2.download = 'netszsu-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a2); a2.click(); a2.remove();
    setTimeout(function () { URL.revokeObjectURL(a2.href); }, 2000);
    toast('Backup downloaded');
    return;
  }
  if (act === 'import') {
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
          if (window.dedupeProgress) window.dedupeProgress();
          save(); applyPrefs(); renderSettings(); renderLibrary(); renderDownloads(); renderHome();
          toast('Backup imported');
        } catch (e) { toast('That file isn’t a netszsu backup'); }
      });
    };
    fi.click();
    return;
  }
  if (act === 'checkupdate') {
    toast('Checking for updates…');
    var r = await enginePing();
    updateConnPill(r);
    setTimeout(function () { toast(r.ok ? 'You’re up to date (UI build 3.0)' : 'Can’t reach the engine right now'); }, 500);
    return;
  }
  if (act === 'shortcuts') {
    openSheet('Keyboard shortcuts', '<table class="kbd-table">' +
      rowK('1 – 5', 'Switch tabs') + rowK('/', 'Search') + rowK('Esc', 'Close sheets and menus') +
      rowK('Space / K', 'Play or pause (player)') + rowK('J / L', 'Back / forward 10s (player)') +
      rowK('← →', 'Seek 5s (player)') + rowK('↑ ↓', 'Volume (player)') + rowK('M', 'Mute (player)') +
      rowK('F', 'Fullscreen (player)') + rowK('S', 'Skip intro / outro segment') + rowK('[ ]', 'Playback speed (player)') +
      '</table><p style="color:var(--muted);font-size:13px;line-height:1.65;margin:12px 4px 0">Shortcuts work with a keyboard attached. On touch screens, use the on-screen controls.</p>');
    return;
  }
  if (act === 'v2ui') { window.open('/', '_blank'); return; }
  if (act === 'classic') { window.open('/netsu', '_blank'); return; }
  if (act === 'licences') {
    openSheet('Open-source licences', '<p style="color:var(--muted);font-size:13.5px;line-height:1.65">Built with hls.js (Apache-2.0, bundled locally — no CDN). Catalog data and artwork come from AniList. Video playback uses the browser’s own media engine.</p>' +
      '<p style="color:var(--muted);font-size:13.5px;line-height:1.65">Streams come from your configured servers.</p>');
    return;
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
      var pct = tot ? Math.round((st.ok || 0) / tot * 100) : 0;
      var disabled = (S.disabledSites || []).indexOf(site.url) >= 0;
      return '<button type="button" class="set-row ripple" data-sitetoggle="' + esc(site.url) + '">' +
        '<span class="sr-txt"><b>' + esc(window.siteCodename(site.url)) + '</b><small>' + (tot ? '✓ ' + (st.ok || 0) + ' · ✗ ' + (st.fail || 0) : 'not tried yet') + (tot ? ' · ' + pct + '% working' : '') + '</small>' +
        (tot ? '<span class="reliability"><i style="width:' + pct + '%;background:' + (pct >= 60 ? 'var(--ok)' : pct >= 30 ? '#a98a5f' : 'var(--danger)') + '"></i></span>' : '') +
        '</span><span class="switch' + (disabled ? '' : ' on') + '"><i></i></span></button>';
    }).join('');
    list.querySelectorAll('[data-sitetoggle]').forEach(function (b) {
      b.onclick = function () {
        var u = b.dataset.sitetoggle;
        S.disabledSites = S.disabledSites || [];
        var i = S.disabledSites.indexOf(u);
        if (i >= 0) { S.disabledSites.splice(i, 1); toast(window.siteCodename(u) + ' enabled'); }
        else { S.disabledSites.push(u); toast(window.siteCodename(u) + ' disabled'); }
        save();
        loadSitesIntoSettings(root);
      };
    });
  });
}
function openImportSitesSheet() {
  var body = openSheet('Import stream sites',
    '<p style="color:var(--muted);font-size:13px;margin:0 6px 10px;line-height:1.5">Paste a sites-file URL (JSON with a sites array) or a single site URL. Imported sites follow your current content mode (' + esc(S.contentMode || 'anime') + ').</p>' +
    '<div class="search-field" style="margin:0 6px 12px">' + ICO.search + '<input id="imp-url" type="url" placeholder="https://example.com/sites.json" autocomplete="off"></div>' +
    '<div style="display:flex;gap:9px;margin:0 6px"><button type="button" class="btn-primary ripple" id="imp-go" style="flex:1">Import</button></div>');
  async function doImport(single) {
    var url = (body.querySelector('#imp-url').value || '').trim();
    if (!url) { toast('Paste a URL first'); return; }
    var mode = S.contentMode === 'live' ? 'live' : 'anime';
    var payload = single ? { url: url, mode: mode } : { url: url, mode: mode };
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
}

/* ---------- item actions (long-press) ---------- */
var suppressClickUntil = 0;
function openItemActions(id) {
  var it = findItem(id); if (!it) return;
  it = reg(it);
  var fav = inList('favourites', it.id);
  var nextEp = nextUnwatched(it);
  function row(act, icon, title, sub) {
    return '<button type="button" class="sheet-row ripple" data-ia="' + act + '">' + '<span class="sr-icon">' + icon + '</span><span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span></button>';
  }
  var body = openSheet(it.title,
    '<div style="display:flex;gap:13px;align-items:center;padding:4px 6px 12px"><img src="' + esc(it.cover) + '" alt="" style="width:52px;height:70px;border-radius:10px;object-fit:cover">' +
    '<div style="min-width:0"><b style="font-size:15px;display:block;line-height:1.35">' + esc(it.title) + '</b>' +
    '<small style="color:var(--muted);font-size:12px">' + [it.year, it.format, it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + '</small></div></div>' +
    row('ia-play', ICO.play, 'Play episode ' + nextEp, it.episodes === 1 ? 'Play the movie' : 'Resume from where you left off') +
    row('ia-details', ICO.search, 'Open details', 'Episodes, cast and your lists') +
    row('ia-list', fav ? ICO.check : ICO.plus, fav ? 'Remove from My List' : 'Add to My List', '') +
    row('ia-download', ICO.download, 'Download episode ' + nextEp, 'Save for offline watching') +
    row('ia-share', ICO.share, 'Share', 'Copy the title link'));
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
    };
  });
}
window.openItemActions = openItemActions;

/* ---------- notifications ---------- */
function openNotifsSheet() {
  var items = state.notifs || [];
  var html = items.length ? items.map(function (n) {
    return '<button type="button" class="sheet-row ripple" data-notif="' + n.id + '"><span class="sr-txt"><b>' + esc(n.title) + '</b><small>' + esc(n.body) + ' · ' + fmtClock(n.ts) + '</small></span></button>';
  }).join('') : '<div class="empty-state"><div class="es-icon">' + ICO.bell + '</div><b>All caught up</b><p>Notifications about downloads and new episodes will appear here.</p></div>';
  var body = openSheet('Notifications', html);
  state.notifs = (state.notifs || []).map(function (n) { n.read = true; return n; });
  save();
  refreshBadges();
  body.querySelectorAll('[data-notif]').forEach(function (b) {
    b.onclick = function () {
      var n = (state.notifs || []).find(function (x) { return x.id === b.dataset.notif; });
      closeSheet();
      if (n && n.item) setTimeout(function () { openDetail(n.item.id); }, 180);
    };
  });
}

/* ---------- engine connection ---------- */
function updateConnPill(r) {
  ENG.ok = r.ok; ENG.ms = r.ms; if (r.stats) ENG.stats = r.stats;
  var dot = $('#conn-pill .conn-dot'), txt = $('#conn-text');
  if (dot) dot.className = 'conn-dot ' + (r.ok ? 'ok' : 'bad');
  if (txt) txt.textContent = r.ok ? 'Engine connected · ' + r.ms + ' ms' : 'Engine offline';
  var ev = $('#set-engine-val');
  if (ev) ev.textContent = r.ok ? 'Connected · ' + r.ms + ' ms' : 'Offline — streams unavailable';
}

/* ---------- INIT ---------- */
function initApp() {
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
  ['favourites', 'watching', 'plan', 'completed', 'dropped'].forEach(function (k) { (state.lists[k] || []).forEach(reg); });
  (state.lists.custom || []).forEach(function (c) { (c.items || []).forEach(reg); });
  (state.continue || []).forEach(function (c) { reg(c.item); });
  (state.history || []).forEach(function (h) { reg(h.item); });
  (state.downloads || []).forEach(function (d) { reg(d.item); });
  (state.notifs || []).forEach(function (n) { if (n.item) reg(n.item); });
  if (!S.profiles || !S.profiles.length) S.profiles = [(S.profile && S.profile.name) || 'Anime'];
  state.watchedEps = state.watchedEps || {};
  state.detailTab = state.detailTab || {};
  state.ui = state.ui || {};
  buildNav();
  applyPrefs();
  renderPicker();
  populatePickerBg();
  switchTab('home', { force: true });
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
  if (tsh) tsh.onclick = function () { openSearchOverlay(); };
  var rndBtn = $('#btn-tb-random');
  if (rndBtn) rndBtn.onclick = function () {
    var pool = [].concat(CAT.trending, CAT.popular, CAT.top, CAT.movies).filter(Boolean);
    if (!pool.length) { toast('Catalog still loading — try again in a moment'); return; }
    var pickIt = reg(pool[Math.floor(Math.random() * pool.length)]);
    openDetail(pickIt.id);
  };
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = /INPUT|TEXTAREA|SELECT/.test(tag);
    if (window.playerIsOpen && playerIsOpen()) return;
    if (e.key === 'Escape') {
      if (document.getElementById('nz-search-overlay')) { closeSearchOverlay(); return; }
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
    populatePickerBg();
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initApp);
else initApp();

/* ---------- global delegation (open / play / addlist / long-press) ---------- */
document.addEventListener('pointerdown', function (e) {
  var t = e.target.closest && e.target.closest('[data-long]');
  if (!t) return;
  var id = t.dataset.long, sx = e.clientX, sy = e.clientY;
  var timer = setTimeout(function () {
    vibrate(18);
    if (window.openItemActions) openItemActions(id);
    suppressClickUntil = Date.now() + 450;
  }, 480);
  function cancel() { clearTimeout(timer); cleanup(); }
  function move(ev) { if (Math.abs(ev.clientX - sx) > 12 || Math.abs(ev.clientY - sy) > 12) cancel(); }
  function cleanup() {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', cancel);
    document.removeEventListener('pointercancel', cancel);
  }
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', cancel);
  document.addEventListener('pointercancel', cancel);
});
document.addEventListener('contextmenu', function (e) {
  var t = e.target.closest && e.target.closest('[data-long]');
  if (!t) return;
  e.preventDefault();
  if (window.openItemActions) openItemActions(t.dataset.long);
});
document.addEventListener('click', function (e) {
  if (Date.now() < suppressClickUntil) return;
  var play = e.target.closest && e.target.closest('[data-play]');
  if (play) {
    e.stopPropagation();
    var it = findItem(play.dataset.play);
    if (it) playItem(it, Number(play.dataset.ep || 1), play.dataset.audio || null);
    return;
  }
  var add = e.target.closest && e.target.closest('[data-addlist]');
  if (add) {
    e.stopPropagation();
    var it2 = findItem(add.dataset.addlist);
    if (!it2) return;
    if (inList('favourites', it2.id)) {
      var gone = listRemove('favourites', it2.id);
      toast('Removed from My List', 'Undo', function () { if (gone) { listAdd('favourites', gone); refreshAfterListChange(it2.id); } });
    } else {
      listAdd('favourites', it2);
      toast('Added to My List');
      vibrate(10);
    }
    refreshAfterListChange(it2.id);
    return;
  }
  var open = e.target.closest && e.target.closest('[data-open]');
  if (open) { openDetail(open.dataset.open); return; }
});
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

