/* mediafinder streaming app - front end */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const stage = $('stage');
  const gesture = $('gesture-layer');
  const controls = $('controls');
  const popup = $('popup');

  let items = [];
  let progress = {};
  let current = null;
  let hls = null;
  let levels = [];
  let controlsTimer = null;
  let toastTimer = null;
  let touchStart = null;
  let lastTap = { time: 0, x: 0, y: 0 };
  let fatalCount = 0;
  let activeJob = null;
  let jobPoll = null;
  let lastResults = [];
  let searchStreams = [];
  let currentMeta = null;
  let seriesMeta = {};
  let searchResultsMeta = null;
  let lastSearch = null;
  let autoPlayAfterSearch = false;
  let autoRefreshDone = false;
  let refreshing = false;
  let streamBase = '';
  let subtitleOptions = [];
  let subtitleIndex = 0;

  const defaults = { site: '', quality: '', fast: true };
  let settings = Object.assign({}, defaults);
  try {
    settings = Object.assign({}, defaults, JSON.parse(localStorage.getItem('mf-settings') || '{}'));
  } catch (e) {}

  const saveSettings = () => {
    try { localStorage.setItem('mf-settings', JSON.stringify(settings)); } catch (e) {}
  };

  async function json(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`${response.status} ${url}`);
    return response.json();
  }

  const formatTime = (s) => {
    if (!isFinite(s) || s < 0) return '0:00';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
             : `${m}:${String(sec).padStart(2, '0')}`;
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const imgUrl = (u) => u ? '/api/image?url=' + encodeURIComponent(u) : '';

  function toast(message, ms = 2600) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  // ------------------------------------------------------------------ //
  // navigation
  // ------------------------------------------------------------------ //

  const VIEW_TITLES = { library: 'Library', discover: 'Discover', search: 'Search', sites: 'Sites', player: 'Player' };

  function showView(name) {
    document.querySelectorAll('.rail-item[data-view]').forEach((btn) =>
      btn.classList.toggle('active', btn.dataset.view === name));
    document.querySelectorAll('.view').forEach((v) =>
      v.classList.toggle('active', v.id === `view-${name}`));
    $('view-title').textContent = VIEW_TITLES[name] || name;
    if (name === 'discover') loadDiscover();
    if (name === 'sites') loadSites();
    if (name === 'search') refreshCacheStatus();
    if (name === 'player') requestAnimationFrame(() => video && video.load());
  }
  document.querySelectorAll('.rail-item[data-view]').forEach((btn) =>
    btn.addEventListener('click', () => showView(btn.dataset.view)));

  // ------------------------------------------------------------------ //
  // metadata
  // ------------------------------------------------------------------ //

  async function metaFor(name) {
    if (seriesMeta[name] !== undefined) return seriesMeta[name];
    try {
      const data = await json('/api/anilist/match?name=' + encodeURIComponent(name));
      seriesMeta[name] = data.item || null;
    } catch (e) {
      seriesMeta[name] = null;
    }
    return seriesMeta[name];
  }

  async function anilistSearch(query, limit = 6) {
    try {
      const data = await json(`/api/anilist?q=${encodeURIComponent(query)}&limit=${limit}`);
      return data.items || [];
    } catch (e) { return []; }
  }

  // ------------------------------------------------------------------ //
  // library
  // ------------------------------------------------------------------ //

  async function loadLibrary() {
    try {
      const data = await json('/api/library');
      items = data.items || [];
      progress = data.progress || {};
      $('library-count').textContent = `${items.length} files`;
      buildFilters();
      await renderLibrary();
      renderHero();
    } catch (e) {
      toast('Could not load library: ' + e.message);
    }
  }

  function buildFilters() {
    const series = [...new Set(items.map((i) => i.series).filter(Boolean))].sort();
    const seasons = [...new Set(items.map((i) => i.season).filter(Boolean))].sort((a, b) => a - b);
    for (const [id, label] of [['series-filter', 'All series'], ['season-filter', 'All seasons']]) {
      const select = $(id), keep = select.value;
      select.innerHTML = `<option value="">${label}</option>` +
        [...(id === 'series-filter' ? series : seasons)]
          .map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
      if ([...select.options].some((o) => o.value === keep)) select.value = keep;
    }
  }

  function filteredItems() {
    const needle = ($('global-search').value || '').toLowerCase().trim();
    const series = $('series-filter').value, season = $('season-filter').value;
    return items.filter((i) => {
      if (series && i.series !== series) return false;
      if (season && String(i.season || '') !== season) return false;
      if (needle && !`${i.title} ${i.name} ${i.series}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }

  async function renderLibrary() {
    const list = filteredItems();
    const groups = new Map();
    for (const item of list) {
      const name = item.series || 'Other';
      const key = name.toLowerCase();
      if (!groups.has(key)) groups.set(key, { name, items: [] });
      groups.get(key).items.push(item);
    }
    const entries = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
    const metas = await Promise.all(entries.map((group) => metaFor(group.name)));

    $('library-grid').innerHTML = entries.length ? entries.map((entry, index) => {
      const name = entry.name, group = entry.items;
      const meta = metas[index] || {};
      const watched = group.filter((g) => progress[g.id] && progress[g.id].position > 30).length;
      const total = meta.episodes || group.length;
      const pct = Math.round((watched / Math.max(1, total)) * 100);
      const cover = meta.cover ? `<img src="${imgUrl(meta.cover)}" alt="" loading="lazy">`
                               : `<div class="ph">${esc(name.slice(0, 2).toUpperCase())}</div>`;
      return `<div class="card" data-series="${esc(name)}">
        <div class="card-cover">${cover}<span class="card-badge">${group.length} files</span></div>
        <div class="card-body">
          <div class="card-title">${esc(meta.title || name)}</div>
          <div class="card-sub">${meta.year || ''}${meta.format ? ' · ' + esc(meta.format) : ''} · ${watched}/${total} watched</div>
          ${pct > 0 ? `<div class="card-progress"><div style="width:${pct}%"></div></div>` : ''}
        </div>
      </div>`;
    }).join('') : '<div class="muted">No media found. Add files to the library folder or use Open URL.</div>';

    $('library-grid').querySelectorAll('.card').forEach((card) =>
      card.addEventListener('click', () => openSeries(card.dataset.series)));
  }

  function renderHero() {
    const candidates = items.filter((i) => progress[i.id] && progress[i.id].position > 30);
    if (!candidates.length) { $('hero').hidden = true; return; }
    candidates.sort((a, b) => progress[b.id].position - progress[a.id].position);
    const item = candidates[0];
    const meta = seriesMeta[item.series] || null;
    $('hero').hidden = false;
    $('hero-title').textContent = (meta && meta.title) || item.series;
    $('hero-meta').textContent = `Episode ${item.episode || 1} · ${formatTime(progress[item.id].position)} watched`;
    const banner = meta && meta.banner;
    $('hero-banner').src = banner ? imgUrl(banner) : (meta && meta.cover ? imgUrl(meta.cover) : '');
    $('hero-banner').style.display = banner || meta ? 'block' : 'none';
    $('hero-play').onclick = () => { playItem(item); showView('player'); };
  }

  async function openSeries(name) {
    const group = items.filter((i) => (i.series || 'Other') === name);
    const meta = await metaFor(name);
    currentMeta = meta || {};
    showDetail({
      ...(meta || {}),
      title: (meta && meta.title) || name,
      episodesList: group,
    });
  }

  // ------------------------------------------------------------------ //
  // discover
  // ------------------------------------------------------------------ //

  let discoverLoaded = false;
  async function loadDiscover(force = false) {
    if (discoverLoaded && !force) return;
    discoverLoaded = true;
    for (const [endpoint, id] of [['trending', 'discover-grid'], ['popular', 'popular-grid']]) {
      $(id).innerHTML = '<div class="muted">Loading…</div>';
      try {
        const data = await json('/api/anilist/' + endpoint);
        $(id).innerHTML = (data.items || []).map((m) => cardHtml(m)).join('');
        $(id).querySelectorAll('.card').forEach((card) =>
          card.addEventListener('click', () => {
            const meta = (data.items || []).find((x) => String(x.id) === card.dataset.id);
            if (meta) showDetail({ ...meta, episodesList: items.filter((i) =>
              metaForCacheMatch(i.series, meta)) });
          }));
      } catch (e) {
        $(id).innerHTML = '<div class="muted">Could not load AniList data.</div>';
      }
    }
  }
  $('refresh-discover').addEventListener('click', () => loadDiscover(true));

  function metaForCacheMatch(series, meta) {
    const cached = seriesMeta[series];
    return cached && cached.id === meta.id;
  }

  function cardHtml(m) {
    const cover = m.cover ? `<img src="${imgUrl(m.cover)}" alt="" loading="lazy">`
                          : `<div class="ph">${esc((m.title || '?').slice(0, 2).toUpperCase())}</div>`;
    return `<div class="card" data-id="${m.id}">
      <div class="card-cover">${cover}${m.score ? `<span class="card-badge">${m.score}%</span>` : ''}</div>
      <div class="card-body">
        <div class="card-title" title="${esc(m.title)}">${esc(m.title)}</div>
        <div class="card-sub">${m.year || ''}${m.episodes ? ' · ' + m.episodes + ' ep' : ''}</div>
      </div>
    </div>`;
  }

  // ------------------------------------------------------------------ //
  // detail modal
  // ------------------------------------------------------------------ //

  function showDetail(meta) {
    currentMeta = meta;
    $('detail-title').textContent = meta.title || 'Unknown';
    $('detail-cover').src = imgUrl(meta.cover);
    $('detail-cover').style.display = meta.cover ? 'block' : 'none';
    $('detail-banner').style.backgroundImage = meta.banner ? `url("${imgUrl(meta.banner)}")` : '';
    $('detail-meta').textContent = [
      meta.year, meta.format, meta.episodes ? meta.episodes + ' episodes' : '',
      meta.score ? '★ ' + meta.score + '%' : '', meta.status,
    ].filter(Boolean).join(' · ');
    $('detail-genres').innerHTML = (meta.genres || []).map((g) => `<span>${esc(g)}</span>`).join('');
    $('detail-desc').textContent = meta.description || '';
    const eps = meta.episodesList || [];
    $('detail-episodes').innerHTML = eps.length ? eps.map((item) =>
      `<div class="detail-episode" data-id="${esc(item.id)}">
         <span class="drawer-num">${item.episode ? 'E' + String(item.episode).padStart(2, '0') : '▶'}</span>
         <span>${esc(item.title || item.name)}</span>
       </div>`).join('') : '';
    $('detail-episodes').querySelectorAll('.detail-episode').forEach((el) =>
      el.addEventListener('click', () => {
        const item = items.find((i) => i.id === el.dataset.id);
        if (item) { $('detail-modal').hidden = true; playItem(item); showView('player'); }
      }));
    $('detail-modal').hidden = false;
  }
  $('detail-close').addEventListener('click', () => { $('detail-modal').hidden = true; });
  $('detail-modal').addEventListener('click', (e) => { if (e.target === $('detail-modal')) $('detail-modal').hidden = true; });
  $('detail-play').addEventListener('click', () => {
    const eps = currentMeta && currentMeta.episodesList;
    if (eps && eps.length) {
      $('detail-modal').hidden = true; playItem(eps[0]); showView('player');
    } else toast('No local episodes for this title');
  });
  $('detail-find').addEventListener('click', () => {
    $('detail-modal').hidden = true;
    $('search-query').value = (currentMeta && currentMeta.title) || '';
    showView('search');
    $('search-query').focus();
  });

  // ------------------------------------------------------------------ //
  // engine search
  // ------------------------------------------------------------------ //

  $('search-site').value = settings.site;
  $('search-quality').value = settings.quality;
  $('search-fast').checked = settings.fast;

  $('search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch();
  });

  /* Run one engine search.
   *
   * ``options.no_cache`` bypasses the server-side result cache.  That is
   * what the user needs when a signed URL has expired: the cached answer
   * would keep handing back the same dead token. */
  async function runSearch(options) {
    const opts = options || {};
    const site = $('search-site').value.trim();
    const query = $('search-query').value.trim();
    if (!site || !query) { toast('Enter a site and a title'); return; }
    settings.site = site;
    settings.quality = $('search-quality').value;
    settings.fast = $('search-fast').checked;
    saveSettings();

    const payload = {
      site, query,
      fast: settings.fast,
      max_height: settings.quality ? Number(settings.quality) : null,
      format: $('search-format').value,
      no_cache: !!opts.no_cache,
      // "All episodes" turns a single-stream answer into a series: the
      // engine enumerates every episode page of the title and resolves a
      // stream for each one.
      episodes: $('search-episodes').checked,
    };
    $('search-submit').disabled = true;
    $('search-cancel').hidden = false;
    $('job-panel').hidden = false;
    $('job-status').textContent = opts.no_cache ? 'Starting (no cache)…' : 'Starting…';
    $('job-status').classList.remove('error');
    $('job-log').textContent = '';
    $('search-results').innerHTML = '';
    $('search-meta').innerHTML = '';

    try {
      const data = await json('/api/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      activeJob = data.job;
      pollJob();
    } catch (e) {
      $('job-status').textContent = 'Failed';
      $('job-status').classList.add('error');
      $('job-log').textContent = e.message;
      refreshing = false;
      resetSearchButton();
    }
  }

  $('search-cancel').addEventListener('click', async () => {
    if (!activeJob) return;
    await json(`/api/job/${activeJob}/cancel`, { method: 'POST' });
    toast('Cancelling…');
  });

  function resetSearchButton() {
    $('search-submit').disabled = false;
    $('search-cancel').hidden = true;
  }

  /* The result cache keeps signed URLs alive for a short while.  Showing
   * its state tells the user *why* a repeated search was instant, and the
   * clear button is the escape hatch when every token has expired. */
  async function refreshCacheStatus() {
    const el = $('cache-status');
    if (!el) return;
    try {
      const data = await json('/api/cache');
      const s = data.stats || {};
      el.textContent = `Cache: ${s.entries || 0} entries · ${s.hits || 0} hits · ${s.misses || 0} misses · ${Math.round(s.ttl || 0)}s TTL`;
    } catch (e) {
      el.textContent = 'Cache: unavailable';
    }
  }

  $('cache-clear').addEventListener('click', async () => {
    try {
      await json('/api/cache', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear' }),
      });
      toast('Result cache cleared');
      refreshCacheStatus();
    } catch (e) { toast('Could not clear the cache: ' + e.message); }
  });

  async function pollJob() {
    clearTimeout(jobPoll);
    if (!activeJob) return;
    try {
      const job = await json('/api/job/' + activeJob);
      $('job-status').textContent = job.status === 'running'
        ? `Running · ${job.elapsed}s`
        : job.status === 'done' ? `Done · ${job.elapsed}s`
        : job.status === 'cancelled' ? 'Cancelled' : 'Failed';
      $('job-status').classList.toggle('error', job.status === 'error');
      $('job-log').textContent = (job.logs || []).slice(-40).join('\n');
      $('job-log').scrollTop = $('job-log').scrollHeight;
      if (job.status !== 'running') {
        activeJob = null;
        refreshing = false;
        resetSearchButton();
        if (job.status === 'done' && job.result) {
          lastResults = job.result;
          await renderSearchResult(job.result);
          if (autoPlayAfterSearch) {
            autoPlayAfterSearch = false;
            if (job.result.best) {
              playRemote(job.result.best, job.result.query || 'Stream', job.result);
              toast('Fresh stream found — playing');
            }
          }
        } else if (job.error) toast(job.error);
        return;
      }
    } catch (e) {
      $('job-log').textContent = e.message;
    }
    jobPoll = setTimeout(pollJob, 700);
  }

  async function renderSearchResult(result) {
    const query = result.query || $('search-query').value;
    lastSearch = { site: $('search-site').value.trim(), query, at: Date.now(), result };
    searchResultsMeta = (await anilistSearch(query, 1))[0] || null;
    if (searchResultsMeta) {
      $('search-meta').innerHTML = `<div class="search-meta-card result-card">
        <img src="${imgUrl(searchResultsMeta.cover)}" alt="">
        <div><h3>${esc(searchResultsMeta.title)}</h3>
        <div class="muted">${searchResultsMeta.year || ''} · ${searchResultsMeta.episodes || '?'} episodes · ★ ${searchResultsMeta.score || '?'}%</div>
        <div class="genres">${(searchResultsMeta.genres || []).slice(0, 5).map((g) => `<span>${esc(g)}</span>`).join('')}</div>
        </div></div>`;
    }

    // Playable streams first; raw links and embeds are still available below.
    const rank = (c) => {
      const k = String(c.kind || '').toLowerCase();
      if (['m3u8', 'mp4', 'webm', 'mpd'].includes(k)) return 0;
      if (['hls', 'audio', 'subtitle'].includes(k)) return 1;
      if (['iframe', 'embed'].includes(k)) return 2;
      return 3;
    };
    const list = (result.candidates || []).slice().sort((a, b) =>
      rank(a) - rank(b) || (b.confidence || 0) - (a.confidence || 0));
    searchStreams = list.filter((c) => c.url && /^(m3u8|mp4|webm|mpd|hls)$/i.test(c.kind || ''));
    const best = result.best;
    const age = Math.round((Date.now() - lastSearch.at) / 60000);
    const stale = age > 3;
    const isVerified = (c) => !!(c && c.meta && c.meta.verified);
    const verifiedCount = list.filter(isVerified).length;
    const notes = result.notes || [];
    const noVerified = notes.some((n) => /no candidate could be verified/i.test(n))
      || (!!best && !isVerified(best));
    const nothing = !best && !list.some((c) => c.url);
    const onlyEmbeds = !best && !nothing;
    const refreshBtn = '<button class="btn btn-small" id="search-force-refresh">Search again (no cache)</button>';

    // Where did the time go?  The engine reports a phase breakdown, which
    // turns "this site is slow" into "this site spent 9s waiting for a
    // manifest on a dead CDN".
    const timings = result.timings || {};
    const timingRows = Object.entries(timings)
      .sort((a, b) => (b[1] || 0) - (a[1] || 0))
      .map(([name, seconds]) =>
        `<span class="timing"><b>${esc(name)}</b> ${Number(seconds).toFixed(1)}s</span>`)
      .join('');

    // Six different failure modes, six different explanations: an empty
    // result set, only embeds but no playable URL, a set of expired URLs,
    // a stream that simply could not be verified, a site that does
    // not carry the title at all, and a site that refused to talk to us.
    // Saying which one it is saves a lot of guessing.
    const noTitle = notes.some((n) => /does not seem to carry the requested title/i.test(n));
    const wrongTitle = notes.some((n) => /closest match it offered/i.test(n));
    const refused = notes.some((n) => /the site refused the request/i.test(n));
    let warning = '';
    if (refused) {
      warning = `<div class="alert alert-warn">
        <strong>This site refused the request.</strong>
        It answered with a bot wall or a login page, so its pages cannot be
        read from here. It may need an account, or it may block this network.
        ${refreshBtn}
      </div>`;
    } else if (noTitle) {
      warning = `<div class="alert alert-warn">
        <strong>This site does not carry that title.</strong>
        The engine searched the site and consulted its sitemap and a search
        engine, and no page for this title exists here. Try another site.
        ${refreshBtn}
      </div>`;
    } else if (nothing) {
      warning = `<div class="alert alert-warn">
        <strong>No stream found.</strong>
        The engine searched the site and followed its player, but this page
        exposed no media URL at all — the site may require a login, or the
        player may be geo-blocked.
        ${refreshBtn}
      </div>`;
    } else if (onlyEmbeds) {
      warning = `<div class="alert alert-warn">
        <strong>Only embed links were found.</strong>
        The site points at a player host, but the player itself did not
        expose a media URL — it may need another click, or it may be
        blocked from this network.
        ${refreshBtn}
      </div>`;
    } else if (noVerified) {
      warning = `<div class="alert alert-warn">
        <strong>No stream could be verified.</strong>
        The URLs were found but every one of them answered 403/404 — their
        tokens have expired or a required header is missing.
        ${refreshBtn}
      </div>`;
    } else if (wrongTitle) {
      warning = `<div class="alert alert-warn">
        <strong>This is a different title.</strong>
        The site's own search did not have the title you asked for; the
        closest match it offered was used.
        ${refreshBtn}
      </div>`;
    }
    // The episode list, when the engine was asked for the whole series.
    const episodes = (result.episodes || []).filter((e) => e && e.url);
    const episodeRows = episodes.length ? `
      <h3 style="margin-top:16px">Episodes <span class="muted">(${episodes.length})</span></h3>
      <div class="result-list">${episodes.map((e, index) => `
        <div class="result-row">
          <span class="kind ${esc(e.kind || 'm3u8')}">${esc(e.kind || 'm3u8')}</span>
          <span class="result-quality">${esc(e.quality || '')}</span>
          <span class="result-url" title="${esc(e.page || '')}">${esc(e.label || e.page || 'Episode ' + (index + 1))}</span>
          <button class="btn btn-accent play-episode" data-index="${index}">▶</button>
        </div>`).join('')}</div>` : '';

    $('search-results').innerHTML = `<div class="result-card">
      <h2>Streams <span class="muted">(${list.length})</span></h2>
      <div class="muted" style="margin-bottom:10px">
        Captured ${age}m ago${stale ? ' — signed URLs expire quickly; refresh before playing' : ''}
        ${lastSearch.site ? ' · ' + esc(lastSearch.site) : ''}
        ${verifiedCount ? ` · <span class="badge ok">${verifiedCount} verified</span>` : ''}
        ${result.options ? ` · ${result.options.fast ? 'fast' : 'thorough'} · ${Math.round((result.options.max_seconds || 0) / 60)}min budget` : ''}
      </div>
      ${warning}
      ${best ? `<button class="btn btn-accent" id="play-best">▶ Play best · ${esc(best.kind)} ${esc(best.quality || '')}${isVerified(best) ? ' ✓' : ''}</button>` : ''}
      <div class="result-list">${list.slice(0, 40).map((c, index) => `
        <div class="result-row">
          <span class="kind ${esc(c.kind)}">${esc(c.kind)}</span>
          <span class="result-quality">${esc(c.quality || '')}</span>
          ${isVerified(c) ? '<span class="badge ok" title="answered a live request">✓ verified</span>' : ''}
          <span class="result-url" title="${esc(c.url)}">${esc(c.url)}</span>
          <button class="btn btn-accent play-stream" data-index="${index}">▶</button>
        </div>`).join('')}</div>
      ${episodeRows}
      ${notes.length ? `<div class="muted" style="margin-top:10px">${notes.slice(0, 4).map((n) => esc(n)).join(' · ')}</div>` : ''}
      ${timingRows ? `<div class="timings">${timingRows}</div>` : ''}
      <div class="muted" style="margin-top:6px">Chosen: ${esc(result.chosen ? result.chosen.title : '—')} · ${result.elapsed || 0}s</div>
    </div>`;
    const playStream = (c) => playRemote(c, searchResultsMeta ? searchResultsMeta.title : 'Stream', result);
    if (best) $('play-best').addEventListener('click', () => playStream(best));
    $('search-results').querySelectorAll('.play-stream').forEach((btn) =>
      btn.addEventListener('click', () => playStream(list[Number(btn.dataset.index)])));
    $('search-results').querySelectorAll('.play-episode').forEach((btn) =>
      btn.addEventListener('click', () => {
        const episode = episodes[Number(btn.dataset.index)];
        playRemote({
          url: episode.url, kind: episode.kind, quality: episode.quality,
          ctx: episode.ctx || null, subtitles: episode.subtitles || [],
        }, episode.label || 'Episode ' + (Number(btn.dataset.index) + 1));
      }));
    const force = $('search-force-refresh');
    if (force) force.addEventListener('click', () => runSearch({ no_cache: true }));
    refreshCacheStatus();
  }

  // ------------------------------------------------------------------ //
  // site directory + batch search
  // ------------------------------------------------------------------ //

  let siteList = [];
  let batchJob = null;
  let batchPoll = null;
  let batchResults = [];

  async function loadSites() {
    try {
      const data = await json('/api/sites');
      siteList = data.sites || [];
      renderSiteList();
    } catch (e) { toast('Could not load sites: ' + e.message); }
  }

  function renderSiteList() {
    const needle = ($('sites-filter').value || '').toLowerCase().trim();
    const shown = siteList.filter((s) =>
      !needle || `${s.name || ''} ${s.url || ''} ${s.host || ''}`.toLowerCase().includes(needle));
    $('sites-count').textContent = `${siteList.length} sites`;
    $('site-list').innerHTML = shown.map((s, index) => `
      <label class="site-row">
        <input type="checkbox" class="site-check" data-host="${esc(s.host)}" checked>
        <span class="site-name">${esc(s.name || s.host)}</span>
        <span class="site-host">${esc(s.host || '')}</span>
        <a class="site-open" href="${esc(s.url)}" target="_blank" rel="noopener">↗</a>
      </label>`).join('') || '<div class="muted">No sites imported yet.</div>';
  }

  $('sites-filter').addEventListener('input', renderSiteList);
  $('sites-select-all').addEventListener('click', () =>
    document.querySelectorAll('.site-check').forEach((c) => { c.checked = true; }));
  $('sites-select-none').addEventListener('click', () =>
    document.querySelectorAll('.site-check').forEach((c) => { c.checked = false; }));

  $('sites-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('sites-url').value.trim();
    if (!/^https?:\/\//i.test(url)) { toast('Enter a directory URL'); return; }
    const button = $('sites-form').querySelector('button');
    button.disabled = true;
    button.textContent = 'Importing…';
    try {
      const data = await json('/api/sites/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      await loadSites();
      toast(`Imported ${data.count} sites`);
    } catch (err) { toast('Import failed: ' + err.message); }
    button.disabled = false;
    button.textContent = 'Import directory';
  });

  $('batch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = $('batch-query').value.trim();
    const hosts = [...document.querySelectorAll('.site-check:checked')].map((c) => c.dataset.host);
    if (!query || !hosts.length) { toast('Enter a title and select at least one site'); return; }
    const sites = siteList.filter((s) => hosts.includes(s.host)).slice(0, 25);
    $('batch-panel').hidden = false;
    $('batch-status').textContent = 'Starting…';
    $('batch-status').classList.remove('error');
    $('batch-log').textContent = '';
    $('batch-results').innerHTML = '';
    $('batch-cancel').hidden = false;
    try {
      const data = await json('/api/batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query, sites, limit: Number($('batch-limit').value) || 5,
          fast: $('batch-fast').checked,
        }),
      });
      batchJob = data.job;
      pollBatch();
    } catch (err) {
      $('batch-status').textContent = 'Failed';
      $('batch-status').classList.add('error');
      $('batch-log').textContent = err.message;
      $('batch-cancel').hidden = true;
    }
  });

  $('batch-cancel').addEventListener('click', async () => {
    if (batchJob) await json(`/api/job/${batchJob}/cancel`, { method: 'POST' });
    toast('Cancelling…');
  });

  async function pollBatch() {
    clearTimeout(batchPoll);
    if (!batchJob) return;
    try {
      const job = await json('/api/job/' + batchJob);
      $('batch-status').textContent = job.status === 'running'
        ? `Running · ${job.elapsed}s`
        : job.status === 'done' ? `Done · ${job.elapsed}s`
        : job.status === 'cancelled' ? 'Cancelled' : 'Failed';
      $('batch-status').classList.toggle('error', job.status === 'error');
      $('batch-log').textContent = (job.logs || []).slice(-50).join('\n');
      $('batch-log').scrollTop = $('batch-log').scrollHeight;
      if (job.status !== 'running') {
        batchJob = null;
        $('batch-cancel').hidden = true;
        if (job.status === 'done' && job.result) renderBatchResults(job.result);
        return;
      }
    } catch (e) { $('batch-log').textContent = e.message; }
    batchPoll = setTimeout(pollBatch, 800);
  }

  function renderBatchResults(result) {
    const rows = result.sites || [];
    batchResults = rows;
    $('batch-results').innerHTML = `<div class="result-card" style="margin-top:14px">
      <h2>Results for “${esc(result.query)}”</h2>
      ${rows.map((r) => {
        const best = r.best || {};
        const verified = !!(best.meta && best.meta.verified);
        return `<div class="batch-row">
        <span class="site-name">${esc(r.name)}</span>
        <span class="muted">${r.error ? esc(r.error) : `${r.candidates || 0} candidates · ${r.elapsed}s · ${esc(best.kind || 'no stream')}${best.quality ? ' ' + esc(best.quality) : ''}${r.cached ? ' · cached' : ''}`}</span>
        ${r.best && r.best.url ? (verified ? '<span class="badge ok">✓ verified</span>' : '<span class="badge warn">unverified</span>') : ''}
        ${r.best && r.best.url ? `<button class="btn btn-accent batch-play" data-index="${rows.indexOf(r)}">▶</button>` : ''}
      </div>`;
      }).join('')}
    </div>`;
    $('batch-results').querySelectorAll('.batch-play').forEach((btn) =>
      btn.addEventListener('click', () => {
        const row = batchResults[Number(btn.dataset.index)];
        const best = row && row.best;
        if (!best || !best.url) return;
        playItem({
          id: 'remote:' + encodeURIComponent(best.url), name: 'Stream', title: result.query,
          url: best.url, remote: true, kind: best.kind, series: 'Found streams',
          episode: null, season: null, subtitle: '', ctx: best.ctx || null,
          meta: best.meta || {}, height: best.height || null,
          subtitles: (best.meta && best.meta.subtitles) || [],
        });
        showView('player');
      }));
  }

  // ------------------------------------------------------------------ //
  // playback (shared with the library and search)
  // ------------------------------------------------------------------ //

  function mediaUrl(item, ctxId) {
    if (item.remote) {
      const isHls = item.kind === 'hls' || item.kind === 'm3u8' || /\.m3u8(#|\?|$)/i.test(item.url);
      const prefix = ctxId ? '/pr/' + ctxId + '/' : '/pr/';
      if (isHls) return prefix + encodeURIComponent(item.url) + '/';
      return '/api/proxy?url=' + encodeURIComponent(item.url) +
        (ctxId ? '&ctx=' + encodeURIComponent(ctxId) : '');
    }
    return '/media/' + item.id;
  }

  function destroyHls() {
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    levels = [];
  }

  function playRemote(candidate, title, report) {
    if (!candidate || !candidate.url) return;
    // The engine reports the subtitle tracks of the whole search, not only
    // the ones the chosen candidate declares.  They belong to this title.
    const own = (candidate.meta && candidate.meta.subtitles) || [];
    const seen = new Set();
    const subtitles = [];
    own.concat((report && report.subtitles) || []).forEach((sub) => {
      const url = sub.url || sub.src;
      if (!url || seen.has(url)) return;
      seen.add(url);
      subtitles.push(sub);
    });
    playItem({
      id: 'remote:' + encodeURIComponent(candidate.url),
      name: candidate.quality || 'Stream', title: title || 'Stream',
      url: candidate.url, remote: true, kind: candidate.kind,
      series: 'Found streams', episode: null, season: null,
      subtitle: '', ctx: candidate.ctx || null,
      meta: candidate.meta || {}, height: candidate.height || null,
      subtitles,
    });
    showView('player');
  }

  // Subtitles may come from the playlist itself (hls.js exposes them as
  // subtitleTracks) or as separate VTT/SRT files the engine found.  Both
  // are offered through the same CC button.
  function subtitleProxyUrl(url, ctxId) {
    if (!/^https?:\/\//i.test(url)) return url;
    const prefix = ctxId ? `/pr/${ctxId}/` : '/pr/';
    return prefix + encodeURIComponent(url) + '/';
  }

  function resetSubtitles() {
    subtitleOptions = [{ label: 'CC', kind: 'off' }];
    subtitleIndex = 0;
    const btn = $('subtitle-btn');
    if (btn) btn.textContent = 'CC';
  }

  function applySubtitle() {
    const option = subtitleOptions[subtitleIndex] || subtitleOptions[0];
    if (!option) return;
    for (const entry of subtitleOptions) {
      if (entry.kind !== 'track' || !entry.track) continue;
      try { entry.track.mode = entry === option ? 'showing' : 'disabled'; } catch (e) {}
    }
    if (hls) {
      try { hls.subtitleTrack = option.kind === 'hls' ? option.index : -1; } catch (e) {}
    }
    const btn = $('subtitle-btn');
    if (btn) btn.textContent = option.kind === 'off' ? 'CC' : String(option.label || 'CC').slice(0, 5);
  }

  function cycleSubtitles() {
    if (subtitleOptions.length < 2) { toast('No subtitle tracks found'); return; }
    subtitleIndex = (subtitleIndex + 1) % subtitleOptions.length;
    applySubtitle();
    const option = subtitleOptions[subtitleIndex];
    toast(option.kind === 'off' ? 'Subtitles off' : 'Subtitles: ' + option.label);
  }

  function showPlayError(message) {
    $('play-error-msg').textContent = message;
    $('play-error').hidden = false;
    $('spinner').hidden = true;
  }

  function refreshAndPlay() {
    if (refreshing || !lastSearch || !lastSearch.site) return false;
    refreshing = true;
    autoPlayAfterSearch = true;
    $('search-site').value = lastSearch.site;
    $('search-query').value = lastSearch.query;
    showView('search');
    // The cached result holds the *expired* token, so the refresh has to
    // bypass the cache - otherwise the "refresh" hands back the same dead
    // URL and the player fails again.
    runSearch({ no_cache: true });
    toast('Stream expired — fetching a fresh one…', 4000);
    return true;
  }

  async function handlePlaybackFailure(message, expired) {
    $('spinner').hidden = true;
    if (expired && !autoRefreshDone && refreshAndPlay()) {
      autoRefreshDone = true;
      return;
    }
    showPlayError(message);
  }

  async function playItem(item) {
    if (!item) return;
    // A variant whose audio is a separate rendition is silent alone:
    // play its master instead (hls.js attaches the audio group), and
    // re-pin the chosen height when the manifest parses.
    if (item.meta && item.meta.parent && Array.isArray(item.meta.audio) && item.meta.audio.length) {
      item = { ...item, url: item.meta.parent, kind: 'm3u8' };
    }
    flushProgress();
    destroyHls();
    current = item;
    fatalCount = 0;
    autoRefreshDone = false;
    $('spinner').hidden = false;
    $('resume-prompt').hidden = true;
    $('play-error').hidden = true;

    // A discovered URL was captured with a specific Referer/Origin/Cookie.
    // Register that context with the server before loading anything.
    let ctxId = '';
    if (item.remote && item.ctx) {
      try {
        const data = await json('/api/stream/context', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ctx: item.ctx, url: item.url }),
        });
        ctxId = data.id || '';
      } catch (e) {}
    }
    if (current !== item) return; // user switched streams while registering

    const source = item.url || '';
    let isHls = ['hls', 'm3u8'].includes(item.kind)
      || (!item.kind && /\.m3u8(#|\?|$)/i.test(source));

    // The content type lies as often as the file name does: a host that
    // serves a playlist as "video/mp4" would make the browser refuse the
    // source with "not supported".  The body decides, so the first bytes
    // are asked for through the proxy.
    if (!isHls && item.remote) {
      try {
        const probe = await fetch('/api/proxy?url=' + encodeURIComponent(item.url)
          + (ctxId ? '&ctx=' + encodeURIComponent(ctxId) : ''),
          { headers: { Range: 'bytes=0-511' } });
        if (probe.ok) {
          const head = (await probe.text()).trimStart();
          if (head.startsWith('#EXTM3U')) isHls = true;
          else if ((probe.headers.get('content-type') || '').includes('mp2t')) {
            // A transport stream is one piece of a playlist, not a stream.
            showPlayError('This source is a video segment, not a playable stream.');
            return;
          }
        }
      } catch (e) {}
    }
    const url = isHls ? mediaUrl({ ...item, kind: 'm3u8' }, ctxId) : mediaUrl(item, ctxId);

    video.innerHTML = '';
    resetSubtitles();
    const addTrack = (src, label, lang, isDefault) => {
      const track = document.createElement('track');
      track.kind = 'subtitles'; track.label = label || 'Subtitles';
      track.srclang = lang || 'en';
      track.src = src;
      if (isDefault) track.default = true;
      video.appendChild(track);
      subtitleOptions.push({ label: track.label, kind: 'track', track });
      if (isDefault) subtitleIndex = subtitleOptions.length - 1;
    };
    if (item.subtitle) {
      addTrack('/media/' + encodeURI(item.subtitle), 'Subtitles', 'en', true);
    }
    for (const sub of (item.subtitles || [])) {
      const src = sub.url || sub.src;
      if (!src) continue;
      // A subtitle lives on its own host and refuses the video's referer,
      // so it is replayed with the context that was captured for *it*.
      let subCtxId = ctxId;
      if (sub.ctx) {
        try {
          const data = await json('/api/stream/context', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ctx: sub.ctx, url: src }),
          });
          subCtxId = data.id || ctxId;
        } catch (e) {}
      }
      addTrack(subtitleProxyUrl(src, subCtxId), sub.label || sub.lang || 'Subtitles',
        sub.lang || 'en', !!sub.default);
    }

    if (isHls && window.Hls && Hls.isSupported()) {
      streamBase = item.url || '';
      hls = new Hls({
        enableWorker: true, lowLatencyMode: false, backBufferLength: 90,
        maxBufferLength: 30,
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_e, data) => {
        subtitleOptions = subtitleOptions.filter((o) => o.kind !== 'hls');
        (data.subtitleTracks || []).forEach((t, i) => {
          subtitleOptions.push({
            label: t.name || t.lang || ('Track ' + (i + 1)),
            kind: 'hls', index: i, default: !!t.default,
          });
        });
        const preferred = subtitleOptions.findIndex((o) => o.kind === 'hls' && o.default);
        subtitleIndex = preferred >= 0 ? preferred : 0;
        applySubtitle();
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        levels = data.levels || [];
        if (item.height) {
          const idx = levels.findIndex((level) => level.height === item.height);
          if (idx >= 0) { try { hls.currentLevel = idx; } catch (e) {} }
        }
        buildPopup('quality');
        applySubtitle();
        $('spinner').hidden = true;
        startPlayback();
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        $('spinner').hidden = true;
        fatalCount++;
        const detail = String(data.details || '').toLowerCase();
        const forbidden = data.response && data.response.status === 403;
        if (forbidden) {
          handlePlaybackFailure('The stream URL expired before playback started.', true);
        } else if (fatalCount <= 2 && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          toast(`Network error - retrying (${fatalCount}/2)…`);
          try { hls.startLoad(); } catch (e) {}
        } else if (fatalCount === 1 && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          toast('Media error - recovering…');
          try { hls.recoverMediaError(); } catch (e) { showPlayError('Could not recover the media stream.'); }
        } else {
          const expired = /403|401|forbidden|expired|manifest/i.test(detail)
            || data.response?.status === 403;
          handlePlaybackFailure(expired
            ? 'The stream URL expired before playback could start.'
            : `Playback error: ${data.details || 'unknown'}`, expired);
        }
      });
    } else {
      video.src = url;
      video.addEventListener('loadedmetadata', () => { $('spinner').hidden = true; }, { once: true });
      video.addEventListener('error', () => handlePlaybackFailure(
        'The stream could not be opened. Its signed URL may have expired.', true
      ), { once: true });
      startPlayback();
    }

    document.title = `${item.title || item.name} · mediafinder`;
    renderDrawer();
    showControls();
  }

  function startPlayback() {
    const saved = progress[current && current.id];
    if (saved && saved.position > 5 && saved.duration &&
        Math.abs(video.duration - saved.duration) < saved.duration * 0.25) {
      $('resume-text').textContent = `Resume ${current.title} from ${formatTime(saved.position)}?`;
      $('resume-prompt').hidden = false;
      const yes = $('resume-yes'), no = $('resume-no');
      const done = () => {
        $('resume-prompt').hidden = true;
        yes.replaceWith(yes.cloneNode(true)); no.replaceWith(no.cloneNode(true));
      };
      $('resume-yes').onclick = () => { video.currentTime = saved.position; done(); video.play().catch(() => {}); };
      $('resume-no').onclick = () => { done(); video.play().catch(() => {}); };
      return;
    }
    video.play().catch(() => {});
  }

  function nextItem(direction = 1) {
    const list = current && current.series ? items.filter((i) => i.series === current.series) : items;
    if (!current || !list.length) return;
    const index = list.findIndex((i) => i.id === current.id);
    const target = list[index + direction];
    if (target) playItem(target); else toast(direction > 0 ? 'Last episode' : 'First episode');
  }

  function renderDrawer() {
    const list = current && current.series ? items.filter((i) => i.series === current.series) : [];
    $('drawer-title').textContent = current ? current.series || 'Episodes' : 'Episodes';
    $('drawer-list').innerHTML = list.length ? list.map((item) => {
      const ep = item.episode ? 'E' + String(item.episode).padStart(2, '0') : '▶';
      return `<div class="drawer-item ${item.id === (current && current.id) ? 'active' : ''}" data-id="${esc(item.id)}">
        <span class="drawer-num">${ep}</span><span>${esc(item.title || item.name)}</span></div>`;
    }).join('') : '<div class="muted" style="padding:12px">No local episodes for this stream.</div>';
    $('drawer-list').querySelectorAll('.drawer-item').forEach((el) =>
      el.addEventListener('click', () => {
        const item = items.find((i) => i.id === el.dataset.id);
        if (item) playItem(item);
      }));
  }

  $('episodes-btn').addEventListener('click', () => {
    renderDrawer();
    $('episode-drawer').hidden = !$('episode-drawer').hidden;
    showControls();
  });
  $('drawer-close').addEventListener('click', () => { $('episode-drawer').hidden = true; });
  $('play-error-dismiss').addEventListener('click', () => { $('play-error').hidden = true; });
  $('play-error-retry').addEventListener('click', () => {
    $('play-error').hidden = true;
    fatalCount = 0;
    if (current) playItem(current);
  });
  $('play-error-next').addEventListener('click', () => {
    $('play-error').hidden = true;
    fatalCount = 0;
    const urls = searchStreams.map((c) => c.url);
    const at = Math.max(0, urls.indexOf(current && current.url));
    const next = searchStreams.slice(at + 1).find((c) => c.url && c.url !== (current && current.url))
      || searchStreams.find((c) => c.url && c.url !== (current && current.url));
    if (!next) { toast('No other stream in this result'); return; }
    playRemote(next, (current && current.title) || 'Stream',
      (lastSearch && lastSearch.result) || null);
    toast('Trying another stream…');
  });
  $('play-error-refresh').addEventListener('click', () => {
    $('play-error').hidden = true;
    if (!lastSearch || !lastSearch.site) {
      toast('No search to refresh — run a new search first');
      showView('search');
      return;
    }
    autoPlayAfterSearch = true;
    $('search-site').value = lastSearch.site;
    $('search-query').value = lastSearch.query;
    showView('search');
    // Bypass the cache: the cached answer holds the expired token.
    runSearch({ no_cache: true });
  });

  function saveProgress() {
    if (!current || !isFinite(video.currentTime) || video.currentTime < 1) return;
    fetch('/api/progress', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: current.id, position: video.currentTime, duration: video.duration || 0 }),
    }).catch(() => {});
  }
  let saveTimer = setInterval(() => {
    if (current && !video.paused && video.currentTime > 1) saveProgress();
  }, 5000);
  function flushProgress() { if (current && video.currentTime > 1) saveProgress(); }
  window.addEventListener('pagehide', flushProgress);
  video.addEventListener('pause', saveProgress);
  video.addEventListener('ended', () => { saveProgress(); nextItem(1); });

  function showControls() {
    controls.classList.add('show');
    clearTimeout(controlsTimer);
    if (!video.paused) controlsTimer = setTimeout(() => {
      controls.classList.remove('show'); popup.hidden = true;
    }, 3200);
  }
  function toggleControls() {
    if (controls.classList.contains('show')) { controls.classList.remove('show'); popup.hidden = true; }
    else showControls();
  }
  function seekBy(seconds) {
    flashSeek((seconds > 0 ? '+' : '−') + Math.abs(seconds) + 's');
    if (!isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
    showControls();
  }
  function flashSeek(text) {
    const el = $('seek-flash');
    el.textContent = text; el.classList.add('show');
    clearTimeout(el._timer); el._timer = setTimeout(() => el.classList.remove('show'), 700);
  }
  function flashVolume(text) {
    const el = $('volume-flash');
    el.textContent = text; el.classList.add('show');
    clearTimeout(el._timer); el._timer = setTimeout(() => el.classList.remove('show'), 700);
  }
  function togglePlay() {
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
    showControls();
  }

  video.addEventListener('play', () => {
    $('play-icon').textContent = '❚❚';
    $('center-play').classList.remove('show');
    $('tap-hint').classList.add('hide');
    setTimeout(() => { $('tap-hint').hidden = true; }, 500);
    showControls();
  });
  video.addEventListener('pause', () => { $('play-icon').textContent = '▶'; $('center-play').classList.add('show'); showControls(); });
  video.addEventListener('waiting', () => { $('spinner').hidden = false; });
  video.addEventListener('playing', () => { $('spinner').hidden = true; });
  video.addEventListener('canplay', () => { $('spinner').hidden = true; });
  video.addEventListener('timeupdate', updateProgress);
  video.addEventListener('progress', updateProgress);
  video.addEventListener('durationchange', updateProgress);
  video.addEventListener('volumechange', () => {
    $('volume').value = video.volume;
    $('mute-icon').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
  });

  function updateProgress() {
    const duration = video.duration || 0, pos = video.currentTime || 0;
    const pct = duration ? (pos / duration) * 100 : 0;
    $('played').style.width = pct + '%';
    $('thumb').style.left = pct + '%';
    $('time').textContent = `${formatTime(pos)} / ${formatTime(duration)}`;
    $('progress').setAttribute('aria-valuenow', String(Math.round(pct)));
    if (video.buffered.length && duration) {
      $('buffered').style.width = Math.min(100, video.buffered.end(video.buffered.length - 1) / duration * 100) + '%';
    }
  }
  function seekFromPointer(event) {
    const rect = $('progress').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    if (isFinite(video.duration)) video.currentTime = ratio * video.duration;
    updateProgress();
  }
  $('progress').addEventListener('pointerdown', (e) => {
    $('progress').classList.add('dragging');
    $('progress').setPointerCapture(e.pointerId);
    seekFromPointer(e);
  });
  $('progress').addEventListener('pointermove', (e) => {
    if ($('progress').classList.contains('dragging')) seekFromPointer(e);
  });
  $('progress').addEventListener('pointerup', () => $('progress').classList.remove('dragging'));

  $('play-btn').addEventListener('click', togglePlay);
  $('back-btn').addEventListener('click', () => seekBy(-10));
  $('fwd-btn').addEventListener('click', () => seekBy(10));
  $('mute-btn').addEventListener('click', () => { video.muted = !video.muted; showControls(); });
  $('volume').addEventListener('input', (e) => {
    video.volume = Number(e.target.value); video.muted = video.volume === 0; showControls();
  });
  $('fullscreen-btn').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (stage.requestFullscreen) stage.requestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  });
  $('pip-btn').addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (video.requestPictureInPicture) await video.requestPictureInPicture();
      else toast('Picture-in-Picture not supported');
    } catch (e) { toast('Picture-in-Picture unavailable'); }
  });

  function openPopup(kind) {
    if (!popup.hidden && popup.dataset.kind === kind) { popup.hidden = true; return; }
    buildPopup(kind); popup.dataset.kind = kind; popup.hidden = false; showControls();
  }
  function buildPopup(kind) {
    if (kind === 'speed') {
      popup.innerHTML = [0.5, 0.75, 1, 1.25, 1.5, 2].map((s) =>
        `<button data-speed="${s}" class="${video.playbackRate === s ? 'active' : ''}">${s}×</button>`).join('');
      popup.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
        video.playbackRate = Number(btn.dataset.speed);
        $('speed-btn').textContent = video.playbackRate + '×';
        popup.hidden = true; showControls();
      }));
    } else {
      if (!hls || !levels.length) { popup.innerHTML = '<button disabled>Auto (native)</button>'; return; }
      const options = [{ label: 'Auto', level: -1 }].concat(levels.map((l, i) => ({ label: (l.height || '?') + 'p', level: i })));
      popup.innerHTML = options.map((o) =>
        `<button data-level="${o.level}" class="${hls.currentLevel === o.level ? 'active' : ''}">${o.label}</button>`).join('');
      popup.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
        hls.currentLevel = Number(btn.dataset.level);
        $('quality-btn').textContent = btn.textContent; popup.hidden = true; showControls();
      }));
    }
  }
  $('speed-btn').addEventListener('click', () => openPopup('speed'));
  $('quality-btn').addEventListener('click', () => openPopup('quality'));
  $('subtitle-btn').addEventListener('click', cycleSubtitles);

  // touch gestures
  gesture.addEventListener('click', () => { if (!('ontouchstart' in window)) toggleControls(); });
  gesture.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStart = { x: t.clientX, y: t.clientY, time: Date.now(), moved: false, baseVolume: video.volume, baseTime: video.currentTime };
  }, { passive: true });
  gesture.addEventListener('touchmove', (e) => {
    if (!touchStart || e.touches.length !== 1) return;
    const t = e.touches[0], dx = t.clientX - touchStart.x, dy = t.clientY - touchStart.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) touchStart.moved = true;
    if (Math.abs(dy) > Math.abs(dx) * 1.4 && Math.abs(dy) > 20) {
      video.volume = Math.max(0, Math.min(1, (touchStart.baseVolume ?? video.volume) - dy / 220));
      video.muted = video.volume === 0;
      flashVolume(`🔊 ${Math.round(video.volume * 100)}%`);
    } else if (Math.abs(dx) > 25 && isFinite(video.duration)) {
      const rect = stage.getBoundingClientRect();
      const target = Math.max(0, Math.min(video.duration, (touchStart.baseTime ?? video.currentTime) + dx / rect.width * video.duration));
      video.currentTime = target; flashSeek(formatTime(target));
    }
  }, { passive: true });
  gesture.addEventListener('touchend', (e) => {
    if (!touchStart) return;
    const now = Date.now(), t = e.changedTouches[0];
    if (!touchStart.moved) {
      const double = now - lastTap.time < 320 && Math.abs(t.clientX - lastTap.x) < 50 && Math.abs(t.clientY - lastTap.y) < 50;
      if (double) {
        const rect = stage.getBoundingClientRect();
        seekBy(t.clientX - rect.left < rect.width / 2 ? -10 : 10);
        lastTap = { time: 0, x: 0, y: 0 };
      } else {
        lastTap = { time: now, x: t.clientX, y: t.clientY };
        setTimeout(() => { if (lastTap.time === now) toggleControls(); }, 320);
      }
    }
    touchStart = null;
  }, { passive: true });

  // keyboard
  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    const key = e.key;
    if (key === ' ' || key.toLowerCase() === 'k') { e.preventDefault(); togglePlay(); }
    else if (key === 'ArrowLeft') { e.preventDefault(); seekBy(-5); }
    else if (key === 'ArrowRight') { e.preventDefault(); seekBy(5); }
    else if (key === 'ArrowUp') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); }
    else if (key === 'ArrowDown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); }
    else if (key.toLowerCase() === 'm') video.muted = !video.muted;
    else if (key.toLowerCase() === 'c') cycleSubtitles();
    else if (key.toLowerCase() === 'f') $('fullscreen-btn').click();
    else if (key.toLowerCase() === 'n') nextItem(1);
    else if (key.toLowerCase() === 'p') nextItem(-1);
    else if (/^[0-9]$/.test(key) && isFinite(video.duration)) video.currentTime = video.duration * (Number(key) / 10);
    showControls();
  });

  // ------------------------------------------------------------------ //
  // chrome + modals
  // ------------------------------------------------------------------ //

  $('global-search').addEventListener('input', () => { renderLibrary(); });
  $('series-filter').addEventListener('change', renderLibrary);
  $('season-filter').addEventListener('change', renderLibrary);

  $('settings-btn').addEventListener('click', () => {
    $('setting-site').value = settings.site;
    $('setting-quality').value = settings.quality;
    $('setting-fast').checked = settings.fast;
    $('settings-modal').hidden = false;
  });
  $('settings-close').addEventListener('click', () => {
    settings.site = $('setting-site').value.trim();
    settings.quality = $('setting-quality').value;
    settings.fast = $('setting-fast').checked;
    saveSettings();
    $('search-site').value = settings.site;
    $('search-quality').value = settings.quality;
    $('search-fast').checked = settings.fast;
    $('settings-modal').hidden = true;
  });

  const urlModal = $('url-modal');
  $('add-url-btn').addEventListener('click', () => { urlModal.hidden = false; $('url-input').focus(); });
  $('url-cancel').addEventListener('click', () => { urlModal.hidden = true; });
  urlModal.addEventListener('click', (e) => { if (e.target === urlModal) urlModal.hidden = true; });
  $('url-play').addEventListener('click', () => {
    const url = ($('url-input').value || '').trim();
    if (!/^https?:\/\//i.test(url)) { toast('Enter an http(s) URL'); return; }
    const name = ($('url-title').value || '').trim() || decodeURIComponent(url.split('/').pop() || 'Stream').slice(0, 60);
    const isHls = /\.m3u8(#|\?|$)/i.test(url);
    urlModal.hidden = true;
    $('url-input').value = ''; $('url-title').value = '';
    playItem({
      id: 'remote:' + encodeURIComponent(url), name, title: name, url,
      remote: true, kind: isHls ? 'hls' : 'file', series: 'Custom URLs',
      episode: null, season: null, subtitle: '',
    });
    showView('player');
  });

  document.addEventListener('touchstart', () => { video.muted = false; video.play().catch(() => {}); }, { once: true, passive: true });

  loadLibrary();
})();
