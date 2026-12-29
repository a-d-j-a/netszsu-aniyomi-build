'use strict';
/*
 * streamfind.js — turn an embedded-player URL into direct stream (m3u8/mp4)
 * URLs. Pulls the playback token out of the embed page, calls the provider's
 * source API with it, and (optionally) walks the master m3u8 to its variants.
 *
 * All requests route through the API Catcher proxy (NetLayer), so the whole
 * extraction is captured like any other traffic.
 *
 * Currently: vidrift (embed.vidrift.net). Structured so more providers can be
 * added (cinesrc / vidsrc / generic token+source mining).
 */

const { NetLayer } = require('./vmnet.js');

let _net = null;
let _fetch = null;
function getNet(proxyPort, caPath) {
  if (!_net) _net = new NetLayer({ proxyPort: proxyPort || 8888, caPath: caPath || null });
  return _net;
}
// One cookie-managed fetch shared across the whole extraction, so the embed
// page's session cookie rides along on the source-API call (the API 403s
// without it). makeFetch keys the jar by pageId and reuses it per host.
function getFetch(proxyPort, caPath) {
  if (!_fetch) _fetch = getNet(proxyPort, caPath).makeFetch('streamfind', null);
  return _fetch;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
// Cloudflare's bot gate on vidrift's /api/source requires Client Hints — without
// sec-ch-ua it returns a 403 challenge even for otherwise-correct requests.
const CH = {
  'sec-ch-ua': '"Chromium";v="125", "Google Chrome";v="125", "Not.A/Brand";v="8"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
};

async function jfetch(fetchFn, url, opts) {
  opts = opts || {};
  const headers = Object.assign({ 'user-agent': UA, accept: opts.accept || '*/*' }, CH, opts.headers || {});
  const resp = await fetchFn(url, { method: opts.method || 'GET', headers, timeoutMs: opts.timeoutMs || 20000 });
  let text = '';
  try { text = await resp.text(); } catch { /* ignore */ }
  return { status: resp.status, headers: resp.headers, text };
}

const VIDRIFT_RE = /embed\.vidrift\.net\/embed\/(movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?/i;

// vidrift: embed page -> playbackToken -> /api/source/{type}/{id}[/{s}/{e}]
async function extractVidrift(embedUrl, opts) {
  opts = opts || {};
  const parent = opts.parent || 'dacify.net';
  const hevc = opts.hevc === false ? '0' : '1';
  const m = VIDRIFT_RE.exec(embedUrl);
  if (!m) throw new Error('not a vidrift embed url: ' + embedUrl);
  const type = m[1].toLowerCase(), id = m[2], season = m[3], episode = m[4];
  const n = getFetch(opts.proxyPort, opts.caPath);

  // 1. embed page -> playbackToken (server-rendered in embedMeta).
  // Cloudflare 403s bare requests; must look like a real iframe navigation.
  const page = await jfetch(n, embedUrl, {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    headers: {
      referer: 'https://' + parent + '/',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'cross-site',
      'upgrade-insecure-requests': '1',
    },
  });
  if (page.status < 200 || page.status >= 400) throw new Error('embed page HTTP ' + page.status);
  const tm = /"playbackToken"\s*:\s*"([^"]+)"/.exec(page.text);
  if (!tm) throw new Error('no playbackToken found in embed page');
  const token = tm[1];

  // 2. source API per provider (bigbang returns direct m3u8; others may 502/fallback)
  const sourcePath = (type === 'tv' && season && episode) ? 'tv/' + id + '/' + season + '/' + episode : 'movie/' + id;
  const providers = opts.providers || ['atlas', 'vela', 'bigbang', 'cinemaos', 'orion'];
  const streams = [];
  const providerResults = {};
  for (const provider of providers) {
    const apiUrl = 'https://embed.vidrift.net/api/source/' + sourcePath +
      '?token=' + encodeURIComponent(token) +
      '&provider=' + encodeURIComponent(provider) +
      '&parent=' + encodeURIComponent(parent) +
      '&hevc=' + hevc;
    try {
      const ar = await jfetch(n, apiUrl, {
        accept: 'application/json, text/plain, */*',
        headers: {
          'x-embed-parent': 'https://' + parent,
          referer: embedUrl,
          'accept-language': 'en-US,en;q=0.9',
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
        },
      });
      providerResults[provider] = ar.status;
      if (ar.status >= 200 && ar.status < 300) {
        let j;
        try { j = JSON.parse(ar.text); } catch { continue; }
        if (j && j.success && Array.isArray(j.streams)) {
          for (const s of j.streams) {
            streams.push({
              provider: s.provider || provider, type: s.type || 'hls',
              label: s.label || '', index: s.index,
              url: s.url || s.proxyUrl || '', quality: s.quality || s.maxRes || null,
            });
          }
        }
      }
    } catch (e) { providerResults[provider] = 'err: ' + String(e.message).slice(0, 60); }
  }
  // prefer direct m3u8 urls over proxy ones
  streams.sort((a, b) => (/\.m3u8/i.test(b.url) ? 1 : 0) - (/\.m3u8/i.test(a.url) ? 1 : 0));
  return { embed: embedUrl, type, id, season: season || null, episode: episode || null, token, sourcePath, parent, streams, providerResults };
}

// Walk a master m3u8 -> variant playlists (resolution / bandwidth / url).
async function traceM3u8(masterUrl, referer, opts) {
  const n = getFetch((opts || {}).proxyPort, (opts || {}).caPath);
  const r = await jfetch(n, masterUrl, {
    accept: '*/*',
    headers: Object.assign({
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'cross-site',
      'origin': 'https://embed.vidrift.net',
    }, referer ? { referer } : {}),
  });
  if (r.status < 200 || r.status >= 400) return { url: masterUrl, status: r.status, error: 'm3u8 HTTP ' + r.status };
  const text = r.text;
  const base = masterUrl.slice(0, masterUrl.lastIndexOf('/') + 1);
  const lines = text.split('\n');
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /#EXT-X-STREAM-INF:\s*([^\n]+)/.exec(lines[i]);
    if (m && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      const attrs = m[1];
      const resolution = (/RESOLUTION=(\d+x\d+)/.exec(attrs) || [])[1] || '';
      const bandwidth = (/BANDWIDTH=(\d+)/.exec(attrs) || [])[1] || '';
      let u = lines[i + 1].trim();
      try { u = new URL(u, base).toString(); } catch { /* keep raw */ }
      variants.push({ resolution, bandwidth: bandwidth ? +bandwidth : 0, url: u });
    }
  }
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  const segmentCount = (text.match(/#EXTINF/g) || []).length;
  // audio/subtitle groups present?
  const audios = (text.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) || []).length;
  const subs = (text.match(/#EXT-X-MEDIA:TYPE=SUBTITLES/g) || []).length;
  return { url: masterUrl, status: r.status, isMaster: variants.length > 0, variants, segmentCount, audioTracks: audios, subtitleTracks: subs };
}

// Generic dispatcher. Add more providers here.
async function extractStreams(url, opts) {
  if (VIDRIFT_RE.test(url)) return extractVidrift(url, opts);
  throw new Error('no extractor for this embed yet: ' + url);
}

module.exports = { extractStreams, extractVidrift, traceM3u8, VIDRIFT_RE };