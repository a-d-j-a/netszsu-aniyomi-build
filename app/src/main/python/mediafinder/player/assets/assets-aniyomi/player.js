/* netszsu app v2 — player. UI-first rebuild:
   custom controls, double-tap seek, swipe volume/brightness/scrub, long-press 2×,
   lock screen, rotate cycle, PiP, cast & sleep-timer sheets, chapters/segment
   markers on the scrubber, skip intro/outro, auto-play-next countdown, endscreen,
   keyboard control, subtitle styling — stream resolution uses the real engine
   (/backend proxy) and falls back to a labelled preview stream so the player
   can always be tested. */
(function () {
  'use strict';

  var P = {
    open: false, item: null, ep: 1, audio: 'sub', hls: null,
    src: null, sources: [], attempts: [], subs: [], chapters: [], segments: [],
    locked: false, orient: 'auto', idleTimer: null, saveTimer: 0, lastSaveAt: 0,
    finding: false, findAbort: false, findJobId: '', findTimer: null,
    sleepMode: 'off', sleepAt: 0, nextTimer: null, nextCountdown: 0,
    resumePos: 0, speedBeforeHold: 1, holding: false, qualityLabel: 'Auto',
    triedSites: [], dismissedSeg: {}, endedHandledFor: '',
    prefetch: {}, prefetchTried: {}, prefetchItemId: '', prefetchToken: '', prefetchRunning: false, prefetchJobId: '',
    showRemaining: false, previewHls: null
  };
  var video, playerEl;
  function $(id) { return document.getElementById(id); }
  function on(id, ev, fn) { var el = $(id); if (el) el.addEventListener(ev, fn); }
  function fmt(s) { return fmtDur(s); }

  /* ---------- open / close ---------- */
  window.playItem = function (item, ep, audio) {
    playItem(item, ep, audio);
  };
  function playItem(item, ep, audio) {
    if (!item) return;
    P.item = reg(item);
    P.ep = Math.max(1, ep || 1);
    P.audio = audio || S.audio || 'sub';
    P.attempts = []; P.triedSites = []; P.sources = [];
    P.dismissedSeg = {}; P.endedHandledFor = '';
    P.currentSrcObj = null;
    P.localList = null; P.localIdx = -1;
    if (String(P.prefetchItemId || '') !== String(P.item.id)) {
      P.prefetch = {}; P.prefetchTried = {}; P.prefetchItemId = String(P.item.id);
      P.prefetchToken = String(Date.now()) + '-' + Math.floor(Math.random() * 1e6);
      P.prefetchRunning = false;
    }
    cancelBgAttempts();
    P.bgToken = String(Date.now()) + '-' + Math.floor(Math.random() * 1e6);
    P._bgTried = {}; P._bgRunning = false; P._bgAttempts = [];
    openShell();
    resolveStream(false);
  }
  function openShell() {
    playerEl = $('player'); video = $('mv');
    P.open = true;
    playerEl.hidden = false;
    document.body.style.overflow = 'hidden';
    setLocked(false);
    setOrient('auto', true);
    $('p-title').textContent = P.item.title;
    updateSubLabel();
    updateTopButtons();
    video.volume = 0.75;
    video.muted = false;
    $('p-vol-slider').value = 0.75;
    updateVolIcon();
    applySubPrefs();
    showUI();
    if (document.documentElement.requestFullscreen && 'ontouchstart' in window) {
      /* no autoplay-fullscreen: annoying and often blocked; user taps fullscreen */
    }
  }
  function moveOverlayRoots(intoPlayer) {
    ['sheet-root', 'dialog-root', 'toast-root'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      if (intoPlayer) { if (el.parentElement !== playerEl) playerEl.appendChild(el); }
      else if (el.parentElement !== document.body) document.body.appendChild(el);
    });
  }
  function closePlayer() {
    moveOverlayRoots(false);
    saveProgress(true);
    cancelFinding(true);
    P.prefetchToken = ''; P.prefetchRunning = false;
    P.bgToken = ''; P._bgRunning = false;
    cancelBgAttempts();
    P.prefetch = {}; P.prefetchTried = {}; P.prefetchItemId = '';
    if (P.prefetchJobId) {
      try { fetch('/backend/api/job/' + encodeURIComponent(P.prefetchJobId) + '/cancel', { method: 'POST' }).catch(function () {}); } catch (e) {}
      P.prefetchJobId = '';
    }
    clearNext();
    if (P.hls) { try { P.hls.destroy(); } catch (e) {} P.hls = null; }
    detachScrubPreview();
    try { video.pause(); } catch (e) {}
    if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(function () {}); }
    if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    P.open = false;
    setLocked(false);
    [ 'p-buffer', 'p-error', 'p-endscreen', 'p-nextcard' ].forEach(function (id) { var e = $(id); if (e) e.hidden = true; });
    playerEl.hidden = true;
    document.body.style.overflow = '';
    if (curTab === 'home') renderHome();
    if (curTab === 'library') renderLibrary();
    if (dtOpenFlag) renderDetail();
  }
  window.playerIsOpen = function () { return P.open; };
  window.closePlayer = closePlayer;
  function updateSubLabel() {
    var it = P.item;
    if (!it) return;
    $('p-sub').textContent = 'Episode ' + P.ep + (P.audio === 'dub' ? ' · Dub' : ' · Sub') +
      (epTotalOf(it) > 1 ? ' of ' + epTotalOf(it) : '');
    $('p-title').textContent = it.title;
  }
  function updateTopButtons() {
    if (P.localList) {
      $('p-prev-ep').style.opacity = P.localIdx > 0 ? '' : '.35';
      $('p-next-ep').style.opacity = P.localIdx < P.localList.length - 1 ? '' : '.35';
      return;
    }
    var tot = epTotalOf(P.item || {});
    $('p-prev-ep').style.opacity = P.ep > 1 ? '' : '.35';
    $('p-next-ep').style.opacity = (tot === 1 || P.ep >= tot) ? '.35' : '';
  }

  /* ---------- stream resolution (real engine via /backend proxy) ---------- */
  function queriesFor(item, ep) {
    var queries = [];
    var titles = [item.english || item.title, item.title, item.romaji].filter(Boolean);
    titles = titles.filter(function (t, i) { return titles.indexOf(t) === i; });
    var isSeries = ep > 1 || /^tv$/i.test(String(item.format || '')) || /^tv\d+/i.test(String(item.id)) || (item.episodes || 0) > 1;
    queries.push(titles[0]);
    if (isSeries && titles[0]) queries.push(titles[0] + ' episode ' + ep);
    if (titles[1] && titles[1] !== titles[0]) queries.push(titles[1]);
    return queries.slice(0, 2);
  }
  function resolveStream(tryOthers) {
    P.findAbort = false;
    P.finding = true;
    showBuffer('Finding a stream…');
    $('p-error').hidden = true;
    $('p-finding').hidden = false;
    renderFindingSteps();
    var item = P.item, ep = P.ep, audio = P.audio;
    var queries = queriesFor(item, ep);
    /* Prefetched episode (resolved in the background during playback):
       start instantly from the cached candidate instead of re-searching. */
    if (!tryOthers && P.prefetch && P.prefetch[ep] && String(P.prefetchItemId) === String(item.id)) {
      var pf0 = P.prefetch[ep];
      (async function () {
        try {
          var srcObj0 = await sourceFor(pf0.candidate, pf0.site);
          if (!P.open || P.ep !== ep) return;
          P.sources.unshift(srcObj0);
          P.subs = (pf0.report && pf0.report.subtitles) || [];
          finishFindingOk(srcObj0);
        } catch (e) {
          delete P.prefetch[ep];
          if (P.open && P.ep === ep) resolveStream(false);
        }
      })();
      return;
    }
    (async function () {
      var sites = [];
      try {
        var sd = await backendApi('/api/sites?mode=' + (S.contentMode === 'live' ? 'live' : 'anime'));
        sites = (sd.sites || []).filter(function (s) { return (S.disabledSites || []).indexOf(s.url) < 0; });
      } catch (e) { sites = []; }
      if (!sites.length && !P.findAbort) {
        try {
          var sd2 = await backendApi('/api/sites');
          sites = (sd2.sites || []).filter(function (s) { return (S.disabledSites || []).indexOf(s.url) < 0; });
        } catch (e) {}
      }
      if (P.findAbort) return;
      var st = ENG.stats || {};
      sites.sort(function (a, b) {
        var sa = st[a.url] || {}, sb = st[b.url] || {};
        var score = function (s) { return (s.ok || 0) * 2 - (s.fail || 0); };
        return score(sb) - score(sa);
      });
      var pool = [];
      if (S.pinnedSite) {
        var pin = sites.find(function (s) { return s.url === S.pinnedSite; });
        if (pin && P.triedSites.indexOf(pin.url) < 0) pool.push(pin);
      }
      sites.forEach(function (s) {
        if (pool.length < 3 && P.triedSites.indexOf(s.url) < 0 && pool.indexOf(s) < 0) pool.push(s);
      });
      if (!pool.length) pool = sites.slice(0, 2);
      P._pool = pool;
      if (!pool.length) {
        finishFindingDemo('No stream sites are configured in the engine yet.');
        return;
      }
      var finishWith = async function (site, attempt, found) {
        attempt.status = 'ok';
        attempt.note = 'Stream found';
        renderFindingSteps();
        var srcObj = await sourceFor(found.candidate, site);
        P.sources.unshift(srcObj);
        P.subs = (found.report && found.report.subtitles) || [];
        finishFindingOk(srcObj);
      };
      for (var si = 0; si < pool.length; si++) {
        if (P.findAbort) return;
        var site = pool[si];
        P.triedSites.push(site.url);
        var attempt = { name: window.siteCodename ? window.siteCodename(site.url) : 'Server', url: site.url, status: 'running', note: 'Searching…' };
        P.attempts.push(attempt);
        renderFindingSteps();
        var found = null;
        var siteQueries = si === 0 ? queries : [queries[queries.length - 1]];
        for (var qi = 0; qi < siteQueries.length && !found && !P.findAbort; qi++) {
          found = await runJob(site, siteQueries[qi], audio, attempt, si === 0 ? 30000 : 22000);
          if (found) break;
        }
        if (P.findAbort) return;
        if (found && found.candidate) {
          await finishWith(site, attempt, found);
          return;
        }
        attempt.status = 'fail';
        attempt.note = found && found.note ? found.note : (attempt.note || 'No stream found');
        renderFindingSteps();
      }
      if (P.findAbort) return;
      finishFindingDemo('The servers didn’t return a playable stream for this episode.');
    })();
  }
  async function runJob(site, query, audio, attempt, timeoutMs) {
    var jobId = '';
    try {
      setFindingLog('Searching…');
      var res = await fetch('/backend/api/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: site.url, query: query, fast: true, episodes: false, max_seconds: 30, max_height: ({ '1080': 1080, '720': 720, '480': 480, '360': 360 }[String(S.quality || 'auto')] || 1080), audio_lang: (S.contentMode === 'live' && S.audioLangPref && S.audioLangPref !== 'en') ? S.audioLangPref : (audio === 'dub' ? 'dub' : '') })
      }).then(function (r) { return r.json(); });
      jobId = (res && res.job) || '';
      P.findJobId = jobId;
      if (attempt) attempt.jobId = jobId;
      if (!jobId) {
        if (res && res.busy) { attempt.note = 'Server busy — retrying shortly'; }
        return { note: 'Server busy' };
      }
    } catch (e) { return { note: 'Couldn’t reach the engine' }; }
    var deadline = Date.now() + (timeoutMs || 22000);
    while (Date.now() < deadline && !P.findAbort) {
      await sleep(1100);
      var job = null;
      try { job = await backendApi('/api/job/' + encodeURIComponent(jobId)); } catch (e) {}
      if (job && job.logs && job.logs.length) {
        var fn = friendlyNote(job.logs[job.logs.length - 1]);
        attempt.note = fn; setFindingLog(fn);
        renderFindingSteps();
      }
      if (job && job.status === 'done') {
        var report = job.result || {};
        var cand = pickCandidate(report, P.ep);
        if (cand) return { candidate: cand, report: report };
        return { note: 'No playable candidate' };
      }
      if (job && (job.status === 'error' || job.status === 'cancelled')) return { note: job.status === 'error' ? 'Search failed' : 'Cancelled' };
    }
    try { await fetch('/backend/api/job/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }); } catch (e) {}
    return { note: 'Timed out' };
  }
  /* ---------- next-episode prefetch ----------
     While an episode plays, resolve upcoming episodes in the background
     (one engine job at a time) so going to the next episode is instant.
     Continues through all remaining episodes; stops on close, item
     change, or 3 consecutive failures. */
  function prefetchQueriesFor(item, ep) {
    var titles = [item.english || item.title, item.title, item.romaji].filter(Boolean);
    titles = titles.filter(function (t, i) { return titles.indexOf(t) === i; });
    var qs = [];
    if (ep > 1 && titles[0]) qs.push(titles[0] + ' episode ' + ep);
    qs.push(titles[0]);
    if (titles[1] && titles[1] !== titles[0]) qs.push(titles[1]);
    return qs.slice(0, 2);
  }
  async function prefetchJob(site, query, ep, token) {
    var jobId = '';
    try {
      var res = await fetch('/backend/api/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: site.url, query: query, fast: true, episodes: false, max_seconds: 30, max_height: ({ '1080': 1080, '720': 720, '480': 480, '360': 360 }[String(S.quality || 'auto')] || 1080), audio_lang: (S.contentMode === 'live' && S.audioLangPref && S.audioLangPref !== 'en') ? S.audioLangPref : (P.audio === 'dub' ? 'dub' : '') })
      }).then(function (r) { return r.json(); });
      jobId = (res && res.job) || '';
      P.prefetchJobId = jobId;
      if (!jobId) return null;
    } catch (e) { return null; }
    var deadline = Date.now() + 35000;
    while (Date.now() < deadline && P.open && P.prefetchToken === token) {
      await sleep(1100);
      var job = null;
      try { job = await backendApi('/api/job/' + encodeURIComponent(jobId)); } catch (e) {}
      if (job && job.status === 'done') {
        var report = job.result || {};
        var cand = pickCandidate(report, ep);
        return cand ? { candidate: cand, report: report } : null;
      }
      if (job && (job.status === 'error' || job.status === 'cancelled')) return null;
    }
    try { await fetch('/backend/api/job/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }); } catch (e) {}
    return null;
  }
  async function prefetchOne(ep, token) {
    var item = P.item;
    if (!item) return null;
    var sites = [];
    try {
      var sd = await backendApi('/api/sites?mode=' + (S.contentMode === 'live' ? 'live' : 'anime'));
      sites = (sd.sites || []).filter(function (s) { return (S.disabledSites || []).indexOf(s.url) < 0; });
    } catch (e) { sites = []; }
    if (!sites.length) {
      try {
        var sd2 = await backendApi('/api/sites');
        sites = (sd2.sites || []).filter(function (s) { return (S.disabledSites || []).indexOf(s.url) < 0; });
      } catch (e) {}
    }
    var st = ENG.stats || {};
    sites.sort(function (a, b) {
      var score = function (s) { var v = st[s.url] || {}; return (v.ok || 0) * 2 - (v.fail || 0); };
      return score(b) - score(a);
    });
    var pool = [];
    if (S.pinnedSite) {
      var pin = sites.find(function (s) { return s.url === S.pinnedSite; });
      if (pin) pool.push(pin);
    }
    sites.forEach(function (s) { if (pool.length < 2 && pool.indexOf(s) < 0) pool.push(s); });
    if (!pool.length) pool = sites.slice(0, 1);
    var queries = prefetchQueriesFor(item, ep);
    for (var si = 0; si < pool.length; si++) {
      if (!P.open || P.prefetchToken !== token) return null;
      for (var qi = 0; qi < queries.length; qi++) {
        if (!P.open || P.prefetchToken !== token) return null;
        var got = await prefetchJob(pool[si], queries[qi], ep, token);
        if (got) return { candidate: got.candidate, report: got.report, site: pool[si] };
      }
    }
    return null;
  }
  /* ---------- background server discovery + failover ----------
     The first (best-stats) site plays in the foreground; the remaining
     pool sites are resolved quietly in the background while it plays,
     so the Servers tab fills up and fatal errors can fail over
     instantly instead of showing an error card. */
  function cancelBgAttempts() {
    (P._bgAttempts || []).forEach(function (a) {
      if (a.jobId) { try { fetch('/backend/api/job/' + encodeURIComponent(a.jobId) + '/cancel', { method: 'POST' }).catch(function () {}); } catch (e) {} a.jobId = ''; }
    });
    P._bgAttempts = [];
  }
  function tryFailoverSource() {
    if (!P.currentSrcObj) return false;
    P.currentSrcObj._failed = true;
    var nx = (P.sources || []).find(function (s) { return s !== P.currentSrcObj && !s._failed; });
    if (!nx) return false;
    toast('Switching server…');
    loadSource(nx);
    return true;
  }
  function kickBgServers() {
    if (!P.open || P._bgRunning || !P.bgToken || !P._pool || !P._pool.length || !P.item) return;
    var token = P.bgToken, ep = P.ep, itemId = String(P.item.id);
    P._bgRunning = true;
    (async function () {
      try {
        for (var i = 0; i < P._pool.length; i++) {
          if (!P.open || P.bgToken !== token || P.ep !== ep || String(P.item.id) !== itemId) break;
          var site = P._pool[i];
          if (P._bgTried[site.url]) continue;
          if ((P.sources || []).some(function (s) { return s.siteUrl === site.url; })) { P._bgTried[site.url] = true; continue; }
          var waited = 0, healthy = false;
          await sleep(15000);
          while (P.open && P.bgToken === token && waited < 60000) {
            try {
              if (video && !video.paused && video.readyState >= 3 && video.buffered.length && video.buffered.end(video.buffered.length - 1) - video.currentTime > 30) { healthy = true; break; }
            } catch (e2) {}
            await sleep(2000); waited += 2000;
          }
          if (!healthy) break;
          P._bgTried[site.url] = true;
          var attempt = { name: window.siteCodename ? window.siteCodename(site.url) : 'Server', url: site.url, status: 'running', note: 'Searching…' };
          P._bgAttempts.push(attempt);
          var found = null;
          var bqs = queriesFor(P.item, ep);
          for (var qi = 0; qi < Math.min(2, bqs.length) && !found && P.bgToken === token && P.ep === ep; qi++) {
            found = await runJob(site, bqs[qi], P.audio, attempt, 18000);
          }
          if (!P.open || P.bgToken !== token || P.ep !== ep) break;
          if (found && found.candidate) {
            var srcObjBg = await sourceFor(found.candidate, site);
            if (P.bgToken === token && P.ep === ep && !(P.sources || []).some(function (s) { return s.url === srcObjBg.url; })) {
              P.sources.push(srcObjBg);
              if (window.sheetOpen && sheetOpen() && P._lastSheetView === 'servers') {
                try { playerSheetAction('servers'); } catch (e) {}
              }
            }
          }
          await sleep(8000);
        }
      } catch (e) {}
      if (P.bgToken === token) P._bgRunning = false;
    })();
  }
  window.kickBgServers = kickBgServers;
  function kickPrefetch() {
    if (!P.open || P.prefetchRunning || P.localList || !P.prefetchToken || !P.item) return;
    var tot = epTotalOf(P.item || {});
    if (!tot || tot <= 1 || P.ep >= tot) return;
    var token = P.prefetchToken;
    P.prefetch = P.prefetch || {}; P.prefetchTried = P.prefetchTried || {};
    P.prefetchRunning = true;
    (async function () {
      var fails = 0;
      try {
        var first = true;
        while (P.open && P.prefetchToken === token) {
          var tot2 = epTotalOf(P.item || {});
          var ep = null;
          for (var e = P.ep + 1; e <= tot2; e++) {
            if (!P.prefetch[e] && !P.prefetchTried[e]) { ep = e; break; }
          }
          if (!ep || ep > P.ep + 3) break; /* rolling window: next 3 eps */
          if (!first) {
            /* Pace background work so it never starves the playing stream:
               wait between jobs and only run while playback is healthy. */
            await sleep(15000);
            if (!P.open || P.prefetchToken !== token) break;
            var waited = 0, healthy = false;
            while (P.open && P.prefetchToken === token && waited < 60000) {
              try {
                if (video && !video.paused && video.readyState >= 3 && isFinite(video.duration) && video.buffered.length) {
                  if (video.buffered.end(video.buffered.length - 1) - video.currentTime > 18) { healthy = true; break; }
                }
              } catch (e2) {}
              await sleep(2000); waited += 2000;
            }
            if (!healthy) break; /* re-kicked on next 'playing' event */
          }
          first = false;
          P.prefetchTried[ep] = true;
          var got = await prefetchOne(ep, token);
          if (!P.open || P.prefetchToken !== token) break;
          if (got) { P.prefetch[ep] = got; fails = 0; }
          else { fails++; if (fails >= 3) break; }
        }
      } catch (e) {}
      if (P.prefetchToken === token) P.prefetchRunning = false;
    })();
  }
  window.kickPrefetch = kickPrefetch;
  function pickCandidate(report, ep) {
    if (!report) return null;
    var cands = [];
    if (report.best) cands.push(report.best);
    ['candidates', 'results', 'streams'].forEach(function (k) { if (Array.isArray(report[k])) cands = cands.concat(report[k]); });
    if (report.sites) {
      report.sites.forEach(function (s) {
        if (s.best) cands.push(s.best);
        if (Array.isArray(s.candidates)) cands = cands.concat(s.candidates);
      });
    }
    cands = cands.filter(function (c) { return c && c.url && /^(m3u8|hls|mp4|webm)$/i.test(c.kind || '') || (c && /\.m3u8(\?|$)/i.test(c.url || '')) || (c && /\.(mp4|webm)(\?|$)/i.test(c.url || '')); });
    if (!cands.length) return null;
    if (ep > 1) {
      var hit = cands.find(function (c) {
        var m = c.meta || {};
        var e = Number(m.episode || m.ep || c.episode || 0);
        return e === ep;
      });
      if (hit) return hit;
    }
    return cands.find(function (c) { return c.meta && c.meta.verified; }) || cands[0];
  }
  async function sourceFor(candidate, site) {
    var ctxId = '';
    if (candidate.ctx) {
      try {
        var ctx = await backendApi('/api/stream/context', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ctx: candidate.ctx, url: candidate.url })
        });
        ctxId = (ctx && ctx.id) || '';
      } catch (e) {}
    }
    /* Separate-audio masters: a lone variant playlist is silent (audio
       lives in the master's renditions). Load the master instead and pin
       the resolver-chosen variant height + audio track in loadSource. */
    var cm = candidate.meta || {};
    var useMaster = !!(cm.parent && (cm.video_only || (Array.isArray(cm.audio) && cm.audio.length)));
    var playUrl = useMaster ? cm.parent : candidate.url;
    var isHls = /^(m3u8|hls)$/i.test(candidate.kind || '') || /\.m3u8/i.test(playUrl || '');
    var url = isHls
      ? '/backend/pr/' + (ctxId ? ctxId + '/' : '') + encodeURIComponent(playUrl) + '/'
      : '/backend/api/proxy?url=' + encodeURIComponent(playUrl) + (ctxId ? '&ctx=' + encodeURIComponent(ctxId) : '');
    return {
      name: (site && window.siteCodename ? window.siteCodename(site.url) : 'Stream server'),
      sub: candidate.kind || (isHls ? 'HLS' : 'MP4'),
      url: url, rawUrl: playUrl, kind: isHls ? 'hls' : 'file', isDemo: false,
      ctxId: ctxId || '',
      siteUrl: site ? site.url : '',
      wantHeight: (function () {
        var capPx = ({ '1080': 1080, '720': 720, '480': 480, '360': 360 }[String(S.quality || 'auto')] || 1080);
        var hgt = candidate.height || cm.height || null;
        return hgt ? Math.min(hgt, capPx) : null;
      })(),
      quality: (candidate.meta && (candidate.meta.height ? candidate.meta.height + 'p' : '')) || (candidate.height ? candidate.height + 'p' : '')
    };
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function setFindingLog(t) { var el = $('p-finding-log'); if (el) el.textContent = t; }
  function friendlyNote(line) {
    var s = String(line || '');
    if (/api-first.*trying/i.test(s)) return 'Checking servers…';
    if (/phase verify|verified/i.test(s)) return 'Checking the stream…';
    if (/resolving|expand/i.test(s)) return 'Preparing the stream…';
    if (/subtitle/i.test(s)) return 'Finding subtitles…';
    if (/error|fail/i.test(s)) return 'That server didn’t answer — trying the next…';
    return 'Searching…';
  }
  function renderFindingSteps() {
    var box = $('p-finding-steps'); if (!box) return;
    if (!P.attempts.length) {
      box.innerHTML = '<div class="p-step"><span class="p-step-ic"><span class="spinner small"></span></span>Looking up the fastest servers…</div>';
      return;
    }
    box.innerHTML = P.attempts.map(function (a) {
      var icon = a.status === 'ok' ? '✓' : a.status === 'fail' ? '✕' : '<span class="spinner small"></span>';
      return '<div class="p-step ' + (a.status === 'ok' ? 'ok' : a.status === 'fail' ? 'fail' : '') + '"><span class="p-step-ic">' + icon + '</span><span>' + esc(a.name) + '</span><small>' + esc(a.note || '') + '</small></div>';
    }).join('');
  }
  function finishFindingOk(srcObj) {
    P.finding = false;
    $('p-finding').hidden = true;
    loadSource(srcObj);
  }
  function finishFindingDemo(reason) {
    P.finding = false;
    $('p-finding').hidden = true;
    showPlayerError(reason);
  }
  function cancelFinding(silent) {
    P.findAbort = true;
    P.finding = false;
    var el = $('p-finding'); if (el) el.hidden = true;
    if (P.findJobId) {
      fetch('/backend/api/job/' + encodeURIComponent(P.findJobId) + '/cancel', { method: 'POST' }).catch(function () {});
      P.findJobId = '';
    }
    (P.attempts || []).forEach(function (a) {
      if (a.jobId) { try { fetch('/backend/api/job/' + encodeURIComponent(a.jobId) + '/cancel', { method: 'POST' }).catch(function () {}); } catch (e) {} a.jobId = ''; }
    });
    if (!silent && P.open) showPlayerError('Stream search cancelled.');
  }
  function showBuffer(text) {
    var b = $('p-buffer');
    b.hidden = false;
    $('p-buffer-text').textContent = text || 'Loading…';
  }
  function hideBuffer() { $('p-buffer').hidden = true; }

  /* ---------- loading a source into the video ---------- */
  function pinLevelAndAudio(hlsInst, srcObj) {
    try { window.__mfPinCalls = (window.__mfPinCalls || 0) + 1; window.__mfPinWant = srcObj && srcObj.wantHeight; } catch (e) {}
    try { window.__mfPin = { want: srcObj && srcObj.wantHeight, levels: (hlsInst.levels || []).map(function (l) { return l.height; }), cur: hlsInst.currentLevel, auto: hlsInst.autoLevelEnabled }; } catch (e) { try { window.__mfPinErr = 'dbg:' + e.message; } catch (e2) {} }
    try {
      if (srcObj && srcObj.wantHeight && hlsInst.levels && hlsInst.levels.length) {
        var bestIdx = -1, bestDiff = Infinity;
        hlsInst.levels.forEach(function (lv, i) {
          var d = Math.abs((lv.height || 0) - srcObj.wantHeight);
          if (d < bestDiff) { bestDiff = d; bestIdx = i; }
        });
        if (bestIdx >= 0) {

          hlsInst.currentLevel = bestIdx;
          P._pinnedLevel = true;
          P.qualityLabel = hlsInst.levels[bestIdx].height ? hlsInst.levels[bestIdx].height + 'p' : 'Auto';
        }
      }
    } catch (e) { try { window.__mfPinErr = 'level:' + e.message; } catch (e2) {} }
    try {
      if (hlsInst.audioTracks && hlsInst.audioTracks.length) {
        var tracks = hlsInst.audioTracks, pick = -1;
        var prefLang = String(S.audioLangPref || '').toLowerCase();
        if (prefLang && prefLang !== 'en') {
          for (var pi = 0; pi < tracks.length; pi++) {
            var plg = String(tracks[pi].lang || tracks[pi].name || '').toLowerCase();
            if (plg.indexOf(prefLang) === 0 || plg.indexOf(prefLang) >= 0) { pick = pi; break; }
          }
        }
        if (pick < 0 && P.audio === 'dub') {
          for (var i = 0; i < tracks.length; i++) {
            var lg = String(tracks[i].lang || tracks[i].name || '').toLowerCase();
            if (lg.indexOf('en') === 0 || lg.indexOf('english') >= 0) { pick = i; break; }
          }
        }
        if (pick < 0) {
          for (var j = 0; j < tracks.length; j++) { if (tracks[j].default) { pick = j; break; } }
        }
        if (pick < 0) pick = 0;
        if (pick >= 0 && hlsInst.audioTrack !== pick) hlsInst.audioTrack = pick;
        P._audioAutoDone = true;
        if (pick >= 0) {
          var pickedName = tracks[pick].name || tracks[pick].lang || tracks[pick].language || 'default';
          setTimeout(function () { toast('Audio: ' + pickedName); }, 600);
        }
      }
    } catch (e) { try { window.__mfPinErr = 'audio:' + e.message; } catch (e2) {} }
  }
  function stepDownLevel(hlsInst) {
    try {
      if (hlsInst.levels && hlsInst.levels.length && hlsInst.currentLevel > 0) {

        hlsInst.currentLevel = hlsInst.currentLevel - 1;
        P._pinnedLevel = true;
        return true;
      }
    } catch (e) {}
    return false;
  }
  function nativeHlsAvailable() {
    try {
      if (!video.canPlayType('application/vnd.apple.mpegurl')) return false;
      var ua = navigator.userAgent || '';
      /* Desktop/Android Chrome reports 'maybe' for HLS but has no native
         HLS pipeline; only Safari (incl. iOS) genuinely plays it natively. */
      return /safari/i.test(ua) && !/chrome|chromium|crios|android/i.test(ua);
    } catch (e) { return false; }
  }
  function loadSource(srcObj) {
    if (!srcObj) return;
    P.src = srcObj;
    P.currentSrcObj = srcObj;
    P.chapters = []; P.segments = [];
    renderSegments();
    $('p-source-badge').hidden = !srcObj.quality;
    $('p-source-badge').textContent = srcObj.quality || 'Stream';
    clearTracks();
    video.muted = false;
    try { video.playbackRate = S.defaultSpeed || 1; } catch (e) {}
    P._audioAutoDone = false;
    P._pinnedLevel = false;
    if (P.hls) { try { P.hls.destroy(); } catch (e) {} P.hls = null; }
    try { video.removeAttribute('src'); video.load(); } catch (e) {}
    showBuffer('Buffering…');
    clearNext(); $('p-endscreen').hidden = true;
    P.resumePos = 0;
    if (S.rememberPos) {
      var rec = (state.continue || []).find(function (c) { return String(c.item.id) === String(P.item.id) && c.ep === P.ep; });
      if (rec && rec.pos > 8) P.resumePos = rec.pos;
    }
    if (srcObj.kind === 'hls' && window.Hls && Hls.isSupported()) {
      var hls = new Hls({
        enableWorker: true, capLevelToPlayerSize: false,
        maxBufferLength: 45, backBufferLength: 90,
        /* When the report already gave us subtitle tracks we attach them
           ourselves; letting hls.js also fetch every master subtitle
           rendition (30+ playlists) floods the proxy at startup. */
        enableWebVTT: !(P.subs && P.subs.length)
      });
      P.hls = hls;
      hls.loadSource(srcObj.url);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, function () {
        P.qualityLabel = 'Auto';
        pinLevelAndAudio(hls, srcObj);
        if (!srcObj.wantHeight && S.dataSaver && hls.levels && hls.levels.length > 1) {
          try { hls.currentLevel = Math.min(1, hls.levels.length - 1); } catch (e) {}
        }
        addTracksFor(srcObj);
        maybeSeekResume();
        video.play().catch(function (err) {
          if (err && err.name === 'NotAllowedError') { P._autoplayBlocked = true; hideBuffer(); showUI(); toast('Tap play to start playback'); }
        });
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, function () {
        if (!P._audioAutoDone) pinLevelAndAudio(hls, srcObj);
      });
      hls.on(Hls.Events.ERROR, function (evt, data) {
        if (!data) return;
        if (!data.fatal) {
          var det = data.details || '';
          if (det === 'fragParsingError') {
            /* genuinely unreadable segment (dud/placeholder): step down
               (never unpin to auto — ABR would ramp back up into it) and skip past it */
            stepDownLevel(hls);
            var now = Date.now();
            if (now - (P.lastFragSkipAt || 0) > 1500) {
              P.lastFragSkipAt = now;
              try {
                var end = (video.buffered && video.buffered.length) ? video.buffered.end(video.buffered.length - 1) : 0;
                var target = Math.max(end + 0.05, (video.currentTime || 0) + ((data.frag && data.frag.duration) || 5));
                if (isFinite(video.duration) && video.duration > 0) target = Math.min(target, Math.max(0, video.duration - 0.1));
                if (target > (video.currentTime || 0)) video.currentTime = target;
              } catch (e) {}
            }
          } else if (det === 'bufferStalledError' || det === 'bufferNudgeOnStall') {
            /* slow delivery, not a dud segment: never seek-skip (that reads
               as jump-30s-show-one-frame). Step the pinned level down and
               nudge the loader instead — unpinning lets ABR ramp back up
               into the same stalls. */
            stepDownLevel(hls);
            var now2 = Date.now();
            if (now2 - (P._lastStallLoadAt || 0) > 3000) {
              P._lastStallLoadAt = now2;
              try { hls.startLoad(); } catch (e) {}
            }
          }
          return;
        }
        if (!P.open) return;
        if (video && !video.paused && video.currentTime > 0.5) {
          try {
            if (data.type === 'networkError') { hls.startLoad(); return; }
            if (data.type === 'mediaError') { hls.recoverMediaError(); return; }
          } catch (e) {}
        }
        if (tryFailoverSource()) return;
        showPlayerError('That server’s stream failed. Try another server.');
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, function (evt, data) {
        var lv = hls.levels && hls.levels[data.level];
        if (lv) P.qualityLabel = lv.height ? lv.height + 'p' : 'Auto';
        updateQualitySheetValue();
      });
    } else if (srcObj.kind === 'hls' && !nativeHlsAvailable()) {
      /* Neither MSE (Hls.js) nor native HLS: happens on desktop browsers
         served over a non-localhost HTTP origin, where MSE is blocked. */
      showPlayerError('This browser can’t play HLS over an insecure (non-localhost) connection. Open the app through 127.0.0.1 on the same device, or in Chrome/Edge add this address at chrome://flags/#unsafely-treat-insecure-origin-as-secure and relaunch the browser.');
      return;
    } else {
      video.src = srcObj.url;
      video.addEventListener('loadedmetadata', function resumeOnce() {
        video.removeEventListener('loadedmetadata', resumeOnce);
        addTracksFor(srcObj);
        maybeSeekResume();
      });
      video.play().catch(function (err) {
          if (err && err.name === 'NotAllowedError') { P._autoplayBlocked = true; hideBuffer(); showUI(); toast('Tap play to start playback'); }
        });
    }
    fetchSegments();
    updatePlayIcons();
  }
  function maybeSeekResume() {
    if (S.defaultSpeed && Math.abs(video.playbackRate - S.defaultSpeed) > 0.01) video.playbackRate = S.defaultSpeed;
    if (P.resumePos > 8 && isFinite(video.duration) && P.resumePos < video.duration * 0.94) {
      try { video.currentTime = P.resumePos; } catch (e) {}
      toast('Resumed at ' + fmt(P.resumePos));
    }
    P.resumePos = 0;
  }
  function clearTracks() {
    Array.prototype.slice.call(video.querySelectorAll('track')).forEach(function (t) { t.remove(); });
    P.subs = P.subs && P.currentSrcObj && !P.currentSrcObj.isDemo ? P.subs : [];
    if (video.textTracks) Array.prototype.forEach.call(video.textTracks, function (t) { t.mode = 'disabled'; });
  }
  function srtToVtt(srt) {
  var vtt = String(srt || '').replace(/\r\n/g, '\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return 'WEBVTT\n\n' + vtt;
}
function addTracksFor(srcObj) {
  clearTracks();
  function chooseDefault() {
    setTimeout(function () {
      if (!video.textTracks || !video.textTracks.length) return;
      var chosen = null;
      Array.prototype.forEach.call(video.textTracks, function (tr) {
        tr.mode = 'disabled';
        if (!chosen && S.subLang !== 'off') {
          if (S.subLang === 'any') chosen = tr;
          else if ((tr.language || '').indexOf(S.subLang) === 0 || (tr.label || '').toLowerCase().indexOf(S.subLang) >= 0) chosen = tr;
        }
      });
      if (!chosen && video.textTracks[0] && S.subLang !== 'off') chosen = video.textTracks[0];
      if (chosen) chosen.mode = 'showing';
      applySubPrefs();
      updateCCBtn();
    }, 60);
  }
  function makeTrack(label, lang, url, isDefault) {
    var tr = document.createElement('track');
    tr.kind = 'subtitles';
    tr.label = label;
    tr.srclang = lang || 'en';
    tr.src = url;
    if (isDefault) tr.default = true;
    video.appendChild(tr);
    return tr;
  }
  if (srcObj.isLocal && srcObj.subtitlePath) {
    var subUrl = '/backend/media/' + srcObj.subtitlePath;
    if (/\.srt($|\?)/i.test(srcObj.subtitlePath) && S.subLang !== 'off') {
      fetch(subUrl).then(function (r) { return r.text(); }).then(function (txt) {
        var u = URL.createObjectURL(new Blob([srtToVtt(txt)], { type: 'text/vtt' }));
        makeTrack('Local subtitles', 'en', u, true);
        chooseDefault();
      }).catch(function () { chooseDefault(); });
    } else {
      makeTrack('Local subtitles', 'en', subUrl, S.subLang !== 'off');
      chooseDefault();
    }
    return;
  }
  var list = (P.subs || []).map(function (s) {
    var u = s.url || '';
    var proxied = /^https?:/i.test(u)
      ? (srcObj.ctxId ? '/backend/pr/' + srcObj.ctxId + '/' + encodeURIComponent(u) + '/' : '/backend/api/proxy?url=' + encodeURIComponent(u))
      : '/backend' + (u && u[0] === '/' ? u : '/' + u);
    return { label: s.label || s.lang || s.language || 'Subtitles', lang: (s.lang || 'en').slice(0, 5), url: proxied };
  }).filter(function (s) { return s.url; });
  list.forEach(function (s, i) { makeTrack(s.label, s.lang, s.url, i === 0 && S.subLang !== 'off'); });
  chooseDefault();
}

  function fetchSegments() {
    var id = P.item && P.item.id;
    if (!/^\d+$/.test(String(id || ''))) return;
    var url = 'https://api.aniskip.com/v1/skip-times/' + id + '/' + P.ep + '?types[]=op&types[]=ed&episode_length=';
    fetch(url).then(function (r) { return r.json(); }).then(function (d) {
      var results = (d && d.results) || [];
      P.segments = results.map(function (r) {
        return { type: r.skipType === 'op' ? 'intro' : (r.skipType === 'ed' ? 'outro' : 'recap'), start: +(r.interval && r.interval.startTime || 0), end: +(r.interval && r.interval.endTime || 0) };
      }).filter(function (s) { return s.end > s.start; });
      P.chapters = P.segments.map(function (s) { return { t: Math.floor(s.start), label: s.type === 'intro' ? 'Opening' : s.type === 'outro' ? 'Ending' : 'Recap' }; })
        .concat([{ t: 0, label: 'Start' }]).sort(function (a, b) { return a.t - b.t; });
      renderSegments();
    }).catch(function () {});
  }
  function renderSegments() {
    var box = $('p-segments'); if (!box) return;
    var d = video && video.duration;
    box.innerHTML = '';
    if (!d || !isFinite(d)) return;
    (P.segments || []).forEach(function (s) {
      var i = document.createElement('i');
      i.className = 'seg-' + s.type;
      i.style.left = (s.start / d * 100) + '%';
      box.appendChild(i);
    });
  }
  function showPlayerError(msg) {
    if (video && !video.paused && video.currentTime > 0.5) { $('p-error').hidden = true; return; }
    hideBuffer();
    $('p-error-msg').textContent = msg || 'This stream won’t play.';
    $('p-error').hidden = false;
  }

  /* ---------- progress ---------- */
  function saveProgress(force) {
    if (!video || !P.item || !video.duration || !isFinite(video.duration)) {
      /* still record watched completion on ended */
      if (force && video && P.item && video.ended) recordProgress(P.item, P.ep, 1, 1);
      return;
    }
    recordProgress(P.item, P.ep, video.currentTime, video.duration);
  }
  /* ---------- UI show/hide ---------- */
  function showUI() {
    if (!P.open) return;
    playerEl.classList.add('show-ui');
    clearTimeout(P.idleTimer);
    if (!video.paused && !video.ended) {
      P.idleTimer = setTimeout(function () {
        if (P.locked) return;
        if (sheetOpen()) return;
        playerEl.classList.remove('show-ui');
        if (document.body) document.body.style.cursor = 'none';
      }, 2900);
    }
    document.body.style.cursor = '';
  }
  function hideUI() { playerEl.classList.remove('show-ui'); }
  function toggleUI() {
    if (playerEl.classList.contains('show-ui')) hideUI(); else showUI();
  }
  document.addEventListener('mousemove', function () { if (P.open) showUI(); });
  document.addEventListener('mouseleave', function () { if (P.open) hideUI(); });

  /* play icons */
  function updatePlayIcons() {
    if (!video) return;
    var paused = video.paused;
    $('p-pp-icon').innerHTML = paused ? '<path d="M8 5v14l11-7z"/>' : '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>';
    var sm = $('p-pp-icon-sm');
    if (sm) sm.innerHTML = paused ? '<path d="M8 5v14l11-7z"/>' : '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>';
    updateSpeedBtn();
  }
  function updateSpeedBtn() {
    var b = $('p-speed-btn');
    if (b) b.textContent = (Math.round((video.playbackRate || 1) * 100) / 100) + '×';
  }
  window.applySubPrefs = function () {
    if (!video) return;
    video.classList.remove('sub-sz-s', 'sub-sz-m', 'sub-sz-l', 'sub-dbg-solid', 'sub-dbg-trans', 'sub-dbg-none', 'sub-col-yellow', 'sub-col-cyan');
    video.classList.add('sub-sz-' + (S.subSize || 'm'));
    video.classList.add('sub-dbg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid'));
    if (S.subColor === '#ffe45e') video.classList.add('sub-col-yellow');
    if (S.subColor === '#7de8ff') video.classList.add('sub-col-cyan');
  };

  /* ---------- taps on the video surface ----------
     Swipe volume/brightness/scrub and long-press speed were removed on
     request; only taps remain (single = toggle chrome, double-tap sides
     = seek ±10s). Drags on the surface do nothing. */
  function bindGestures() {
    video = $('mv'); playerEl = $('player');
    var startX = 0, startY = 0, startT = 0, moved = false;
    var lastTap = 0, lastTapX = 0, singleTimer = null, shownAtDown = false;
    video.addEventListener('pointerdown', function (e) {
      if (!P.open) return;
      shownAtDown = playerEl.classList.contains('show-ui');
      showUI();
      startX = e.clientX; startY = e.clientY; startT = Date.now();
      moved = false;
    });
    video.addEventListener('pointermove', function (e) {
      if (startT === 0) return;
      if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > 14) moved = true;
    });
    function endGesture(e) {
      var dur = Date.now() - startT;
      startT = 0;
      if (moved) return;
      if (dur > 500) return;
      /* tap */
      if (P.locked) {
        var u = $('p-unlock');
        u.hidden = false;
        clearTimeout(u._t); u._t = setTimeout(function () { u.hidden = true; }, 1800);
        return;
      }
      var now = Date.now();
      var side = startX < innerWidth * 0.34 ? 'l' : (startX > innerWidth * 0.66 ? 'r' : 'c');
      if (now - lastTap < 270 && side !== 'c' && Math.abs(startX - lastTapX) < innerWidth * 0.4) {
        clearTimeout(singleTimer);
        lastTap = 0;
        if (side === 'l') { seekBy(-10); flashSide('l', '‹‹ 10s'); }
        else { seekBy(10); flashSide('r', '10s ››'); }
        showUI();
        return;
      }
      lastTap = now; lastTapX = startX;
      clearTimeout(singleTimer);
      singleTimer = setTimeout(function () {
        /* Paused at the very start (autoplay was rejected): tap = play. */
        if (video && video.paused && (video.currentTime || 0) < 1 && video.readyState >= 1) { togglePlay(); return; }
        if (shownAtDown) hideUI(); else showUI();
      }, 190);
    }
    video.addEventListener('pointerup', endGesture);
    video.addEventListener('pointercancel', function () { startT = 0; moved = false; });
  }
  function flashSide(side, txt) {
    var old = playerEl.querySelector('.p-flash.' + side);
    if (old) old.remove();
    var el = document.createElement('div');
    el.className = 'p-flash ' + side;
    el.textContent = txt;
    playerEl.appendChild(el);
    void el.offsetWidth;
    el.classList.add('go');
    setTimeout(function () { el.remove(); }, 480);
  }
  function seekBy(delta) {
    if (!isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, (video.currentTime || 0) + delta));
    showUI();
  }

  /* ---------- scrubber ---------- */
  function scrubPct() {
    if (!isFinite(video.duration) || !video.duration) return 0;
    return video.currentTime / video.duration * 100;
  }
  function renderScrub() {
    if (!video || !isFinite(video.duration) || !video.duration) return;
    var pct = scrubPct();
    $('p-played').style.width = pct + '%';
    $('p-scrub-thumb').style.left = pct + '%';
    $('p-time').textContent = P.showRemaining
      ? '-' + fmt(Math.max(0, video.duration - video.currentTime)) + ' / ' + fmt(video.duration)
      : fmt(video.currentTime) + ' / ' + fmt(video.duration);
    try {
      if (video.buffered.length) {
        var be = video.buffered.end(video.buffered.length - 1);
        $('p-buffered').style.width = Math.min(100, be / video.duration * 100) + '%';
      }
    } catch (e) {}
    /* chapter label */
    var lbl = '';
    (P.chapters || []).forEach(function (c) { if (video.currentTime >= c.t) lbl = c.label; });
    $('p-chapter-label').textContent = lbl;
    /* skip segment buttons */
    var inIntro = P.segments.some(function (s) { return s.type === 'intro' && video.currentTime >= s.start && video.currentTime < s.end; });
    var inOutro = P.segments.some(function (s) { return s.type === 'outro' && video.currentTime >= s.start && video.currentTime < s.end; });
    var segKeyI = 'intro' + P.ep, segKeyO = 'outro' + P.ep;
    $('p-skip-intro').hidden = !(inIntro && !P.dismissedSeg[segKeyI]);
    $('p-skip-outro').hidden = !(inOutro && !P.dismissedSeg[segKeyO]);
  }
  function attachScrubPreview() {
    var pv = $('p-scrub-preview');
    if (!pv || !P.currentSrcObj || !P.currentSrcObj.url) return null;
    if (pv.dataset.src === P.currentSrcObj.url) return pv;
    pv.dataset.src = P.currentSrcObj.url;
    pv.muted = true;
    try { pv.volume = 0; } catch (e) {}
    if (P.previewHls) { try { P.previewHls.destroy(); } catch (e) {} P.previewHls = null; }
    try { pv.removeAttribute('src'); } catch (e) {}
    if (P.currentSrcObj.kind === 'hls' && window.Hls && Hls.isSupported()) {
      try {
        var h = new Hls({ enableWorker: true });
        P.previewHls = h;
        h.on(Hls.Events.ERROR, function () {});
        h.loadSource(P.currentSrcObj.url);
        h.attachMedia(pv);
      } catch (e) { pv.src = P.currentSrcObj.url; }
    } else {
      pv.src = P.currentSrcObj.url;
    }
    return pv;
  }
  function detachScrubPreview() {
    if (P.previewHls) { try { P.previewHls.destroy(); } catch (e) {} P.previewHls = null; }
    var pv = $('p-scrub-preview');
    if (pv) { delete pv.dataset.src; try { pv.removeAttribute('src'); pv.load(); } catch (e) {} pv.hidden = true; }
  }
  function previewScrub(t) {
    if (!isFinite(video.duration) || !video.duration) return;
    var pct = t / video.duration * 100;
    $('p-played').style.width = pct + '%';
    $('p-scrub-thumb').style.left = pct + '%';
    var wrap = $('p-scrub-wrap');
    var tip = $('p-scrub-tip');
    var r = $('p-scrub').getBoundingClientRect();
    var x = r.left + t / video.duration * r.width - wrap.getBoundingClientRect().left;
    tip.style.left = x + 'px';
    tip.textContent = fmt(t) + ' · -' + fmt(Math.max(0, video.duration - t));
    tip.hidden = false;
    wrap.classList.add('scrubbing');
    /* frame preview: seek the muted preview video to the target time */
    var pv = attachScrubPreview();
    if (pv) {
      var wr = wrap.getBoundingClientRect();
      pv.style.left = Math.max(88, Math.min(wr.width - 88, x)) + 'px';
      pv.hidden = false;
      try {
        if (Math.abs((pv.currentTime || 0) - t) > 0.35 || pv.readyState < 2) pv.currentTime = t;
      } catch (e) {}
    }
  }
  function clearPreview() {
    $('p-scrub-tip').hidden = true;
    var pv = $('p-scrub-preview');
    if (pv) pv.hidden = true;
    $('p-scrub-wrap').classList.remove('scrubbing');
    renderScrub();
  }
  function bindScrubber() {
    var wrap = $('p-scrub-wrap');
    var scrubbing = false;
    function posTime(e) {
      var r = $('p-scrub').getBoundingClientRect();
      var f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      return { frac: f, t: f * (video.duration || 0) };
    }
    wrap.addEventListener('pointerdown', function (e) {
      if (!isFinite(video.duration)) return;
      scrubbing = true;
      wrap.setPointerCapture(e.pointerId);
      showUI();
      previewScrub(posTime(e).t);
      e.preventDefault();
    });
    wrap.addEventListener('pointermove', function (e) {
      if (scrubbing) previewScrub(posTime(e).t);
      else if (e.pointerType === 'mouse' && isFinite(video.duration)) previewScrub(posTime(e).t);
    });
    function end(e) {
      if (!scrubbing) { clearPreview(); return; }
      scrubbing = false;
      if (isFinite(video.duration)) video.currentTime = posTime(e).t;
      clearPreview();
      showUI();
    }
    wrap.addEventListener('pointerup', end);
    wrap.addEventListener('pointercancel', function () { scrubbing = false; clearPreview(); });
    wrap.addEventListener('pointerleave', function () { if (!scrubbing) clearPreview(); });
  }

  /* ---------- controls wiring ---------- */
  function togglePlay() {
    if (!video) return;
    if (video.paused || video.ended) video.play().catch(function () {});
    else video.pause();
    updatePlayIcons();
    showUI();
  }
  function setLocked(v) {
    P.locked = v;
    playerEl.classList.toggle('locked', v);
    $('p-unlock').hidden = !v;
    if (!v) showUI();
  }
  function setOrient(mode, silent) {
    P.orient = mode;
    playerEl.classList.remove('force-land', 'force-port');
    if (mode === 'landscape') playerEl.classList.add('force-land');
    if (mode === 'portrait') playerEl.classList.add('force-port');
    if (!silent) {
      toast('Orientation: ' + (mode === 'auto' ? 'Auto' : mode));
      if (mode === 'landscape' && playerEl.requestFullscreen) {
        playerEl.requestFullscreen().then(function () {
          if (screen.orientation && screen.orientation.lock) return screen.orientation.lock('landscape').catch(function () {});
        }).catch(function () {});
      }
    }
  }
  function updateVolIcon() {
    var b = $('p-vol-btn');
    var lvl = video.muted || video.volume === 0 ? 0 : (video.volume < 0.5 ? 1 : 2);
    var paths = lvl === 0
      ? '<path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M16 9l6 6M22 9l-6 6"/>'
      : lvl === 1
        ? '<path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>'
        : '<path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.5 9.5 0 0 1 0 13"/>';
    b.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
  }
  function bindControls() {
    on('p-back', 'click', function () { closePlayer(); });
    on('p-playpause', 'click', function (e) { e.stopPropagation(); togglePlay(); });
    on('p-playpause-sm', 'click', function (e) { e.stopPropagation(); togglePlay(); });
    on('p-time', 'click', function (e) {
      e.stopPropagation();
      P.showRemaining = !P.showRemaining;
      renderScrub();
      showUI();
    });
    on('p-speed-btn', 'click', function (e) {
      e.stopPropagation();
      if (!video) return;
      var speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
      var cur = video.playbackRate || 1;
      var idx = speeds.findIndex(function (s) { return Math.abs(s - cur) < 0.03; });
      video.playbackRate = speeds[(idx + 1) % speeds.length] || 1;
      updateSpeedBtn();
      toast('Speed ' + video.playbackRate + '×');
      showUI();
    });
    on('p-rw', 'click', function (e) { e.stopPropagation(); seekBy(-10); flashSide('l', '‹‹ 10s'); });
    on('p-ff', 'click', function (e) { e.stopPropagation(); seekBy(10); flashSide('r', '10s ››'); });
    on('p-prev-ep', 'click', function () {
      if (P.localList) { if (P.localIdx > 0) playLocalAt(P.localIdx - 1); else toast('This is the first episode'); return; }
      if (P.ep > 1) playItem(P.item, P.ep - 1, P.audio);
      else toast('This is the first episode');
    });
    on('p-next-ep', 'click', function () {
      if (P.localList) { if (P.localIdx < P.localList.length - 1) playLocalAt(P.localIdx + 1); else toast('No next episode yet'); return; }
      var tot = epTotalOf(P.item);
      if (P.ep < tot) playItem(P.item, P.ep + 1, P.audio);
      else toast('No next episode yet');
    });

    on('p-settings-btn', 'click', function () { openPlayerSettings(); });
    on('p-chapters-btn', 'click', function () { openChaptersSheet(); });
    (function bindCC() {
      var ccBtn = $('p-cc');
      if (!ccBtn) return;
      var ccTimer = null, ccLong = false;
      ccBtn.addEventListener('click', function () {
        if (ccLong) { ccLong = false; return; }
        playerSheetAction('subs');
      });
      ccBtn.addEventListener('pointerdown', function () {
        ccLong = false;
        clearTimeout(ccTimer);
        ccTimer = setTimeout(function () { ccLong = true; toggleSubsQuick(); }, 550);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) {
        ccBtn.addEventListener(ev, function () { clearTimeout(ccTimer); });
      });
    })();
    on('p-sleep-btn', 'click', function () { openSleepSheet(); });
    on('p-lock', 'click', function () { setLocked(true); vibrate(15); toast('Controls locked — tap the padlock to unlock'); });
    on('p-unlock', 'click', function () { setLocked(false); });
    on('p-rotate', 'click', function () {
      var order = ['auto', 'landscape', 'portrait'];
      setOrient(order[(order.indexOf(P.orient) + 1) % order.length]);
    });
    on('p-pip', 'click', async function () {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (document.pictureInPictureEnabled && video.requestPictureInPicture) await video.requestPictureInPicture();
        else toast('Picture-in-picture isn’t supported here');
      } catch (e) { toast('Picture-in-picture isn’t supported here'); }
    });
    on('p-fullscreen', 'click', function () {
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
      else if (playerEl.requestFullscreen) playerEl.requestFullscreen().catch(function () { if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); });
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    });
    on('p-vol-btn', 'click', function () {
      video.muted = !video.muted;
      if (!video.muted && video.volume === 0) video.volume = 0.75;
      $('p-vol-slider').value = video.volume;
      updateVolIcon();
    });
    on('p-vol-slider', 'input', function (e) {
      video.volume = Number(e.target.value);
      video.muted = video.volume === 0;
      updateVolIcon();
    });
    on('p-skip-intro', 'click', function () {
      var s = P.segments.find(function (x) { return x.type === 'intro' && video.currentTime >= x.start && video.currentTime < x.end; });
      if (s) video.currentTime = s.end;
      P.dismissedSeg['intro' + P.ep] = true;
      $('p-skip-intro').hidden = true;
    });
    on('p-skip-outro', 'click', function () {
      var tot = epTotalOf(P.item);
      if (P.ep < tot) playItem(P.item, P.ep + 1, P.audio);
      else { P.dismissedSeg['outro' + P.ep] = true; $('p-skip-outro').hidden = true; }
    });
    on('p-finding-cancel', 'click', function () { cancelFinding(false); });

    on('p-error-retry', 'click', function () { $('p-error').hidden = true; P.triedSites = []; resolveStream(false); });
    on('p-error-others', 'click', function () { $('p-error').hidden = true; resolveStream(true); });

    on('p-nextcard-play', 'click', function () { playNextEpisode(); });
    on('p-nextcard-cancel', 'click', function () { clearNext(); $('p-nextcard').hidden = true; $('p-endscreen').hidden = false; showEndscreen(false); });
    on('p-replay', 'click', function () { $('p-endscreen').hidden = true; video.currentTime = 0; video.play().catch(function () {}); });
    on('p-play-next-ep', 'click', function () { playNextEpisode(); });
    on('p-endscreen-back', 'click', function () { closePlayer(); });
    document.addEventListener('visibilitychange', function () {
      if (!P.open) return;
      if (document.hidden) {
        saveProgress(true);
        if (S.miniPlayer !== false && !video.paused && document.pictureInPictureEnabled && !document.pictureInPictureElement) {
          video.requestPictureInPicture().catch(function () {});
        }
      } else showUI();
    });
    window.addEventListener('pagehide', function () { if (P.open) saveProgress(true); });
    document.addEventListener('keydown', playerKeys);
  }
  function playerKeys(e) {
    if (!P.open) return;
    var tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    if (sheetOpen()) { if (e.key === 'Escape') closeSheet(); return; }
    var k = e.key.toLowerCase();
    if (e.key === 'Escape') { closePlayer(); return; }
    if (e.key === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
    else if (k === 'j') seekBy(-10);
    else if (k === 'l') seekBy(10);
    else if (e.key === 'ArrowLeft') seekBy(-5);
    else if (e.key === 'ArrowRight') seekBy(5);
    else if (e.key === 'ArrowUp') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); video.muted = false; $('p-vol-slider').value = video.volume; updateVolIcon(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); video.muted = video.volume === 0; $('p-vol-slider').value = video.volume; updateVolIcon(); }
    else if (k === 'm') { video.muted = !video.muted; updateVolIcon(); }
    else if (k === 'f') $('p-fullscreen').click();
    else if (k === 's') { if (!$('p-skip-intro').hidden) $('p-skip-intro').click(); else if (!$('p-skip-outro').hidden) $('p-skip-outro').click(); }
    else if (k === '[' || k === ']') {
      var speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
      var i = speeds.indexOf(video.playbackRate);
      if (i < 0) i = 3;
      var ni = Math.max(0, Math.min(speeds.length - 1, i + (k === ']' ? 1 : -1)));
      video.playbackRate = speeds[ni];
      toast('Speed ' + speeds[ni] + '×');
      showUI();
    }
    else if (k === 'i') $('p-pip').click();
  }
  function clearNext() {
    if (P.nextTimer) { clearInterval(P.nextTimer); P.nextTimer = null; }
    P.nextCountdown = 0;
  }
  function playNextEpisode() {
    clearNext();
    $('p-nextcard').hidden = true;
    $('p-endscreen').hidden = true;
    if (P.localList) {
      if (P.localIdx < P.localList.length - 1) playLocalAt(P.localIdx + 1);
      else toast('No next episode yet');
      return;
    }
    var tot = epTotalOf(P.item);
    if (P.ep < tot) playItem(P.item, P.ep + 1, P.audio);
    else toast('No next episode yet');
  }
  function showEndscreen(autoplay) {
    var tot = epTotalOf(P.item);
    $('p-endscreen-title').textContent = P.ep < tot ? 'Episode ' + P.ep + ' finished' : 'You finished “' + P.item.title + '”';
    $('p-play-next-ep').hidden = !(P.ep < tot);
    $('p-endscreen').hidden = false;
    updatePlayIcons();
  }
  function startNextCountdown() {
    clearNext();
    $('p-nextcard-img').src = P.item.cover || '';
    $('p-nextcard-title').textContent = 'Episode ' + (P.ep + 1);
    $('p-nextcard').hidden = false;
    P.nextCountdown = S.autoplayCountdown || 8;
    var ring = $('p-nextcard-ring');
    var total = P.nextCountdown;
    function tick() {
      $('p-nextcard-count').textContent = P.nextCountdown;
      if (ring) ring.style.strokeDashoffset = (97.4 * (1 - P.nextCountdown / total)).toFixed(1);
      if (P.nextCountdown <= 0) { playNextEpisode(); return; }
      P.nextCountdown--;
    }
    tick();
    P.nextTimer = setInterval(tick, 1000);
  }

  /* ---------- video events ---------- */
  function bindVideoEvents() {
    video.addEventListener('loadedmetadata', function () {
      renderSegments();
      renderScrub();
      updateQualitySheetValue();
    });
    video.addEventListener('timeupdate', function () {
      renderScrub();
      var now = Date.now();
      if (now - P.lastSaveAt > 4000) { P.lastSaveAt = now; saveProgress(false); }
      if (P.sleepMode === 'episode-end') { /* handled on ended */ }
    });
    video.addEventListener('play', function () { updatePlayIcons(); showUI(); hideBuffer(); });
    video.addEventListener('pause', function () { updatePlayIcons(); saveProgress(true); showUI(); clearTimeout(P.idleTimer); });
    video.addEventListener('waiting', function () { if (P.open) showBuffer('Buffering…'); });
    video.addEventListener('playing', function () { P._autoplayBlocked = false; hideBuffer(); showUI(); kickPrefetch(); kickBgServers(); });
    video.addEventListener('canplay', function () { hideBuffer(); });
    video.addEventListener('volumechange', updateVolIcon);
    video.addEventListener('ratechange', function () {
      if (!P.holding) updateSpeedSheetValue();
    });
    video.addEventListener('error', function () {
      var err = video.error;
      if (!err || !P.open || P.finding) return;
      if (video && !video.paused && video.currentTime > 0.5) return;
      if (!video.src && !P.hls) return;
      else if (err.code === 4 && !video.currentSrc) return;
      else if (tryFailoverSource()) { /* switched to a background-resolved source */ }
      else showPlayerError('The video file could not be loaded. Try another server.');
    });
    video.addEventListener('ended', function () {
      saveProgress(true);
      recordProgress(P.item, P.ep, video.duration || 1, video.duration || 1);
      if (P.sleepMode === 'episode-end') {
        P.sleepMode = 'off'; updateSleepBadge();
        showEndscreen(false);
        toast('Sleep timer ended');
        return;
      }
      var tot = epTotalOf(P.item);
      if (S.autoplayNext && P.ep < tot) startNextCountdown();
      else showEndscreen(false);
      pushNotif('Episode finished', P.item.title + ' — Episode ' + P.ep + ' watched.', P.item);
    });
  }

  /* ---------- player sheets ---------- */
  function sheetRow(act, icon, title, sub, val, checked) {
    return '<button type="button" class="sheet-row ripple" data-ps="' + act + '">' +
      (icon ? '<span class="sr-icon">' + icon + '</span>' : '') +
      '<span class="sr-txt"><b>' + esc(title) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span>' +
      (val != null ? '<span class="sr-val">' + esc(val) + '</span>' : '') +
      (checked ? '<span class="sheet-check">✓</span>' : '') + '</button>';
  }
  function subTracksList() {
    var out = [{ label: 'Off', sub: 'Turn subtitles off', lang: '' }];
    if (video.textTracks) {
      Array.prototype.forEach.call(video.textTracks, function (t) {
        out.push({ label: t.label || t.language || 'Subtitles', sub: t.language || '', lang: t.language || '', track: t, on: t.mode === 'showing' });
      });
    }
    return out;
  }
  function currentSubLabel() {
    if (!video.textTracks) return 'Off';
    var cur = 'Off';
    Array.prototype.forEach.call(video.textTracks, function (t) { if (t.mode === 'showing') cur = t.label || t.language || 'On'; });
    return cur;
  }
  function sleepLabel() {
    if (P.sleepMode === 'off') return 'Off';
    if (P.sleepMode === 'episode-end') return 'End of episode';
    return P.sleepMode + ' min';
  }
  function updateSleepBadge() {
    var b = $('p-sleep-badge');
    if (!b) return;
    if (P.sleepMode === 'off') { b.hidden = true; return; }
    b.hidden = false;
    b.textContent = P.sleepMode === 'episode-end' ? 'END' : (P.sleepMode + 'm');
  }
  function updateSpeedSheetValue() {}
  function updateQualitySheetValue() {}
  var playerSheetView = 'main';
  function openPlayerSettings() { playerSheetView = 'main'; renderPlayerSettings(); }
  function renderPlayerSettings() {
    var body = openSheet('Player settings',
      sheetRow('speed', ICO.clock, 'Speed', '', video.playbackRate + '×') +
      sheetRow('quality', ICO.play, 'Quality', '', P.qualityLabel || 'Auto') +
      sheetRow('subs', ICO.list, 'Subtitles', '', currentSubLabel()) +
      sheetRow('audio', ICO.mic, 'Audio', '', P.audio === 'dub' ? 'Dub' : 'Sub') +
      sheetRow('servers', ICO.eye, 'Servers', '', '') +
      sheetRow('episodes', ICO.list, 'Episodes', 'Episode ' + P.ep + ' of ' + epTotalOf(P.item), '') +
      sheetRow('sleep', ICO.clock, 'Sleep timer', '', sleepLabel()) +
      sheetRow('copylink', ICO.share, 'Copy stream link', 'Direct URL of the playing stream', '') +
      sheetRow('stats', ICO.list, 'Playback stats', '', ''));
    body.querySelectorAll('[data-ps]').forEach(function (b) {
      b.onclick = function () { playerSheetAction(b.dataset.ps); };
    });
  }
  function backRow() {
    return '<button type="button" class="sheet-row ripple" data-psback="1"><span class="sr-icon">' + ICO.back + '</span><span class="sr-txt"><b>Player settings</b></span></button>';
  }
  function toggleSubsQuick() {
    if (!video || !video.textTracks || !video.textTracks.length) { toast('No subtitle track on this stream'); return; }
    var anyShowing = false;
    Array.prototype.forEach.call(video.textTracks, function (tr) { if (tr.mode === 'showing') anyShowing = true; });
    if (anyShowing) {
      Array.prototype.forEach.call(video.textTracks, function (tr) { tr.mode = 'disabled'; });
      S.subLang = 'off'; save();
      toast('Subtitles off');
    } else {
      var pickT = null;
      Array.prototype.forEach.call(video.textTracks, function (tr) {
        if (!pickT) pickT = tr;
        if (!pickT || ((tr.language || '').indexOf(S.subLang) === 0 && S.subLang !== 'any')) pickT = tr;
      });
      if (pickT) { pickT.mode = 'showing'; S.subLang = (pickT.language || 'en').slice(0, 2); }
      save();
      toast('Subtitles on');
    }
    updateCCBtn();
  }
  function updateCCBtn() {
    var b = $('p-cc');
    if (!b || !video || !video.textTracks) return;
    var on2 = false;
    Array.prototype.forEach.call(video.textTracks, function (tr) { if (tr.mode === 'showing') on2 = true; });
    b.classList.toggle('cc-on', on2);
  }
  function playerSheetAction(act) {
    P._lastSheetView = act;
    if (act === 'copylink') {
      var u = (P.currentSrcObj && P.currentSrcObj.rawUrl) || '';
      if (!u) { toast('No stream URL available yet'); return; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(u).then(function () { toast('Stream link copied'); }, function () { toast('Copy failed'); });
      } else toast(u);
      return;
    }
    if (act === 'speed') {
      var body = openSheet('Playback speed', backRow() + '<div class="speed-chips" style="margin-top:8px">' +
        [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(function (s) {
          return '<button type="button" class="chip ripple' + (Math.abs(video.playbackRate - s) < 0.01 ? ' on' : '') + '" data-speed="' + s + '">' + s + '×</button>';
        }).join('') + '</div><p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin:12px 4px 0">Tip: double-tap the left or right side of the video to seek ∓10s. Tap the time label to show time remaining.</p>');
      body.querySelector('[data-psback]').onclick = renderPlayerSettings;
      body.querySelectorAll('[data-speed]').forEach(function (b) { b.onclick = function () { video.playbackRate = Number(b.dataset.speed); renderPlayerSettings(); }; });
    } else if (act === 'quality') {
      var rows = '';
      if (P.hls && P.hls.levels && P.hls.levels.length) {
        rows += '<button type="button" class="sheet-row ripple" data-quality="-1"><span class="sr-txt"><b>Auto</b><small>Best available for your connection</small></span>' + (P.hls.autoLevelEnabled ? '<span class="sheet-check">✓</span>' : '') + '</button>';
        P.hls.levels.forEach(function (lv, i) {
          var label = lv.height ? lv.height + 'p' : ('Level ' + (i + 1));
          var br = lv.bitrate ? ' · ' + Math.round(lv.bitrate / 1000) + ' kbps' : '';
          var on = !P.hls.autoLevelEnabled && P.hls.currentLevel === i;
          rows += '<button type="button" class="sheet-row ripple" data-quality="' + i + '"><span class="sr-txt"><b>' + label + '</b><small>' + esc(br) + '</small></span>' + (on ? '<span class="sheet-check">✓</span>' : '') + '</button>';
        });
      } else {
        rows += '<div class="empty-state" style="padding:22px"><b>One quality available</b><p style="margin-bottom:0">This stream doesn’t offer multiple qualities. Current: ' + (video.videoWidth ? video.videoWidth + '×' + video.videoHeight : 'detecting…') + '</p></div>';
      }
      var b2 = openSheet('Quality', backRow() + rows);
      b2.querySelector('[data-psback]').onclick = renderPlayerSettings;
      b2.querySelectorAll('[data-quality]').forEach(function (b) {
        b.onclick = function () {
          var lv = Number(b.dataset.quality);
          if (P.hls) { if (lv < 0) P.hls.currentLevel = -1; else { P.hls.currentLevel = lv; } }
          P.qualityLabel = lv < 0 ? 'Auto' : ((P.hls.levels[lv] && P.hls.levels[lv].height) ? P.hls.levels[lv].height + 'p' : 'Auto');
          renderPlayerSettings();
        };
      });
    } else if (act === 'subs') {
      var list = subTracksList();
      var b3 = openSheet('Subtitles', backRow() + list.map(function (t, i) {
        var on = t.track ? t.track.mode === 'showing' : currentSubLabel() === 'Off';
        return '<button type="button" class="sheet-row ripple" data-subpick="' + i + '"><span class="sr-txt"><b>' + esc(t.label) + '</b>' + (t.sub ? '<small>' + esc(t.sub) + '</small>' : '') + '</span>' + (on ? '<span class="sheet-check">✓</span>' : '') + '</button>';
      }).join('') +
      '<button type="button" class="sheet-row ripple" id="subs-style-link"><span class="sr-icon">' + ICO.sliders + '</span><span class="sr-txt"><b>Subtitle style</b><small>Size, background and colour</small></span></button>' +
      '<p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin:10px 4px 0">No subtitle track? This stream may not provide one — try another server.</p>');
      b3.querySelector('[data-psback]').onclick = renderPlayerSettings;
      var ssl = b3.querySelector('#subs-style-link');
      if (ssl) ssl.onclick = function () { openSubStyleSheet(); };
      b3.querySelectorAll('[data-subpick]').forEach(function (b) {
        b.onclick = function () {
          var t = list[Number(b.dataset.subpick)];
          if (video.textTracks) Array.prototype.forEach.call(video.textTracks, function (x) { x.mode = 'disabled'; });
          if (t.track) { t.track.mode = 'showing'; S.subLang = (t.lang || 'any').slice(0, 2); }
          else S.subLang = 'off';
          save();
          renderPlayerSettings();
        };
      });
    } else if (act === 'audio') {
      var hTracks = (P.hls && P.hls.audioTracks && P.hls.audioTracks.length) ? P.hls.audioTracks : (video.audioTracks ? Array.prototype.slice.call(video.audioTracks) : []);
      var curAudio = (P.hls && P.hls.audioTracks) ? P.hls.audioTrack : -1;
      var html = backRow();
      if (hTracks.length > 1) {
        hTracks.forEach(function (tr, i) {
          var isCur = curAudio >= 0 ? i === curAudio : !!tr.enabled;
          html += '<button type="button" class="sheet-row ripple" data-audiopick="' + i + '"><span class="sr-txt"><b>' + esc(tr.name || tr.label || tr.lang || tr.language || ('Track ' + (i + 1))) + '</b><small>' + esc(tr.lang || tr.language || '') + (tr.default ? ' · default' : '') + '</small></span>' + (isCur ? '<span class="sheet-check">✓</span>' : '') + '</button>';
        });
      } else {
        html += '<div class="empty-state" style="padding:18px"><b>Single audio track</b><p style="margin-bottom:0">This stream carries one muxed audio track. Multi-language audio appears on streams with separate audio renditions (player settings → Servers to try another).</p></div>';
      }
      var isLivePlayer = S.contentMode === 'live' || (P.item && (P.item.cmId || P.item.tvId || /^cmtt/i.test(String(P.item.id)) || /^tv\d+/i.test(String(P.item.id))));
      if (!isLivePlayer) {
        html += '<div class="sheet-sec">Default audio preference</div>' +
          '<button type="button" class="sheet-row ripple" data-audiopref="sub"><span class="sr-txt"><b>Sub</b><small>Original audio</small></span>' + (P.audio !== 'dub' ? '<span class="sheet-check">✓</span>' : '') + '</button>' +
          '<button type="button" class="sheet-row ripple" data-audiopref="dub"><span class="sr-txt"><b>Dub</b><small>Search again preferring dubbed audio</small></span>' + (P.audio === 'dub' ? '<span class="sheet-check">✓</span>' : '') + '</button>';
      }
      var b4 = openSheet('Audio', html);
      b4.querySelector('[data-psback]').onclick = renderPlayerSettings;
      b4.querySelectorAll('[data-audiopick]').forEach(function (b) {
        b.onclick = function () {
          var i = Number(b.dataset.audiopick);
          P._audioAutoDone = true;
          if (P.hls) { try { P.hls.audioTrack = i; } catch (e) {} }
          if (video.audioTracks) Array.prototype.forEach.call(video.audioTracks, function (tr, j) { tr.enabled = j === i; });
          var trk = hTracks[i] || {};
          var lng = String(trk.lang || trk.language || trk.name || '').toLowerCase();
          var nameMap = { english: 'en', spanish: 'es', french: 'fr', german: 'de', italian: 'it', portuguese: 'pt', japanese: 'ja', russian: 'ru', polish: 'pl', korean: 'ko', chinese: 'zh', hindi: 'hi' };
          S.audioLangPref = nameMap[lng] || lng.slice(0, 2) || S.audioLangPref;
          save();
          toast('Audio: ' + (trk.name || trk.label || trk.lang || ('Track ' + (i + 1))));
          renderPlayerSettings();
        };
      });
      b4.querySelectorAll('[data-audiopref]').forEach(function (b) {
        b.onclick = function () {
          var pref = b.dataset.audiopref;
          if (pref === P.audio) return;
          P.audio = pref; S.audio = pref; save();
          closeSheet();
          playItem(P.item, P.ep, pref);
        };
      });
    } else if (act === 'servers') {
      openServersSheet();
    } else if (act === 'episodes') {
      openEpisodesSheetPlayer();
    } else if (act === 'sleep') {
      openSleepSheet(true);
    } else if (act === 'chapters') {
      openChaptersSheet(true);
    } else if (act === 'substyle') {
      openSubStyleSheet();
    } else if (act === 'stats') {
      var q = null;
      try { q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null; } catch (e) {}
      var bitrate = '—';
      if (P.hls && P.hls.levels && P.hls.currentLevel >= 0 && P.hls.levels[P.hls.currentLevel]) bitrate = Math.round((P.hls.levels[P.hls.currentLevel].bitrate || 0) / 1000) + ' kbps';
      var buffered = '—';
      if (isFinite(video.duration) && video.buffered.length) {
        try { buffered = Math.round(video.buffered.end(video.buffered.length - 1) - video.currentTime) + 's ahead'; } catch (e) {}
      }
      var b5 = openSheet('Playback stats', backRow() +
        statRow('Source', (P.currentSrcObj ? P.currentSrcObj.name : '—') + (P.currentSrcObj && P.currentSrcObj.sub ? ' · ' + P.currentSrcObj.sub : '')) +
        statRow('Resolution', video.videoWidth ? video.videoWidth + '×' + video.videoHeight : 'Detecting…') +
        statRow('Quality', P.qualityLabel || 'Auto') +
        statRow('Bitrate', bitrate) +
        statRow('Buffered', buffered) +
        statRow('Dropped frames', q ? String(q.droppedVideoFrames || 0) : '—') +
        statRow('Position', fmt(video.currentTime) + ' / ' + fmt(video.duration || 0)));
      b5.querySelector('[data-psback]').onclick = renderPlayerSettings;
    } else if (act === 'download') {
      addDownload(P.item, P.ep);
      closeSheet();
    } else if (act === 'pip') {
      closeSheet();
      var pipB = $('p-pip'); if (pipB) pipB.click();
    } else if (act === 'orientation') {
      var rotB = $('p-rotate'); if (rotB) rotB.click();
      renderPlayerSettings();
    } else if (act === 'fullscreen') {
      closeSheet();
      var fsB = $('p-fullscreen'); if (fsB) fsB.click();
    } else if (act === 'lock') {
      closeSheet();
      setLocked(true);
      toast('Controls locked — tap the padlock to unlock');
    }
  }
  function statRow(k, v) {
    return '<div class="sheet-row" style="cursor:default"><span class="sr-txt"><b>' + esc(k) + '</b></span><span class="sr-val">' + esc(v) + '</span></div>';
  }
  function openServersSheet() {
    var rows = P.sources.map(function (s, i) {
      var cur = P.currentSrcObj === s;
      return '<button type="button" class="sheet-row ripple" data-server="' + i + '"><span class="sr-icon">' + (s.isDemo ? ICO.play : ICO.eye) + '</span>' +
        '<span class="sr-txt"><b>' + esc(s.name) + '</b><small>' + esc(s.sub || '') + (s.quality ? ' · ' + esc(s.quality) : '') + (s.isDemo ? ' · ' + esc(s.sub || '') : '') + '</small></span>' +
        (cur ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join('');
    if (P.attempts.length) {
      rows += '<div class="sheet-sec">Servers tried</div>' + P.attempts.map(function (a) {
        return '<div class="sheet-row" style="cursor:default"><span class="sr-txt"><b>' + esc(a.name) + '</b><small>' + esc(a.note || '') + '</small></span>' +
          '<span class="sr-val">' + (a.status === 'ok' ? '✓' : a.status === 'fail' ? '✕' : '…') + '</span></div>';
      }).join('');
    }
    rows += '<button type="button" class="sheet-row ripple" id="srv-again"><span class="sr-icon">' + ICO.check + '</span><span class="sr-txt"><b>Search again</b><small>Try the servers once more from the start</small></span></button>';
    var body = openSheet('Servers', rows);
    body.querySelectorAll('[data-server]').forEach(function (b) {
      b.onclick = function () {
        var s = P.sources[Number(b.dataset.server)];
        if (!s || P.currentSrcObj === s) { closeSheet(); return; }
        closeSheet();
        loadSource(s);
      };
    });
    var again = body.querySelector('#srv-again');
    if (again) again.onclick = function () { closeSheet(); P.triedSites = []; resolveStream(false); };
  }
  function openEpisodesSheetPlayer() {
  var tot = epTotalOf(P.item);
  var per = 24;
  var part = Math.max(1, Math.ceil(P.ep / per));
  var parts = Math.max(1, Math.ceil(tot / per));
  var curPart = part;
  function render() {
    var w = watchedSet(P.item.id);
    var html = '';
    if (parts > 1) {
      html += '<div style="display:flex;gap:8px;align-items:center;margin:2px 2px 10px"><button type="button" class="select-pill ripple" id="pep-part">Episodes ' + ((curPart - 1) * per + 1) + '–' + Math.min(tot, curPart * per) + ' ▾</button>' +
        '<span style="color:var(--muted);font-size:12px">' + (P.localList ? 'File ' + (P.localIdx + 1) + ' of ' + tot : 'Playing episode ' + P.ep + ' of ' + tot) + '</span></div>';
    }
    var from = (curPart - 1) * per + 1, to = Math.min(tot, curPart * per);
    for (var ep = from; ep <= to; ep++) {
      var label = P.localList && P.localList[ep - 1] ? (P.localList[ep - 1].title || ('Episode ' + ep)) : ('Episode ' + ep);
      html += '<button type="button" class="sheet-row ripple" data-pep="' + ep + '"><span class="sr-icon" style="font-weight:800;color:var(--text)">' + ep + '</span>' +
        '<span class="sr-txt"><b>' + esc(label) + '</b>' + (w[ep] ? '<small>Watched</small>' : '') + '</span>' +
        (ep === P.ep ? '<span class="sheet-check">▶</span>' : '') + '</button>';
    }
    var body = openSheet('Episodes — ' + P.item.title, html);
    body.querySelectorAll('[data-pep]').forEach(function (b) {
      b.onclick = function () {
        var ep = Number(b.dataset.pep);
        closeSheet();
        if (P.localList) { if (ep - 1 !== P.localIdx) playLocalAt(ep - 1); }
        else if (ep !== P.ep) playItem(P.item, ep, P.audio);
      };
    });
    var pb = body.querySelector('#pep-part');
    if (pb) pb.onclick = async function () {
      var opts = [];
      for (var pp = 1; pp <= parts; pp++) opts.push({ label: 'Episodes ' + ((pp - 1) * per + 1) + '–' + Math.min(tot, pp * per), value: pp, checked: curPart === pp });
      var v = await pick('Episode range', opts);
      if (v != null) { curPart = v; render(); }
    };
  }
  render();
}
function openChaptersSheet(fromSettings) {
    if (!P.chapters.length) {
      var b0 = openSheet('Chapters', '<div class="empty-state"><div class="es-icon">' + ICO.list + '</div><b>No chapters for this stream</b><p>Some servers include chapter markers — this one doesn’t.</p></div>');
      return;
    }
    var html = (P.chapters.map(function (c) {
      var cur = video.currentTime >= c.t && (!P.chapters[P.chapters.indexOf(c) + 1] || video.currentTime < P.chapters[P.chapters.indexOf(c) + 1].t);
      return '<button type="button" class="sheet-row ripple" data-chapter="' + c.t + '"><span class="sr-icon">' + ICO.play + '</span><span class="sr-txt"><b>' + esc(c.label) + '</b><small>Starts at ' + fmt(c.t) + '</small></span>' + (cur ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join(''));
    var body = openSheet('Chapters', html);
    body.querySelectorAll('[data-chapter]').forEach(function (b) {
      b.onclick = function () { video.currentTime = Number(b.dataset.chapter); closeSheet(); showUI(); };
    });
  }
  function openSleepSheet(fromSettings) {
    var opts = [
      { label: 'Off', value: 'off' },
      { label: '10 minutes', value: '10' },
      { label: '15 minutes', value: '15' },
      { label: '30 minutes', value: '30' },
      { label: '45 minutes', value: '45' },
      { label: '1 hour', value: '60' },
      { label: 'End of episode', value: 'episode-end' }
    ];
    var body = openSheet('Sleep timer', backRowIf(fromSettings) + opts.map(function (o) {
      return '<button type="button" class="sheet-row ripple" data-sleep="' + o.value + '"><span class="sr-txt"><b>' + esc(o.label) + '</b></span>' + (P.sleepMode === o.value ? '<span class="sheet-check">✓</span>' : '') + '</button>';
    }).join('') + '<p style="color:var(--muted);font-size:12.5px;line-height:1.5;margin:10px 4px 0">Playback pauses when the timer ends.</p>');
    var bk = body.querySelector('[data-psback]');
    if (bk) bk.onclick = renderPlayerSettings;
    body.querySelectorAll('[data-sleep]').forEach(function (b) {
      b.onclick = function () {
        P.sleepMode = b.dataset.sleep;
        if (/^\d+$/.test(P.sleepMode)) P.sleepAt = Date.now() + Number(P.sleepMode) * 60000;
        else P.sleepAt = 0;
        updateSleepBadge();
        closeSheet();
        toast(P.sleepMode === 'off' ? 'Sleep timer off' : 'Sleep timer set — ' + sleepLabel());
      };
    });
  }
  function backRowIf(cond) { return cond ? backRow() : ''; }
  setInterval(function () {
    if (!P.open || !P.sleepAt) return;
    if (Date.now() >= P.sleepAt) {
      video.pause();
      P.sleepMode = 'off'; P.sleepAt = 0; updateSleepBadge();
      toast('Sleep timer ended — playback paused');
      showUI();
    }
  }, 1000);

  function openSubStyleSheet() {
    function segRow(label, attr, opts, cur) {
      return '<div class="set-row" style="cursor:default"><span class="sr-txt"><b>' + label + '</b></span><span class="segmented" style="flex:none">' +
        opts.map(function (o) { return '<button type="button" data-' + attr + '="' + o[0] + '" class="' + (cur === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</span></div>';
    }
    var body = openSheet('Subtitle style', backRow() +
      '<div class="sub-preview" style="margin:10px 2px"><span class="spk">PREVIEW</span><div class="sub-line sz-' + S.subSize[0] + ' bg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid') + '" style="color:' + esc(S.subColor) + '">Subtitle text looks like this</div></div>' +
      segRow('Text size', 'psubsize', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], S.subSize) +
      segRow('Background', 'psubbg', [['solid', 'Solid'], ['trans', 'Translucent'], ['none', 'None']], S.subBg) +
      '<div class="set-row" style="cursor:default"><span class="sr-txt"><b>Text color</b></span><span style="display:flex;gap:8px">' +
      [['#ffffff', 'White'], ['#ffe45e', 'Yellow'], ['#7de8ff', 'Cyan']].map(function (o) {
        return '<button type="button" class="swatch ripple' + (S.subColor === o[0] ? ' on' : '') + '" data-psubcolor="' + o[0] + '" style="width:34px;height:34px;padding:2px"><i style="background:' + o[0] + '"></i></button>';
      }).join('') + '</span></div>');
    body.querySelector('[data-psback]').onclick = renderPlayerSettings;
    function subLine() { return body.querySelector('.sub-line'); }
    body.querySelectorAll('[data-psubsize]').forEach(function (b) {
      b.onclick = function () {
        S.subSize = b.dataset.psubsize; save(); applySubPrefs();
        b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        var ln = subLine(); if (ln) { ln.classList.remove('sz-s', 'sz-m', 'sz-l'); ln.classList.add('sz-' + S.subSize[0]); }
      };
    });
    body.querySelectorAll('[data-psubbg]').forEach(function (b) {
      b.onclick = function () {
        S.subBg = b.dataset.psubbg; save(); applySubPrefs();
        b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        var ln = subLine(); if (ln) { ln.classList.remove('bg-solid', 'bg-trans', 'bg-none'); ln.classList.add('bg-' + ({ solid: 'solid', trans: 'trans', none: 'none' }[S.subBg] || 'solid')); }
      };
    });
    body.querySelectorAll('[data-psubcolor]').forEach(function (b) {
      b.onclick = function () {
        S.subColor = b.dataset.psubcolor; save(); applySubPrefs();
        b.parentElement.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        var ln = subLine(); if (ln) ln.style.color = S.subColor;
      };
    });
  }


  /* ---------- search all servers (batch) + play a chosen candidate ---------- */
  function playWithCandidate(item, ep, audio, candidate, siteName, reportSubs) {
    P.item = reg(item);
    P.ep = Math.max(1, ep || 1);
    P.audio = audio || 'sub';
    P.attempts = [];
    P.triedSites = [];
    P.sources = [];
    P.dismissedSeg = {};
    P.endedHandledFor = '';
    P.currentSrcObj = null;
    P.localList = null; P.localIdx = -1;
    P.subs = reportSubs || [];
    openShell();
    P.finding = false;
    sourceFor(candidate, { name: siteName }).then(function (srcObj) {
      P.sources.unshift(srcObj);
      loadSource(srcObj);
    });
  }
  var batchAbort = false;
  async function openBatchServers(item, ep, audio) {
    batchAbort = false;
    var body = openSheet('Search all servers',
      '<div style="display:flex;gap:12px;align-items:center;padding:4px 2px 12px"><span class="spinner small"></span><div style="min-width:0"><b style="display:block;font-size:15px">Searching every site</b><small id="batch-status" style="color:var(--muted);display:block;font-size:12.5px">Loading the site list…</small></div></div>' +
      '<div id="batch-rows"></div>' +
      '<div style="margin-top:16px"><button type="button" class="btn-ghost ripple" id="batch-cancel" style="width:100%">Cancel search</button></div>');
    var statusEl = body.querySelector('#batch-status');
    var rowsEl = body.querySelector('#batch-rows');
    var jobId = '';
    body.querySelector('#batch-cancel').onclick = async function () {
      batchAbort = true;
      if (jobId) { try { await fetch('/backend/api/job/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }); } catch (e) {} }
      closeSheet();
      toast('Server search cancelled');
    };
    var mode = S.contentMode === 'live' ? 'live' : 'anime';
    var sites = [];
    try {
      var sd = await backendApi('/api/sites?mode=' + mode);
      sites = (sd.sites || []).filter(function (s) { return (S.disabledSites || []).indexOf(s.url) < 0; }).slice(0, 12);
    } catch (e) {}
    if (batchAbort || !sheetOpen()) return;
    if (!sites.length) {
      if (statusEl) statusEl.textContent = 'No stream sites are imported for this mode yet.';
      rowsEl.innerHTML = '<div class="empty-state"><p style="margin-bottom:12px">Import sites in Settings, then try again.</p></div>';
      return;
    }
    if (statusEl) statusEl.textContent = 'Searching ' + sites.length + ' servers for “' + (item.english || item.title) + (ep > 1 ? ' episode ' + ep : '') + '”…';
    var query = (item.english || item.title) + (ep > 1 ? ' episode ' + ep : '');
    var jobRes = null;
    try {
      var res = await fetch('/backend/api/batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: query, sites: sites.map(function (s) { return { name: s.name || s.host || s.url, url: s.url }; }), limit: sites.length, concurrency: 3, fast: true, max_seconds: 90, audio_lang: audio === 'dub' ? 'dub' : '' })
      }).then(function (r) { return r.json(); });
      jobId = (res && res.job) || '';
    } catch (e) {}
    if (!jobId) {
      if (statusEl) statusEl.textContent = 'The engine is busy or unreachable right now.';
      return;
    }
    var deadline = Date.now() + 130000;
    var rows = sites.map(function (s) { return { name: s.name || s.host || s.url, url: s.url, status: 'running', note: 'Searching…', candidate: null, elapsed: null }; });
    function renderRows() {
      rowsEl.innerHTML = rows.map(function (r, i) {
        var stateTxt = r.status === 'ok' ? (r.candidate && (r.candidate.kind || 'stream')) : r.status === 'fail' ? (r.note || 'No stream') : 'Searching…';
        return '<button type="button" class="sheet-row ripple" data-batch-row="' + i + '"' + (r.status === 'ok' ? '' : ' disabled style="opacity:.62"') + '>' +
          '<span class="sr-icon">' + (r.status === 'ok' ? ICO.play : r.status === 'fail' ? ICO.x : '<span class="spinner small"></span>') + '</span>' +
          '<span class="sr-txt"><b>' + esc(r.name) + '</b><small>' + esc(stateTxt) + (r.elapsed != null && r.status === 'ok' ? ' · ' + Math.round(r.elapsed) + 's' : '') + '</small></span>' +
          (r.status === 'ok' ? '<span class="sr-val">Play</span>' : '') + '</button>';
      }).join('');
      rowsEl.querySelectorAll('[data-batch-row]').forEach(function (b) {
        b.onclick = function () {
          var r = rows[Number(b.dataset.batchRow)];
          if (!r || r.status !== 'ok' || !r.candidate) return;
          batchAbort = true;
          closeSheet();
          playWithCandidate(item, ep, audio, r.candidate, r.name, batchSubs);
        };
      });
    }
    var batchSubs = [];
    renderRows();
    while (Date.now() < deadline && !batchAbort) {
      if (!sheetOpen()) { batchAbort = true; break; }
      await sleep(1300);
      var job = null;
      try { job = await backendApi('/api/job/' + encodeURIComponent(jobId)); } catch (e) {}
      if (!job) continue;
      if (job.logs && job.logs.length && statusEl) statusEl.textContent = String(job.logs[job.logs.length - 1] || '').slice(0, 110);
      if (job.status === 'done') {
        var result = job.result || {};
        batchSubs = result.subtitles || [];
        var srows = result.sites || [];
        srows.forEach(function (sr) {
          var idx = rows.findIndex(function (r) { return r.url === sr.url || r.name === sr.name; });
          if (idx < 0) return;
          var cand = pickCandidate(sr.best ? Object.assign({}, sr, { best: sr.best }) : sr, ep);
          if (cand) { rows[idx].status = 'ok'; rows[idx].candidate = cand; rows[idx].elapsed = sr.elapsed; }
          else { rows[idx].status = 'fail'; rows[idx].note = sr.error || 'No stream found'; }
        });
        rows.forEach(function (r) { if (r.status === 'running') { r.status = 'fail'; r.note = 'No stream found'; } });
        if (statusEl) {
          var okN = rows.filter(function (r) { return r.status === 'ok'; }).length;
          statusEl.textContent = okN ? okN + ' server' + (okN === 1 ? '' : 's') + ' found a stream — tap one to play.' : 'No server returned a playable stream.';
        }
        renderRows();
        break;
      }
      if (job.status === 'error' || job.status === 'cancelled') {
        if (statusEl) statusEl.textContent = 'Search ' + (job.status === 'error' ? 'failed' : 'cancelled') + '.';
        rows.forEach(function (r) { if (r.status === 'running') { r.status = 'fail'; r.note = job.status; } });
        renderRows();
        break;
      }
    }
    if (batchAbort && jobId) { try { await fetch('/backend/api/job/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }); } catch (e) {} }
  }
  window.openBatchServers = openBatchServers;

  /* ---------- local files ---------- */
  function playLocalAt(idx) {
    if (!P.localList || idx < 0 || idx >= P.localList.length) return;
    var file = P.localList[idx];
    playLocalFile(file, P.localList, idx);
  }
  function playLocalFile(file, siblings, idx) {
    var list = (siblings && siblings.length) ? siblings : [file];
    var at = idx != null ? idx : list.indexOf(file);
    P.localList = list;
    P.localIdx = at;
    P.item = reg({
      id: 'local:' + file.id, title: file.title || file.series || file.name || 'Local file',
      cover: '', banner: '', format: 'Local file', year: null, episodes: list.length, score: null
    });
    P.ep = at + 1;
    P.audio = 'sub';
    P.attempts = []; P.triedSites = []; P.dismissedSeg = {}; P.endedHandledFor = '';
    P.subs = [];
    openShell();
    $('p-sub').textContent = (file.name || '') + ' · ' + Math.round((file.size || 0) / 1048576) + ' MB';
    var srcObj = {
      name: 'On this device', sub: 'Local file', url: '/backend/media/' + file.id,
      kind: file.kind === 'hls' ? 'hls' : 'file', isDemo: false, isLocal: true,
      subtitlePath: file.subtitle || ''
    };
    P.sources = [srcObj];
    P.currentSrcObj = srcObj;
    loadSource(srcObj);
    updateTopButtons();
  }
  window.playLocalFile = playLocalFile;
  window.playLocalAt = playLocalAt;

  /* ---------- init ---------- */
  function initPlayer() {
    video = $('mv'); playerEl = $('player');
    document.addEventListener('fullscreenchange', function () {
      moveOverlayRoots(document.fullscreenElement === playerEl);
    });
    playerEl.addEventListener('pointerdown', function () {
      if (!P.open) return;
      showUI();
      /* Autoplay was rejected at load (desktop browsers): the first tap
         anywhere in the player retries playback from the gesture. */
      if (P._autoplayBlocked && video && video.paused) {
        video.play().catch(function () {});
      }
    });
    bindControls();
    bindVideoEvents();
    bindGestures();
    bindScrubber();
    applySubPrefs();
    updateVolIcon();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPlayer);
  else initPlayer();
  window.MFPlayer = { playItem: playItem, closePlayer: closePlayer };
})();
