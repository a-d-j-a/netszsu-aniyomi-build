/* netszsu app v2 — app shell, home, discover/search. (Views 2 in views2.js, player in player.js) */
'use strict';
var REG = {};
function reg(it) {
  if (!it || !it.id) return it;
  var s = snap(it);
  s.score = s.score == null ? null : Number(s.score);
  s.year = s.year ? Number(s.year) : null;
  REG[String(s.id)] = Object.assign(REG[String(s.id)] || {}, s);
  return REG[String(s.id)];
}
function findItem(id) {
  id = String(id);
  if (REG[id]) return REG[id];
  var pools = [CAT.trending, CAT.popular, CAT.top, CAT.movies, CAT.upcoming, CAT.airing];
  for (var i = 0; i < pools.length; i++) {
    var hit = (pools[i] || []).find(function (x) { return String(x.id) === id; });
    if (hit) return reg(hit);
  }
  var all = [].concat(listItems('favourites'), listItems('watching'), listItems('plan'), listItems('completed'), listItems('dropped'), state.continue.map(function (c) { return c.item; }), state.history.map(function (h) { return h.item; }));
  var hit2 = all.find(function (x) { return x && String(x.id) === id; });
  return hit2 ? reg(hit2) : null;
}
window.reg = reg; window.findItem = findItem;

var CAT = { trending: [], popular: [], top: [], movies: [], upcoming: [], airing: [] };
var catLoaded = false, catError = '';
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
var POOL = [];
function buildPool() {
  var seen = {}, out = [];
  [CAT.popular, CAT.trending, CAT.top, CAT.movies].forEach(function (arr) {
    (arr || []).forEach(function (it) { if (it && !seen[it.id]) { seen[it.id] = 1; out.push(it); } });
  });
  POOL = out;
}

/* ---------- icons ---------- */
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
window.ICO = ICO; window.ico = ico; window.icoFill = icoFill;

/* ---------- navigation shell ---------- */
var TABS = [
  { key: 'home', label: 'Home', icon: ICO.home },
  { key: 'discover', label: 'Discover', icon: ICO.compass },
  { key: 'library', label: 'My List', icon: ICO.list },
  { key: 'downloads', label: 'Downloads', icon: ICO.download },
  { key: 'settings', label: 'Settings', icon: ICO.sliders }
];
var curTab = 'home';
function tabBadgeHtml(key) {
  if (key === 'downloads') {
    var n = dlActiveCount();
    return n ? '<span class="tab-badge">' + n + '</span>' : '';
  }
  return '';
}
function buildNav() {
  var tb = $('#tabbar'), rail = $('#rail-items');
  tb.innerHTML = TABS.map(function (t) {
    return '<button type="button" class="tab-btn ripple" data-tab="' + t.key + '"><span class="tab-icon">' + t.icon + tabBadgeHtml(t.key) + '</span><span>' + t.label + '</span></button>';
  }).join('');
  rail.innerHTML = TABS.map(function (t) {
    return '<button type="button" class="rail-item ripple" data-tab="' + t.key + '">' + t.icon + '<span>' + t.label + '</span>' + tabBadgeHtml(t.key) + '</button>';
  }).join('');
  var schBtn = document.createElement('button');
  schBtn.type = 'button';
  schBtn.className = 'rail-item ripple';
  schBtn.innerHTML = ICO.clock + '<span>Schedule</span>';
  schBtn.onclick = function () { openSchedule(); };
  rail.appendChild(schBtn);
  tb.querySelectorAll('[data-tab]').forEach(function (b) { b.onclick = function () { switchTab(b.dataset.tab); }; });
  rail.querySelectorAll('[data-tab]').forEach(function (b) { b.onclick = function () { switchTab(b.dataset.tab); }; });
}
function refreshBadges() {
  $$('[data-tab]').forEach(function (b) {
    var key = b.dataset.tab;
    b.querySelectorAll('.tab-badge').forEach(function (x) { x.remove(); });
    if (key === 'downloads') {
      var n = dlActiveCount();
      if (n) {
        var host = b.querySelector('.tab-icon') || b;
        var s = document.createElement('span');
        s.className = 'tab-badge'; s.textContent = n;
        host.appendChild(s);
      }
    }
  });
  var unread = (state.notifs || []).filter(function (n) { return !n.read; }).length;
  var dot = $('#bell-dot');
  if (dot) dot.hidden = !unread;
}
window.refreshBadges = refreshBadges;

function switchTab(key, opts) {
  opts = opts || {};
  if (curTab === key && !opts.force) {
    var v = $('#view-' + key);
    if (v && v.scrollTop > 300) v.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  curTab = key;
  vibrate(6);
  $$('[data-tab]').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === key); });
  $$('.view').forEach(function (v) {
    var on = v.dataset.view === key;
    v.hidden = !on;
    if (on) {
      v.classList.remove('enter');
      void v.offsetWidth;
      v.classList.add('enter');
      var saved = key === 'home' ? (state.ui && state.ui.homeScroll) : 0;
      if (saved) v.scrollTop = saved;
    }
  });
  if (key === 'home') renderHome();
  if (key === 'discover') { renderDiscover(); if (opts.focusSearch) setTimeout(function () { var i = $('#disc-search'); if (i) i.focus(); }, 80); }
  if (key === 'library') renderLibrary();
  if (key === 'downloads') renderDownloads();
  if (key === 'settings') renderSettings();
  closeDetail(true);
}
window.switchTab = switchTab;
window.currentTab = function () { return curTab; };

/* ---------- shared card builders ---------- */
function scoreBadge(it) {
  return it.score ? '<span class="pc-score">' + ICO.star.replace('width="18" height="18"', 'width="11" height="11"') + ' ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '';
}
function posterCard(it, cls) {
  it = reg(it);
  var imgCls = it.cover ? 'pc-img' : 'pc-img noimg';
  var imgAttrs = it.cover ? '' : ' data-letter="' + esc((it.title[0] || '?').toUpperCase()) + '"';
  return '<button type="button" class="poster-card ripple ' + (cls || '') + '" data-open="' + it.id + '" data-long="' + it.id + '">' +
    '<span class="' + imgCls + '"' + imgAttrs + '>' + (it.cover ? '<img loading="lazy" src="' + esc(it.cover) + '" alt="">' : '') + scoreBadge(it) + '</span>' +
    '<span class="pc-title">' + esc(it.title) + '</span>' +
    '<span class="pc-meta">' + [it.year, it.format, it.episodes ? (it.episodes + ' ep') : ''].filter(Boolean).join(' · ') + '</span></button>';
}
function wideProgress(it, ep, pos, dur) {
  var pct = dur ? Math.min(100, Math.round(pos / dur * 100)) : 0;
  return '<span class="pc-progress"><i style="width:' + pct + '%"></i></span>';
}
function skeletonCards(n) {
  var out = '';
  for (var i = 0; i < (n || 6); i++) out += '<div><div class="skeleton" style="aspect-ratio:2/3"></div><div class="skeleton" style="height:12px;margin-top:9px;width:80%"></div></div>';
  return out;
}
window.posterCard = posterCard;

/* long-press -> item action sheet (registered in views2.js) */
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
var suppressClickUntil = 0;

/* global delegation for data-act buttons */
document.addEventListener('click', function (e) {
  if (Date.now() < suppressClickUntil) return;
  var open = e.target.closest && e.target.closest('[data-open]');
  if (open) { openDetail(open.dataset.open); return; }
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
});

/* ---------- HOME ---------- */
var heroTimer = null, heroIdx = 0;
function greetText() {
  var h = new Date().getHours();
  return h < 12 ? 'Good morning' : (h < 18 ? 'Good afternoon' : 'Good evening');
}
function renderHome() {
  var root = $('#view-home');
  if (!root) return;
  var cw = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
  var feat = (CAT.trending.length ? CAT.trending.slice(0, 5) : (CAT.popular || []).slice(0, 5));
  var html = '';
  html += '<div class="greet"><small>' + esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })) + '</small><h1>' + greetText() + '</h1></div>';
  /* featured carousel */
  if (feat.length) html += '<div class="hero" id="hero">' + feat.map(function (it, i) {
    it = reg(it);
    var inFav = inList('favourites', it.id);
    var noBanner = !it.banner;
    return '<div class="hero-slide' + (noBanner ? ' noBanner' : '') + (i === heroIdx % feat.length ? ' on' : '') + '" data-hero="' + it.id + '">' +
      '<img class="bg' + (noBanner ? ' blurBg' : '') + '" src="' + esc(it.banner || it.cover) + '" alt="" loading="' + (i === 0 ? 'eager' : 'lazy') + '" fetchpriority="' + (i === 0 ? 'high' : 'auto') + '">' +
      (noBanner && it.cover ? '<img class="hs-poster" src="' + esc(it.cover) + '" alt="" loading="eager">' : '') +

      '<div class="hs-grad"></div><div class="hs-perf"></div>' +
      '<div class="hs-body">' +
      '<div class="hs-badges"><span class="hs-badge accent">#1 Trending</span>' + (it.score ? '<span class="hs-badge">★ ' + (Number(it.score) >= 10 ? (Number(it.score) / 10).toFixed(1) : it.score) + '</span>' : '') + (it.format ? '<span class="hs-badge">' + esc(it.format) + '</span>' : '') + (it.year ? '<span class="hs-badge">' + esc(it.year) + '</span>' : '') + '</div>' +
      '<h2 class="hs-title">' + esc(it.title) + '</h2>' +
      '<p class="hs-desc">' + esc((it.description || '').replace(/<[^>]*>/g, '')) + '</p>' +
      '<div class="hs-actions">' +
      '<button type="button" class="hs-play ripple" data-play="' + it.id + '" data-ep="1">' + icoFill('<path d="M8 5v14l11-7z"/>', 19) + 'Play</button>' +
      '<button type="button" class="hs-icon ripple' + (inFav ? ' on' : '') + '" data-addlist="' + it.id + '" aria-label="My List">' + (inFav ? ICO.check : ICO.plus) + '</button>' +
      '<button type="button" class="hs-icon ripple" data-hero-info="' + it.id + '" aria-label="Details">' + ico('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>') + '</button>' +
      '</div></div></div>';
  }).join('') + '<div class="hero-dots" id="hero-dots">' + feat.map(function (_, i) { return '<button type="button" data-hero-dot="' + i + '" aria-label="Slide ' + (i + 1) + '"></button>'; }).join('') + '</div></div>';

  if (catError && !catLoaded) html = ''; /* replaced below */

  if (cw.length) {
    html += '<div class="section"><div class="section-head"><h2>Continue watching</h2><button type="button" id="cw-clear">Clear</button></div><div class="rail-row">' + cw.map(function (c, i) {
      var it = reg(c.item);
      var left = c.dur && c.pos ? Math.max(0, Math.round((c.dur - c.pos) / 60)) : null;
      return '<button type="button" class="poster-card wide-card ripple" data-play="' + it.id + '" data-ep="' + c.ep + '" data-long="' + it.id + '">' +
        '<span class="pc-img"><img loading="lazy" src="' + esc(it.banner || it.cover) + '" alt="">' +
        '<span class="cw-remove" data-cw-remove="' + i + '" role="button" aria-label="Remove">✕</span>' +
        wideProgress(it, c.ep, c.pos, c.dur) + '</span>' +
        '<span class="pc-title">' + esc(it.title) + '</span>' +
        '<span class="pc-meta">Episode ' + c.ep + (left != null ? ' · ' + left + 'm left' : '') + '</span></button>';
    }).join('') + '</div></div>';
  }

  if (!catLoaded || catError) {
    if (catError) {
      html += '<div class="empty-state"><div class="es-icon">' + ICO.eye + '</div><b>Couldn’t load the catalog</b><p>' + esc(catError) + ' Your lists, history and downloads are still here.</p><button type="button" class="btn-primary" id="home-retry">Try again</button></div>';
    } else {
      html += '<div class="section"><div class="section-head"><h2>Trending</h2></div><div class="grid-cards">' + skeletonCards(6) + '</div></div>';
    }
  } else {
    var top10 = CAT.trending.slice(0, 10);
    if (top10.length) {
      html += '<div class="section"><div class="section-head"><h2>Top 10 today</h2><button type="button" data-seeall="trending">See all</button></div><div class="rail-row">' +
        top10.map(function (it, i) {
          it = reg(it);
          return '<button type="button" class="top10-card ripple" data-open="' + it.id + '" data-long="' + it.id + '"><span class="top10-num">' + (i + 1) + '</span><span class="pc-img"><img loading="lazy" src="' + esc(it.cover) + '" alt="">' + scoreBadge(it) + '</span></button>';
        }).join('') + '</div></div>';
    }
    if (CAT.airing && CAT.airing.length && S.contentMode !== 'live') html += railSection('Airing schedule', CAT.airing, 'schedule', true);
    html += railSection('Trending now', CAT.trending, 'trending', true);
    html += genreTiles();
    html += railSection('Popular', CAT.popular, 'popular', true);
    html += railSection('Movies', CAT.movies, 'movies', true);
    html += railSection('Top rated', CAT.top, 'top', true);
    html += railSection('Coming soon', CAT.upcoming, 'upcoming', true);
  }
  root.innerHTML = html;
  bindHome(root);
  attachPTR(root);
}
function railSection(title, items, key, wide) {
  if (!items || !items.length) return '';
  return '<div class="section"><div class="section-head"><h2>' + esc(title) + '</h2><button type="button" data-seeall="' + key + '">See all</button></div><div class="rail-row">' +
    items.slice(0, 14).map(function (it) { return posterCard(it, 'rail-card'); }).join('') + '</div></div>';
}
function genreTiles() {
  var genres = ['Action', 'Romance', 'Fantasy', 'Comedy', 'Drama', 'Sci-Fi', 'Horror', 'Slice of Life', 'Mecha', 'Thriller'];
  function coverFor(g) {
    var pool = POOL.concat(CAT.trending, CAT.popular);
    for (var i = 0; i < pool.length; i++) if ((pool[i].genres || []).indexOf(g) >= 0 && pool[i].banner) return pool[i].banner;
    for (var j = 0; j < pool.length; j++) if ((pool[j].genres || []).indexOf(g) >= 0) return pool[j].cover;
    return '';
  }
  return '<div class="section"><div class="section-head"><h2>Browse genres</h2></div><div class="genre-row">' +
    genres.map(function (g) {
      var c = coverFor(g);
      return '<button type="button" class="genre-tile ripple" data-genre-open="' + esc(g) + '">' + (c ? '<img loading="lazy" src="' + esc(c) + '" alt="">' : '') + '<b>' + esc(g) + '</b></button>';
    }).join('') + '</div></div>';
}
function bindHome(root) {
  /* hero carousel */
  var hero = root.querySelector('#hero');
  var slides = hero ? hero.querySelectorAll('.hero-slide') : [];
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
  /* swipe hero */
  if (hero) {
    var sx = null;
    hero.addEventListener('pointerdown', function (e) { sx = e.clientX; });
    hero.addEventListener('pointerup', function (e) {
      if (sx == null) return;
      var dx = e.clientX - sx; sx = null;
      if (Math.abs(dx) > 46) setHero(heroIdx + (dx < 0 ? 1 : -1));
    });

  }
  root.querySelectorAll('[data-seeall]').forEach(function (b) {
    b.onclick = function () { if (b.dataset.seeall === 'schedule') openSchedule(); else discPresetFromHome(b.dataset.seeall); };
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
      var cw = (state.continue || []).slice().sort(function (a, b) { return b.ts - a.ts; });
      var rec = cw[idx];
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
  var scrollSaveT = null;
  root.onscroll = function () {
    state.ui = state.ui || {};
    state.ui.homeScroll = root.scrollTop;
    clearTimeout(scrollSaveT);
    scrollSaveT = setTimeout(save, 300);
  };
}

function discPresetFromHome(key) {
  discMode = 'browse'; discQ = ''; discGenre = 'All';
  discType = key === 'movies' ? 'MOVIE' : 'All';
  discSort = key === 'top' ? 'score' : 'popular';
  var inp = $('#tb-search-input'); if (inp) inp.value = '';
  switchTab('discover', { force: true });
}
window.renderHome = renderHome;

/* ---------- DISCOVER ---------- */
var discQ = '', discMode = 'browse', discType = 'All', discGenre = 'All', discSort = 'popular', discResults = [], discBuilt = false;
var DISC_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance', 'Sci-Fi', 'Horror', 'Mystery', 'Slice of Life', 'Mecha', 'Supernatural', 'Thriller', 'Sports', 'Music'];
var DISC_TYPES = ['All', 'TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL'];
function discPool() {
  if (discMode === 'search') return discResults;
  return POOL.length ? POOL : [].concat(CAT.trending, CAT.popular, CAT.top, CAT.movies);
}
function discFiltered() {
  var arr = discPool().slice();
  if (discType !== 'All') arr = arr.filter(function (it) { return String(it.format || '').toUpperCase() === discType; });
  if (discGenre !== 'All') arr = arr.filter(function (it) { return (it.genres || []).indexOf(discGenre) >= 0; });
  if (discSort === 'score') arr.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
  else if (discSort === 'year-desc') arr.sort(function (a, b) { return (b.year || 0) - (a.year || 0); });
  else if (discSort === 'year-asc') arr.sort(function (a, b) { return (a.year || 0) - (b.year || 0); });
  else if (discSort === 'az') arr.sort(function (a, b) { return a.title.localeCompare(b.title); });
  else arr.sort(function (a, b) { return (b.popularity || 0) - (a.popularity || 0); });
  return arr;
}
var SORT_LABELS = { popular: 'Most popular', score: 'Highest rated', 'year-desc': 'Newest first', 'year-asc': 'Oldest first', az: 'Title A–Z' };
var TYPE_LABELS = { All: 'All', TV: 'TV', MOVIE: 'Movie', OVA: 'OVA', ONA: 'ONA', SPECIAL: 'Special' };
function discActiveFilterCount() {
  var n = 0;
  if (discType !== 'All') n++;
  if (discGenre !== 'All') n++;
  return n;
}
function renderDiscover() {
  var root = $('#view-discover');
  if (!discBuilt) {
    root.innerHTML =
      '<div class="screen-head" style="padding-bottom:2px"><h1 class="screen-title">Discover</h1><div class="screen-sub">Browse the catalog</div></div>' +
      '<div class="disc-sticky">' +
      '<div class="search-field" style="margin-top:8px">' + ICO.search + '<input id="disc-search" type="search" placeholder="Search titles…" autocomplete="off" value="">' +
      '<button type="button" class="mini-icon-btn" id="disc-clear" hidden aria-label="Clear search" style="width:32px;height:32px;background:none;border:none">' + ICO.x + '</button>' +
      '<button type="button" class="mini-icon-btn" id="disc-voice" aria-label="Voice search" style="width:38px;height:38px;background:none;border:none">' + ICO.mic + '</button></div>' +
      '<div class="tool-row" style="padding-top:8px;padding-bottom:2px">' +
      '<button type="button" class="select-pill ripple" id="disc-filters">' + ICO.sliders.replace('width="21" height="21"', 'width="16" height="16"') + '<span>Filters</span><span id="disc-filtercount"></span></button>' +
      '<span id="disc-activechip"></span><span class="spacer"></span>' +
      '<span id="disc-count" style="color:var(--muted);font-size:12.5px;font-weight:600"></span>' +
      '<button type="button" class="mini-icon-btn ripple" id="disc-gridtoggle" aria-label="Toggle grid or list"></button></div>' +
      '<div id="disc-recent"></div>' +
      '</div>' +
      '<div id="disc-results" style="margin-top:10px"></div>';
    discBuilt = true;
    bindDiscover(root);
  }
  var inp = root.querySelector('#disc-search');
  if (inp && inp.value !== discQ) inp.value = discQ;
  renderDiscChrome(root);
  renderDiscResults(root);
  attachPTR(root);
}
function renderDiscChrome(root) {
  var fc = root.querySelector('#disc-filtercount');
  var n = discActiveFilterCount();
  if (fc) fc.innerHTML = n ? ' <span class="tab-badge" style="position:static">' + n + '</span>' : '';
  var ac = root.querySelector('#disc-activechip');
  if (ac) {
    var chips = '';
    if (discGenre !== 'All') chips += '<button type="button" class="chip ripple on" data-disc-clear-genre="1">' + esc(discGenre) + ' ✕</button>';
    if (discType !== 'All') chips += '<button type="button" class="chip ripple on" data-disc-clear-type="1">' + esc(TYPE_LABELS[discType] || discType) + ' ✕</button>';
    ac.innerHTML = chips;
    var cg = ac.querySelector('[data-disc-clear-genre]');
    if (cg) cg.onclick = function () { discGenre = 'All'; renderDiscover(); };
    var ct = ac.querySelector('[data-disc-clear-type]');
    if (ct) ct.onclick = function () { discType = 'All'; renderDiscover(); };
  }
  var sortBtn = root.querySelector('#disc-sort');
  if (sortBtn) sortBtn.innerHTML = esc(SORT_LABELS[discSort] || discSort) + ' ▾';
  var fb = root.querySelector('#disc-filters');
  if (fb) fb.onclick = function () { openDiscFilters(); };
  var gt = root.querySelector('#disc-gridtoggle');
  if (gt) { gt.innerHTML = state.discGrid === 'list' ? ICO.list : ICO.grid; gt.classList.toggle('on', state.discGrid === 'list'); }
  var clr = root.querySelector('#disc-clear');
  if (clr) clr.hidden = !discQ;
  var rec = root.querySelector('#disc-recent');
  if (rec) {
    if (discQ || discMode === 'search' || !(state.recentSearches || []).length) { rec.innerHTML = ''; }
    else {
      rec.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:6px var(--pad) 0"><span style="color:var(--muted);font-size:12px;font-weight:700">RECENT</span>' +
        (state.recentSearches || []).slice(0, 5).map(function (r) { return '<button type="button" class="chip ripple" style="padding:6px 12px;font-size:12.5px" data-disc-q="' + esc(r) + '">' + esc(r) + '</button>'; }).join('') +
        '<button type="button" class="mini-icon-btn ripple" id="disc-clear-recent" aria-label="Clear recent searches" style="width:30px;height:30px">' + ICO.x + '</button></div>';
      var cr = rec.querySelector('#disc-clear-recent');
      if (cr) cr.onclick = function () { state.recentSearches = []; save(); renderDiscover(); };
      rec.querySelectorAll('[data-disc-q]').forEach(function (b) { b.onclick = function () { setDiscQuery(b.dataset.discQ); }; });
    }
  }
}
function openDiscFilters() {
  function render() {
    var html = '<div class="sheet-sec">Type</div><div class="chips" style="padding:0 2px">' +
      DISC_TYPES.map(function (tp) { return '<button type="button" class="chip ripple' + (discType === tp ? ' on' : '') + '" data-f-type="' + tp + '">' + esc(TYPE_LABELS[tp] || tp) + '</button>'; }).join('') + '</div>' +
      '<div class="sheet-sec">Genre</div><div class="chips" style="padding:0 2px">' +
      ['All'].concat(DISC_GENRES.slice(0, 14)).map(function (g) { return '<button type="button" class="chip ripple' + (discGenre === g ? ' on' : '') + '" data-f-genre="' + esc(g) + '">' + (g === 'All' ? 'All genres' : esc(g)) + '</button>'; }).join('') + '</div>' +
      '<div class="sheet-sec">Sort by</div>' +
      Object.keys(SORT_LABELS).map(function (k) {
        return '<button type="button" class="sheet-row ripple" data-f-sort="' + k + '"><span class="sr-txt"><b>' + esc(SORT_LABELS[k]) + '</b></span>' + (discSort === k ? '<span class="sheet-check">✓</span>' : '') + '</button>';
      }).join('') +
      '<div style="display:flex;gap:9px;margin-top:18px"><button type="button" class="btn-ghost ripple" id="f-clear" style="flex:1">Clear all</button>' +
      '<button type="button" class="btn-primary ripple" id="f-done" style="flex:1">Show results</button></div>';
    var body = openSheet('Filters', html);
    body.querySelectorAll('[data-f-type]').forEach(function (b) { b.onclick = function () { discType = b.dataset.fType; render(); }; });
    body.querySelectorAll('[data-f-genre]').forEach(function (b) { b.onclick = function () { discGenre = b.dataset.fGenre; render(); }; });
    body.querySelectorAll('[data-f-sort]').forEach(function (b) { b.onclick = function () { discSort = b.dataset.fSort; render(); }; });
    body.querySelector('#f-clear').onclick = function () { discType = 'All'; discGenre = 'All'; discSort = 'popular'; render(); };
    body.querySelector('#f-done').onclick = function () { closeSheet(); renderDiscover(); };
  }
  render();
}
function renderDiscResults(root) {
  var box = root.querySelector('#disc-results');
  var count = root.querySelector('#disc-count');
  var arr = discFiltered();
  if (count) count.textContent = arr.length ? arr.length + (arr.length === 1 ? ' title' : ' titles') + (discMode === 'search' ? ' for “' + discQ + '”' : '') : '';
  if (!arr.length) {
    box.innerHTML = '<div class="empty-state"><div class="es-icon">' + ICO.search + '</div><b>Nothing matched</b><p>Try a different search, or clear the type and genre filters.</p>' +
      '<button type="button" class="btn-primary" id="disc-reset">Clear filters</button></div>';
    var rb = box.querySelector('#disc-reset');
    if (rb) rb.onclick = function () { discType = 'All'; discGenre = 'All'; setDiscQuery('', true); };
    return;
  }
  if (state.discGrid === 'list') {
    box.innerHTML = '<div class="list-rows">' + arr.map(function (it) {
      it = reg(it);
      return '<button type="button" class="list-card ripple" data-open="' + it.id + '" data-long="' + it.id + '">' +
        '<img class="list-thumb" loading="lazy" src="' + esc(it.cover) + '" alt="">' +
        '<span class="list-txt"><b>' + esc(it.title) + '</b><small>' + [it.year, it.format, it.score ? '★ ' + it.score : ''].filter(Boolean).join(' · ') + (it.genres && it.genres.length ? '<br>' + esc(it.genres.slice(0, 3).join(', ')) : '') + '</small></span>' +
        '<span class="list-actions"><span class="mini-btn" data-play="' + it.id + '" data-ep="1" role="button" aria-label="Play">' + ICO.play + '</span></span></button>';
    }).join('') + '</div>';
  } else {
    box.innerHTML = '<div class="grid-cards">' + arr.map(function (it) { return posterCard(it); }).join('') + '</div>';
  }
}
function setDiscQuery(q, skipRecent) {
  discQ = q || '';
  var inp = $('#disc-search');
  if (inp) inp.value = discQ;
  drillSearch(discQ, skipRecent);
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
  var box = root && root.querySelector('#disc-results');
  var count = root && root.querySelector('#disc-count');
  /* instant local results first (already-loaded catalog), backend merges in */
  var needle = q.toLowerCase();
  var localHits = POOL.filter(function (it) {
    var hay = [it.title, it.english, it.romaji, it.native].concat(it.synonyms || []).join(' ').toLowerCase();
    return hay.indexOf(needle) >= 0;
  }).slice(0, 30);
  if (localHits.length) {
    discResults = localHits;
    renderDiscChrome(root);
  } else {
    if (box) box.innerHTML = '<div class="grid-cards">' + skeletonCards(8) + '</div>';
    if (count) count.textContent = 'Searching…';
    renderDiscChrome(root);
  }
  var mode = S.contentMode || 'anime';
  function stillCurrent() { return discQ.trim().toLowerCase() === q.toLowerCase(); }
  function done(items) {
    var seen = {}, merged = [];
    discResults.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
    items.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; merged.push(it); } });
    discResults = merged;
    if (!stillCurrent()) return;
    renderDiscover();
    var inp = $('#disc-search');
    if (inp) { inp.focus(); try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) {} }
  }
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
  Promise.all(jobs.map(function (j) { return j.catch(function () { return []; }); })).then(function (lists) {
    var seen = {}, out = [];
    lists.forEach(function (arr) { arr.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = 1; out.push(it); } }); });
    if (!out.length && mode !== 'live') out = POOL.filter(function (it) { return it.title.toLowerCase().indexOf(q.toLowerCase()) >= 0; });
    done(out);
    if (!out.length) toast('No matches for “' + q + '”');
  });
}
function bindDiscover(root) {
  var inp = root.querySelector('#disc-search');
  var deb = null;
  inp.addEventListener('input', function () {
    var clr = root.querySelector('#disc-clear');
    if (clr) clr.hidden = !inp.value;
    clearTimeout(deb);
    deb = setTimeout(function () { discQ = inp.value; drillSearch(inp.value); }, 550);
  });
  inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { clearTimeout(deb); discQ = inp.value; drillSearch(inp.value); } });
  var clr = root.querySelector('#disc-clear');
  if (clr) clr.onclick = function () { setDiscQuery(''); inp.value = ''; inp.focus(); };
  var voice = root.querySelector('#disc-voice');
  if (voice) voice.onclick = function () {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast('Voice search isn’t supported in this browser'); return; }
    var rec = new SR();
    rec.lang = 'en-US'; rec.interimResults = false;
    rec.onresult = function (ev) { var t = ev.results[0][0].transcript; inp.value = t; discQ = t; drillSearch(t); };
    rec.onerror = function () { toast('Didn’t catch that — try again'); };
    try { rec.start(); toast('Listening…'); } catch (e) { toast('Voice search isn’t available here'); }
  };
  var sortBtn = root.querySelector('#disc-sort');
  if (sortBtn) sortBtn.onclick = async function () {
    var opts = Object.keys(SORT_LABELS).map(function (k) { return { label: SORT_LABELS[k], value: k, checked: discSort === k }; });
    var v = await pick('Sort by', opts);
    if (v != null) { discSort = v; renderDiscover(); }
  };
  var fb = root.querySelector('#disc-filters');
  if (fb) fb.onclick = function () { openDiscFilters(); };
  var gt = root.querySelector('#disc-gridtoggle');
  if (gt) gt.onclick = function () { state.discGrid = state.discGrid === 'list' ? 'grid' : 'list'; save(); renderDiscover(); };
}
window.renderDiscover = renderDiscover;
window.setDiscQuery = setDiscQuery;

/* ---------- SCHEDULE (weekly airing calendar) ---------- */
var SCH = { day: null, nodes: null, weekStart: null, open: false };
function schWeekStart() {
  var now = new Date();
  var day = (now.getDay() + 6) % 7; /* Mon=0 */
  var mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
  return mon;
}
function schDayLabel(d) {
  return d.toLocaleDateString(undefined, { weekday: 'short' });
}
function openSchedule() {
  var page = $('#schedulePage');
  if (!page) return;
  SCH.open = true;
  page.hidden = false;
  requestAnimationFrame(function () { page.classList.add('open'); });
  var mon = schWeekStart();
  SCH.weekStart = mon;
  if (SCH.day == null) SCH.day = (new Date().getDay() + 6) % 7;
  var fri = new Date(mon); fri.setDate(mon.getDate() + 6);
  var wl = $('#sch-weeklabel');
  if (wl) wl.textContent = mon.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' – ' + fri.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  renderScheduleDays();
  if (SCH.nodes && SCH.weekStart && SCH.nodesWeekKey === mon.getTime()) { renderScheduleList(); return; }
  $('#sch-body').innerHTML = '<div class="list-rows" style="padding-top:14px">' + '<div class="skeleton" style="height:74px;margin-bottom:10px"></div>'.repeat(5) + '</div>';
  loadScheduleWeek(mon);
}
function closeSchedule() {
  var page = $('#schedulePage');
  if (!page) return;
  SCH.open = false;
  page.classList.remove('open');
  setTimeout(function () { if (!SCH.open) page.hidden = true; }, 320);
}
window.openSchedule = openSchedule; window.closeSchedule = closeSchedule;
function renderScheduleDays() {
  var box = $('#sch-days');
  if (!box) return;
  var mon = SCH.weekStart || schWeekStart();
  var todayIdx = (new Date().getDay() + 6) % 7;
  var html = '';
  for (var i = 0; i < 7; i++) {
    var d = new Date(mon); d.setDate(mon.getDate() + i);
    html += '<button type="button" class="chip ripple' + (SCH.day === i ? ' on' : '') + '" data-sch-day="' + i + '">' +
      schDayLabel(d) + ' ' + d.getDate() + (i === todayIdx ? ' ·' : '') + '</button>';
  }
  box.innerHTML = html;
  box.querySelectorAll('[data-sch-day]').forEach(function (b) {
    b.onclick = function () { SCH.day = Number(b.dataset.schDay); renderScheduleDays(); renderScheduleList(); };
  });
}
function loadScheduleWeek(mon) {
  var from = Math.floor(mon.getTime() / 1000);
  var to = from + 7 * 86400;
  var q = 'query($f:Int,$t:Int,$p:Int){ Page(perPage:50,page:$p){ airingSchedules(airingAt_greater:$f, airingAt_lesser:$t, sort:TIME){ airingAt episode media{ id title{english romaji} coverImage{large color} bannerImage averageScore format seasonYear episodes } } } }';
  function fetchPage(n) {
    return fetch('https://graphql.anilist.co', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query: q, variables: { f: from, t: to, p: n } })
    }).then(function (r) { return r.json(); }).then(function (d) {
      return (((d || {}).data || {}).Page || {}).airingSchedules || [];
    });
  }
  function collect(pages) {
    return Promise.all(pages.map(fetchPage)).then(function (lists) {
      var counted = lists.reduce(function (a, l) { return a.concat(l); }, []);
      var lastFull = lists.length && lists[lists.length - 1].length === 50;
      return { items: counted, lastFull: lastFull, nextPage: pages[pages.length - 1] + 1 };
    });
  }
  collect([1, 2, 3, 4]).then(function (r1) {
    var all = r1.items;
    var chain = Promise.resolve(all);
    if (r1.lastFull) {
      chain = chain.then(function () {
        return collect([5, 6, 7, 8]).then(function (r2) {
          all = all.concat(r2.items);
          return all;
        });
      });
    }
    return chain;
  }).then(function (nodes) {
    SCH.nodes = nodes;
    SCH.nodesWeekKey = mon.getTime();
    nodes.forEach(function (n) {
      if (n.media) reg({ id: String(n.media.id), title: (n.media.title && (n.media.title.english || n.media.title.romaji)) || '', cover: n.media.coverImage && n.media.coverImage.large, banner: n.media.bannerImage || '', score: n.media.averageScore ? Math.round(n.media.averageScore / 10) : null, format: n.media.format || '', year: n.media.seasonYear || null, episodes: n.media.episodes || 0, color: (n.media.coverImage && n.media.coverImage.color) || '' });
    });
    if (SCH.open) renderScheduleList();
  }).catch(function () {
    var body = $('#sch-body');
    if (body && SCH.open) body.innerHTML = '<div class="empty-state"><div class="es-icon">' + ICO.clock + '</div><b>Schedule didn’t load</b><p>Check your connection and try again.</p><button type="button" class="btn-primary" id="sch-retry">Try again</button></div>';
    var rb = $('#sch-retry'); if (rb) rb.onclick = function () { openSchedule(); };
  });
}
function schCountdown(ts) {
  var diff = ts * 1000 - Date.now();
  if (diff <= 0) {
    var ago = Math.round(-diff / 60000);
    if (ago < 60) return ago <= 1 ? 'Just aired' : ago + 'm ago';
    var h = Math.round(ago / 60 * 10) / 10;
    return h + 'h ago';
  }
  var mins = Math.round(diff / 60000);
  if (mins < 60) return 'in ' + mins + 'm';
  var hh = Math.floor(mins / 60), mm = mins % 60;
  if (hh < 48) return 'in ' + hh + 'h' + (mm ? ' ' + mm + 'm' : '');
  return 'in ' + Math.floor(hh / 24) + 'd';
}
function renderScheduleList() {
  var body = $('#sch-body');
  if (!body) return;
  var mon = SCH.weekStart || schWeekStart();
  var dayDate = new Date(mon); dayDate.setDate(mon.getDate() + (SCH.day || 0));
  var isToday = SCH.day === ((new Date().getDay() + 6) % 7);
  var nodes = (SCH.nodes || []).filter(function (n) {
    var d = new Date(n.airingAt * 1000);
    return d.getFullYear() === dayDate.getFullYear() && d.getMonth() === dayDate.getMonth() && d.getDate() === dayDate.getDate();
  });
  var label = dayDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  var html = '<div class="sch-daylabel">' + esc(label) + '<span>' + nodes.length + (nodes.length === 1 ? ' episode' : ' episodes') + (isToday ? ' · today' : '') + '</span></div>';
  if (!nodes.length) {
    html += '<div class="empty-state"><div class="es-icon">' + ICO.clock + '</div><b>Nothing airing this day</b><p>No episodes are scheduled for ' + esc(label) + '. Pick another day above.</p></div>';
  } else {
    html += '<div class="list-rows">' + nodes.map(function (n) {
      var m = n.media || {};
      var it = m.id ? findItem(m.id) : null;
      var d = new Date(n.airingAt * 1000);
      var hh = d.getHours(), mm = String(d.getMinutes()).padStart(2, '0');
      var ampm = hh >= 12 ? 'PM' : 'AM';
      var h12 = hh % 12 === 0 ? 12 : hh % 12;
      var future = n.airingAt * 1000 > Date.now();
      return '<button type="button" class="list-card ripple" data-open="' + (m.id || '') + '" data-long="' + (m.id || '') + '">' +
        '<span class="sch-time"><b>' + h12 + ':' + mm + '</b><small>' + ampm + '</small></span>' +
        (it && it.cover ? '<img class="list-thumb wide" loading="lazy" src="' + esc(it.cover) + '" alt="">' : '<span class="list-thumb wide pc-img noimg" data-letter="' + esc(((m.title && (m.title.english || m.title.romaji)) || '?')[0].toUpperCase()) + '" style="display:flex"></span>') +
        '<span class="list-txt"><b>' + esc((m.title && (m.title.english || m.title.romaji)) || 'Unknown title') + '</b>' +
        '<small>Episode ' + n.episode + (m.averageScore ? ' · ★ ' + Math.round(m.averageScore / 10) : '') + ' · ' + esc(schCountdown(n.airingAt)) + '</small></span>' +
        (future ? '<span class="hs-badge" style="flex:none">New</span>' : '<span class="mini-btn" style="border:none;background:none;color:var(--muted)" aria-hidden="true">' + ICO.chevR + '</span>') +
        '</button>';
    }).join('') + '</div>';
  }
  body.innerHTML = html;
}
document.addEventListener('click', function (e) {
  var b = e.target.closest && e.target.closest('#sch-back');
  if (b) closeSchedule();
});

/* ---------- pull-to-refresh ---------- */
function ensurePTR(viewEl) {
  if (!viewEl || viewEl.querySelector(':scope > .ptr')) return;
  var d = document.createElement('div');
  d.className = 'ptr';
  d.innerHTML = '<div class="ptr-c"><span class="spinner small"></span></div>';
  viewEl.insertBefore(d, viewEl.firstChild);
}
function attachPTR(viewEl) {
  if (!viewEl) return;
  ensurePTR(viewEl);
  if (viewEl.dataset.ptr) return;
  viewEl.dataset.ptr = '1';
  var startY = 0, dy = 0, pulling = false;
  viewEl.addEventListener('touchstart', function (e) {
    if (viewEl.scrollTop <= 0 && e.touches.length === 1) { startY = e.touches[0].clientY; dy = 0; pulling = true; }
    else pulling = false;
  }, { passive: true });
  viewEl.addEventListener('touchmove', function (e) {
    if (!pulling) return;
    dy = e.touches[0].clientY - startY;
    var c = viewEl.querySelector('.ptr-c');
    if (!c) return;
    if (dy > 0) {
      var pull = Math.min(64, dy * 0.55);
      c.style.opacity = Math.min(1, dy / 70);
      c.style.transform = 'translateY(' + (pull - 14) + 'px)';
    }
  }, { passive: true });
  viewEl.addEventListener('touchend', function () {
    ensuringRefresh(viewEl);
    if (!pulling) return;
    pulling = false;
    var c = viewEl.querySelector('.ptr-c');
    if (dy > 78) {
      if (c) c.classList.add('spinning');
      Promise.resolve(refreshByView(viewEl.id)).catch(function () {}).then(function () {
        setTimeout(function () {
          var c2 = viewEl.querySelector('.ptr-c');
          if (c2) { c2.classList.remove('spinning'); c2.style.opacity = 0; c2.style.transform = ''; }
        }, 250);
      });
    } else if (c) { c.style.opacity = 0; c.style.transform = ''; }
    dy = 0;
  }, { passive: true });
}
function ensuringRefresh(viewEl) { ensurePTR(viewEl); }
function refreshByView(viewId) {
  var map = {
    'view-home': function () { return loadCatalog().then(function () { renderHome(); }); },
    'view-discover': function () { return loadCatalog().then(function () { renderDiscover(); }); },
    'view-library': function () { renderLibrary(); return Promise.resolve(); },
    'view-downloads': function () { renderDownloads(); return Promise.resolve(); }
  };
  var fn = map[viewId];
  if (fn) return fn();
  return Promise.resolve();
}
window.attachPTR = attachPTR; window.ensurePTR = ensurePTR;
