'use strict';
/*
 * vmextract.js — mediafinder glue around the copied VM browser
 * (vmbrowser.js / vmdom.js / vmnet.js / streamfind.js, copied verbatim
 * from api-catcher — those files are NOT modified here).
 *
 * Usage: node vmextract.js <url>
 * Env:   MF_VM_PROXY (default 8888) — local capture/MITM proxy the VM's
 *        NetLayer tunnels through. Many origins (e.g. vidrift behind
 *        Cloudflare) only pass when forwarded by that proxy, so when it
 *        is unreachable we fail fast and the caller falls back.
 *        MF_VM_CA — CA pem for the proxy (default ~/.api-catcher/ca/ca.pem).
 *        MF_VM_DEBUG=1 — mirror diagnostics to stderr.
 *
 * Strategy (generic):
 *   1. Known embed hosts with a declarative extractor (streamfind):
 *      pull the playback token + call the source API directly.
 *   2. Otherwise drive the VM browser like a real user: load the page,
 *      let its JS mint tokens / call source APIs / load manifests, and
 *      harvest media URLs from captured network activity, replayed
 *      JSON API responses, and the DOM (video/source elements).
 *
 * Stdout: one JSON line {ok, ms, candidates:[{url, via}], activities}.
 */

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEBUG = !!process.env.MF_VM_DEBUG;
const dbg = (...a) => { if (DEBUG) console.error('[vmextract]', ...a); };

const targetUrl = process.argv[2] || '';
const PROXY_PORT = parseInt(process.env.MF_VM_PROXY || '8888', 10) || 8888;

function defaultCa() {
  const cands = [
    process.env.MF_VM_CA,
    path.join(os.homedir(), '.api-catcher', 'ca', 'ca.pem'),
    path.join(__dirname, 'ca.pem'),
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch { /* ignore */ } }
  return null;
}

function proxyUp(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (v) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1200, () => done(false));
  });
}

function isMediaUrl(u) {
  if (!u || typeof u !== 'string') return false;
  try {
    const x = new URL(u);
    if (/\.(m3u8|mp4|m4v|mov|webm|mpd)$/i.test(x.pathname)) return true;
    if (/\/manifest\//i.test(x.pathname)) return true;
    if (/\/proxy$/i.test(x.pathname) && /[?&]u=/.test(x.search)) return true;
    return false;
  } catch {
    return /\.(m3u8|mp4|m4v|mov|webm|mpd)(\?|#|$)/i.test(u) || /\/proxy\?u=/i.test(u);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const t0 = Date.now();
  const candidates = [];
  const traffic = [];
  let trafficBytes = 0;
  const seen = new Set();
  const push = (u, via) => {
    if (!u || typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
    if (seen.has(u)) return;
    seen.add(u);
    candidates.push({ url: u, via });
  };
  const finish = (extra) => {
    const out = Object.assign(
      { ok: candidates.length > 0, ms: Date.now() - t0, candidates },
      extra || {},
    );
    if (traffic.length && out.traffic === undefined) out.traffic = traffic;
    // Exit on drain: process.exit() right after write() truncates
    // piped stdout at 64KB, silently losing large payloads (traffic).
    let exited = false;
    const doExit = () => { if (!exited) { exited = true; process.exit(0); } };
    try { process.stdout.write(JSON.stringify(out) + '\n', doExit); } catch { doExit(); }
    setTimeout(doExit, 2000).unref();
  };

  if (!targetUrl) finish({ error: 'no url' });
  if (!(await proxyUp(PROXY_PORT))) {
    dbg('proxy', PROXY_PORT, 'down — failing fast');
    finish({ error: 'vm-proxy-down' });
  }
  const caPath = defaultCa();

  // Record NetLayer traffic at the prototype boundary (glue patch —
  // vmnet.js itself is untouched) so BOTH strategies' API calls
  // (streamfind's direct fetches and the VM browser's) are captured
  // for the learner and replayed over plain HTTPS.
  try {
    const { NetLayer: _NL } = require('./vmnet.js');
    if (_NL && _NL.prototype && _NL.prototype.request && !_NL.prototype.__mfTrafficWrapped) {
      const _origReq = _NL.prototype.request;
      _NL.prototype.request = async function (opts) {
        const res = await _origReq.call(this, opts);
        try {
          if (traffic.length < 40 && trafficBytes < 1200000) {
            const ct = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
            const bodyBuf = res.body || Buffer.alloc(0);
            const isText = /json|text|html|xml|javascript|mpegurl|vnd\.apple/.test(ct) || !ct;
            if (isText && bodyBuf.length < 600000) {
              const txt = bodyBuf.toString('utf8').slice(0, 160000);
              trafficBytes += txt.length;
              traffic.push({
                url: res.url || opts.url,
                method: (opts.method || 'GET').toUpperCase(),
                status: res.status,
                contentType: ct,
                postData: opts.body ? String(opts.body).slice(0, 4000) : '',
                body: txt,
              });
            }
          }
        } catch { /* ignore */ }
        return res;
      };
      _NL.prototype.__mfTrafficWrapped = true;
    }
  } catch (e) { dbg('traffic wrap failed:', e && e.message); }

  // ---- 1. declarative embed extractors (streamfind dispatcher) ----------
  const subs = [];
  const subSeen = new Set();
  const normSub = (o) => {
    if (typeof o === 'string') return /^https?:\/\//i.test(o) ? { url: o, label: '', lang: '' } : null;
    if (!o || typeof o !== 'object') return null;
    const u = o.url || o.file || o.src || o.link || o.download || o.href || '';
    if (!/^https?:\/\//i.test(u)) return null;
    const lang = String(o.lang || o.language || o.code || o.locale || '');
    return { url: u, label: String(o.label || o.name || o.title || lang || ''), lang };
  };
  const pushSub = (o) => {
    const s = normSub(o);
    if (s && !subSeen.has(s.url)) { subSeen.add(s.url); subs.push(s); }
  };
  try {
    const sf = require('./streamfind.js');
    if (sf.VIDRIFT_RE.test(targetUrl)) {
      const res = await sf.extractStreams(targetUrl, { proxyPort: PROXY_PORT, caPath });
      for (const s of res.streams || []) {
        if (s && s.url) push(s.url, 'vm-streamfind:' + (s.provider || ''));
      }
      dbg('streamfind ->', candidates.length, 'candidate(s)', JSON.stringify(res.providerResults || {}));
      // Subtitle lists ride on the source JSON but streamfind drops
      // them; when no direct manifest came back (the resolver can
      // harvest renditions from those itself), ask the direct
      // providers explicitly — BigBang is the known subs carrier.
      const hasDirect = candidates.some((c) => /\.m3u8(\?|$)/i.test(c.url));
      if (candidates.length && !hasDirect) {
        try {
          const { NetLayer } = require('./vmnet.js');
          const net2 = new NetLayer({ proxyPort: PROXY_PORT, caPath });
          const f2 = net2.makeFetch('vmextract-subs', null);
          const UA2 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
          const CH2 = { 'sec-ch-ua': '"Chromium";v="125", "Google Chrome";v="125", "Not.A/Brand";v="8"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"' };
          const pageR = await f2(targetUrl, { headers: { 'user-agent': UA2, accept: 'text/html,*/*;q=0.8', referer: 'https://dacify.net/', 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', ...CH2 } });
          const pageT = await pageR.text();
          const tok = /"playbackToken"\s*:\s*"([^"]+)"/.exec(pageT);
          const parentM = /"parent"\s*:\s*"([^"]+)"/.exec(pageT);
          const parent = (parentM && parentM[1]) || 'dacify.net';
          if (tok) {
            for (const prov of ['bigbang', 'cinemaos', 'orion']) {
              const apiU = 'https://embed.vidrift.net/api/source/' + res.sourcePath +
                '?token=' + encodeURIComponent(tok[1]) +
                '&provider=' + prov + '&parent=' + encodeURIComponent(parent) + '&hevc=1';
              try {
                const sr = await f2(apiU, { headers: { 'user-agent': UA2, accept: 'application/json, text/plain, */*', 'x-embed-parent': 'https://' + parent, referer: targetUrl, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin', ...CH2 } });
                const sj = JSON.parse(await sr.text());
                for (const s of sj.subtitles || []) pushSub(s);
                if (subs.length) break;
              } catch { /* provider down */ }
            }
          }
        } catch (e) { dbg('subs probe failed:', e && e.message); }
      }
      if (candidates.length) finish({ via: 'streamfind', subtitles: subs });
    }
  } catch (e) {
    dbg('streamfind failed:', e && e.message);
  }

  // ---- 2. generic VM browser ---------------------------------------------
  const acts = [];
  let browser = null;
  let page = null;
  try {
    const { VMBrowser } = require('./vmbrowser.js');
    browser = new VMBrowser({
      proxyPort: PROXY_PORT,
      caPath,
      onActivity: (a) => acts.push(a),
    });

    page = await browser.newPage();
    page.on('pageerror', (e) => dbg('pageerror:', String(e.message).slice(0, 160)));
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (e) {
      dbg('goto:', e && e.message);
    }

    const budgetMs = Math.max(8000, parseInt(process.env.MF_VM_TIMEOUT_MS || '11000', 10) || 11000);
    const deadline = Math.min(Date.now() + budgetMs, t0 + budgetMs);
    let clicked = false;
    while (Date.now() < deadline) {
      for (const a of acts) {
        if (a && a.url && a.status >= 200 && a.status < 400 && isMediaUrl(a.url)) {
          push(a.url, 'vm-browser-activity');
        }
      }
      if (candidates.length) break;
      if (!clicked && Date.now() - t0 > 2500) {
        clicked = true;
        try {
          await page.evaluate(`(() => {
            const b = [...document.querySelectorAll('button, a, [role="button"]')]
              .find(el => /play|watch now|start/i.test(el.textContent || ''));
            if (b) { b.click(); return; }
            const mp = document.querySelector('media-player');
            if (mp) {
              try {
                const sb = mp.shadowRoot && mp.shadowRoot.querySelector('button[aria-label*="Play" i], button');
                if (sb) { sb.click(); return; }
              } catch (e) {}
              try { if (typeof mp.play === 'function') { mp.play(); return; } } catch (e) {}
              try { mp.click(); return; } catch (e) {}
            }
            const v = document.querySelector('video');
            if (v && typeof v.play === 'function') { try { v.play(); } catch (e) {} }
          })()`);
        } catch { /* ignore */ }
      }
      await sleep(600);
    }

    if (!candidates.length) {
      // Replay captured JSON API GETs in-page (session/cookies ride along)
      // and mine them for media URLs (proxyUrl/url/file/... fields).
      const replayUrls = [...new Set(
        acts
          .filter((a) => a && a.url && a.method === 'GET' && a.status >= 200 && a.status < 400 && a.url.includes('/api/'))
          .map((a) => a.url),
      )].slice(0, 4);
      for (const u of replayUrls) {
        let txt = '';
        try {
          txt = await page.evaluate(
            async (url) => {
              try {
                const r = await fetch(url, { headers: { accept: 'application/json, text/plain, */*' } });
                return await r.text();
              } catch (e) { return ''; }
            },
            u,
          );
        } catch { txt = ''; }
        if (!txt) continue;
        let data = null;
        try { data = JSON.parse(txt); } catch { continue; }
        const walk = (node, key, depth) => {
          if (depth > 6 || node == null) return;
          if (key === 'subtitles' && Array.isArray(node)) {
            for (const s of node) pushSub(s);
          }
          if (typeof node === 'string') {
            if (/^https?:\/\//i.test(node) && (isMediaUrl(node) || key === 'proxyUrl' || /\/proxy\?u=/i.test(node))) {
              push(node, 'vm-browser-replay');
            }
            return;
          }
          if (Array.isArray(node)) { node.forEach((v) => walk(v, key, depth + 1)); return; }
          if (typeof node === 'object') {
            for (const [k, v] of Object.entries(node)) walk(v, k, depth + 1);
          }
        };
        walk(data, '', 0);
        if (candidates.length) break;
      }
    }

    if (!candidates.length) {
      // DOM scan: video/source elements + manifest URLs in markup/scripts.
      try {
        const domUrls = await page.evaluate(`(() => {
          const out = [];
          const push = (s) => { if (s && /^https?:/i.test(s)) out.push(s); };
          document.querySelectorAll('video, source').forEach((el) => {
            push(el.src || el.currentSrc || el.getAttribute('src'));
            push(el.poster);
          });
          const html = document.documentElement ? document.documentElement.innerHTML : '';
          (html.match(/https?:[^"'\\s]+\\.(?:m3u8|mp4|mpd)[^"'\\s]*/gi) || []).slice(0, 10).forEach(push);
          (html.match(/https?:[^"'\\s]*\\/proxy\\?u=[^"'\\s]+/gi) || []).slice(0, 10).forEach(push);
          return out;
        })()`);
        for (const u of domUrls || []) {
          if (isMediaUrl(u)) push(u, 'vm-browser-dom');
        }
      } catch { /* ignore */ }
    }
    dbg('vm browser done:', Date.now() - t0, 'ms,', candidates.length, 'candidate(s),', acts.length, 'activities');
  } catch (e) {
    dbg('vm browser failed:', e && e.stack || e);
  } finally {
    try { if (page) await page.close(); } catch { /* ignore */ }
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
  finish({ activities: acts.length, subtitles: subs, traffic });
})().catch((e) => {
  try {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message || e), candidates: [] }) + '\n');
  } catch { /* ignore */ }
  process.exit(0);
});
