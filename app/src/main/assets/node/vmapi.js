'use strict';
/*
 * vmapi.js — embedded-build extraction service core.
 * Same strategy as vmextract.js (streamfind fast path, then generic
 * VM-browser harvest) but as a library function the TCP host calls.
 * The MITM proxy is started by main.js; opts.proxyPort/caPath point
 * at it.
 */
const fs = require('fs');
const path = require('path');

function isMediaUrl(u) {
  if (!u || typeof u !== 'string') return false;
  try {
    const x = new URL(u);
    if (/\.(m3u8|mp4|m4v|mov|webm|mpd)$/i.test(x.pathname)) return true;
    if (/\/proxy$/i.test(x.pathname) && /[?&]u=/.test(x.search)) return true;
    return false;
  } catch {
    return /\.(m3u8|mp4|m4v|mov|webm|mpd)(\?|#|$)/i.test(u) || /\/proxy\?u=/i.test(u);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function extract(targetUrl, opts) {
  opts = opts || {};
  const proxyPort = opts.proxyPort || 8899;
  const caPath = opts.caPath || null;
  const forceGeneric = !!opts.forceGeneric;
  const t0 = Date.now();
  const candidates = [];
  const seen = new Set();
  const push = (u, via) => {
    if (!u || typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
    if (seen.has(u)) return;
    seen.add(u);
    candidates.push({ url: u, via });
  };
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

  if (!targetUrl) return { ok: false, error: 'no url', candidates, subtitles: subs, ms: Date.now() - t0 };

  // ---- 1. declarative embed extractors (streamfind dispatcher) ----------
  if (!forceGeneric) {
    try {
      const sf = require('./vm/streamfind.js');
      if (sf.VIDRIFT_RE.test(targetUrl)) {
        const res = await sf.extractStreams(targetUrl, { proxyPort, caPath });
        for (const s of res.streams || []) {
          if (s && s.url) push(s.url, 'vm-streamfind:' + (s.provider || ''));
        }
        const hasDirect = candidates.some((c) => /\.m3u8(\?|$)/i.test(c.url));
        if (candidates.length && !hasDirect) {
          try {
            const { NetLayer } = require('./vm/vmnet.js');
            const net2 = new NetLayer({ proxyPort, caPath });
            const f2 = net2.makeFetch('vmapi-subs', null);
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
          } catch { /* subs probe optional */ }
        }
        if (candidates.length) return { ok: true, via: 'streamfind', candidates, subtitles: subs, ms: Date.now() - t0 };
      }
    } catch (e) { /* fall through to generic */ }
  }

  // ---- 2. generic VM browser ---------------------------------------------
  const acts = [];
  let browser = null;
  let page = null;
  try {
    const { VMBrowser } = require('./vm/vmbrowser.js');
    browser = new VMBrowser({ proxyPort, caPath, onActivity: (a) => acts.push(a) });
    page = await browser.newPage();
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch { /* harvest whatever fired */ }

    const deadline = Math.min(Date.now() + 12000, t0 + 11000);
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
            if (b) b.click();
          })()`);
        } catch { /* ignore */ }
      }
      await sleep(600);
    }

    if (!candidates.length) {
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
  } catch (e) {
    return { ok: candidates.length > 0, error: String((e && e.message) || e), candidates, subtitles: subs, activities: acts.length, ms: Date.now() - t0 };
  } finally {
    try { if (page) await page.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
  return { ok: candidates.length > 0, candidates, subtitles: subs, activities: acts.length, ms: Date.now() - t0 };
}

module.exports = { extract };
