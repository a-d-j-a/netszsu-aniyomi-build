'use strict';
/*
 * vmnet.js — network layer for the API Catcher virtual browser.
 * Everything (fetch / XHR / WebSocket / beacons / resources) is routed
 * through the API Catcher proxy using plain http/net/tls — zero deps —
 * so every request the page makes is captured by the engine.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const crypto = require('crypto');
const { EventTarget, Event, MessageEvent, ProgressEvent } = require('./vmdom.js');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ------------------------------------------------------------------ helpers
// Decode a chunked transfer-body: <hex-size>\r\n<data>\r\n … 0\r\n[\r\n]
// Returns {body, complete, parsed}: complete = saw the terminating 0-chunk,
// parsed = the buffer actually had chunk framing.
function dechunk(buf) {
  const out = [];
  let i = 0;
  let sawChunk = false;
  let complete = false;
  while (i < buf.length) {
    const ci = buf.indexOf('\r\n', i);
    if (ci < 0) break;
    const line = buf.slice(i, ci).toString('latin1').split(';')[0].trim();
    const size = parseInt(line, 16);
    if (isNaN(size) || size < 0) break; // not chunked framing — give up
    sawChunk = true;
    i = ci + 2;
    if (size === 0) { complete = true; break; } // last chunk (trailers follow; ignore)
    if (i + size > buf.length) { out.push(buf.slice(i)); break; } // truncated stream
    out.push(buf.slice(i, i + size));
    i += size + 2; // skip trailing CRLF
  }
  return { body: sawChunk ? Buffer.concat(out) : buf, complete, parsed: sawChunk };
}

function parseSetCookie(headerValue, url) {
  const out = { name: '', value: '', expires: null, path: '/', domain: '', secure: false, httpOnly: false, sameSite: '' };
  try {
    const parts = String(headerValue).split(';').map((s) => s.trim());
    const [nv, ...rest] = parts;
    const eq = nv.indexOf('=');
    if (eq < 0) return null;
    out.name = nv.slice(0, eq).trim();
    out.value = nv.slice(eq + 1).trim();
    for (const attr of rest) {
      const [k, v] = attr.split('=');
      const key = (k || '').trim().toLowerCase();
      const val = (v || '').trim();
      if (key === 'expires') { const d = new Date(val); if (!isNaN(d)) out.expires = d.getTime(); }
      else if (key === 'max-age') { const s = parseInt(val, 10); if (!isNaN(s)) out.expires = Date.now() + s * 1000; }
      else if (key === 'path' && val) out.path = val;
      else if (key === 'domain' && val) out.domain = val.replace(/^\./, '');
      else if (key === 'secure') out.secure = true;
      else if (key === 'httponly') out.httpOnly = true;
      else if (key === 'samesite') out.sameSite = val;
    }
    if (!out.domain) { try { out.domain = new URL(url).hostname; } catch { /* ignore */ } }
    return out.name ? out : null;
  } catch { return null; }
}

class CookieJar {
  constructor() { this.cookies = new Map(); } // hostname → Map<name, cookie>
  _hostMatch(hostname, domain) {
    if (!domain) return true;
    return hostname === domain || hostname.endsWith('.' + domain);
  }
  setFromResponse(url, headers) {
    const raw = headers['set-cookie'];
    if (!raw) return;
    let host = '';
    try { host = new URL(url).hostname; } catch { return; }
    const list = Array.isArray(raw) ? raw : [raw];
    for (const h of list) {
      const c = parseSetCookie(h, url);
      if (!c) continue;
      if (!this._hostMatch(host, c.domain)) continue;
      if (!this.cookies.has(host)) this.cookies.set(host, new Map());
      const jar = this.cookies.get(host);
      if (c.expires && c.expires < Date.now()) jar.delete(c.name);
      else jar.set(c.name, c);
    }
  }
  headerFor(url) {
    let host = '';
    let secure = false;
    try { const u = new URL(url); host = u.hostname; secure = u.protocol === 'https:'; } catch { return ''; }
    const parts = [];
    for (const [h, jar] of this.cookies) {
      if (!this._hostMatch(host, h === '' ? '' : h)) continue;
      if (h !== host && !host.endsWith('.' + h)) continue;
      for (const c of jar.values()) {
        if (c.secure && !secure) continue;
        if (c.expires && c.expires < Date.now()) continue;
        parts.push(c.name + '=' + c.value);
      }
    }
    return parts.join('; ');
  }
}

// ------------------------------------------------------------------ headers
class HeadersLite {
  constructor(init) {
    this._map = new Map(); // lowerName → {name, value}
    if (!init) return;
    if (typeof init.forEach === 'function' && !Array.isArray(init)) {
      init.forEach((v, k) => this.append(k, v));
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.append(k, v);
    } else if (typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) this.append(k, v);
    }
  }
  _key(k) { return String(k).toLowerCase(); }
  get(k) { const e = this._map.get(this._key(k)); return e ? e.value : null; }
  set(k, v) { this._map.set(this._key(k), { name: String(k), value: String(v) }); }
  has(k) { return this._map.has(this._key(k)); }
  append(k, v) {
    const key = this._key(k);
    const e = this._map.get(key);
    if (e) e.value += ', ' + v;
    else this._map.set(key, { name: String(k), value: String(v) });
  }
  delete(k) { this._map.delete(this._key(k)); }
  forEach(fn, thisArg) { for (const e of this._map.values()) fn.call(thisArg, e.value, e.name, this); }
  keys() { return this._map.values ? [...this._map.values()].map((e) => e.name)[Symbol.iterator]() : [][Symbol.iterator](); }
  entries() { return [...this._map.values()].map((e) => [e.name, e.value])[Symbol.iterator](); }
  values() { return [...this._map.values()].map((e) => e.value)[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  get size() { return this._map.size; }
  toString() { return [...this.entries()].map(([k, v]) => k + ': ' + v).join('\r\n'); }
}

// ------------------------------------------------------------------ body bits
class BlobLite {
  constructor(parts, options) {
    const bufs = [];
    for (const p of parts || []) {
      if (typeof p === 'string') bufs.push(Buffer.from(p, 'utf8'));
      else if (Buffer.isBuffer(p)) bufs.push(p);
      else if (p instanceof ArrayBuffer) bufs.push(Buffer.from(p));
      else if (ArrayBuffer.isView(p)) bufs.push(Buffer.from(p.buffer, p.byteOffset, p.byteLength));
      else if (p && typeof p === 'object' && 'data' in p) bufs.push(Buffer.from(String(p.data), 'utf8')); // our Text
    }
    this._buf = Buffer.concat(bufs);
    this.type = (options && options.type) || '';
    this.size = this._buf.length;
  }
  text() { return Promise.resolve(this._buf.toString('utf8')); }
  arrayBuffer() {
    const ab = new ArrayBuffer(this._buf.length);
    new Uint8Array(ab).set(this._buf);
    return Promise.resolve(ab);
  }
  slice(start, end, type) {
    const b = new BlobLite([this._buf.slice(start || 0, end)], { type: type || this.type });
    return b;
  }
  stream() { throw new Error('Blob.stream not supported'); }
}

class FileReaderLite extends EventTarget {
  readAsText(blob) {
    Promise.resolve(blob.text()).then((t) => {
      this.result = t;
      this.readyState = 2;
      this.dispatchEvent(new ProgressEvent('load', {}));
      this.dispatchEvent(new ProgressEvent('loadend', {}));
      if (this.onload) this.onload({ target: this });
      if (this.onloadend) this.onloadend({ target: this });
    });
  }
  readAsDataURL(blob) {
    Promise.resolve(blob.arrayBuffer()).then((ab) => {
      this.result = 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + Buffer.from(ab).toString('base64');
      this.dispatchEvent(new ProgressEvent('load', {}));
      this.dispatchEvent(new ProgressEvent('loadend', {}));
      if (this.onload) this.onload({ target: this });
    });
  }
  readAsArrayBuffer(blob) {
    Promise.resolve(blob.arrayBuffer()).then((ab) => {
      this.result = ab;
      this.dispatchEvent(new ProgressEvent('load', {}));
      this.dispatchEvent(new ProgressEvent('loadend', {}));
      if (this.onload) this.onload({ target: this });
    });
  }
  abort() { this.readyState = 2; }
}

// ------------------------------------------------------------------ response
class ResponseLite {
  constructor(status, statusText, headers, bodyBuf, url) {
    this.status = status;
    this.statusText = statusText || '';
    this.headers = headers;
    this._buf = bodyBuf || Buffer.alloc(0);
    this.url = url || '';
    this.ok = status >= 200 && status < 300;
    this.redirected = false;
    this.type = 'basic';
    this.bodyUsed = false;
  }
  async text() { this.bodyUsed = true; return this._buf.toString('utf8'); }
  async json() { this.bodyUsed = true; return JSON.parse(this._buf.toString('utf8')); }
  async arrayBuffer() {
    this.bodyUsed = true;
    const ab = new ArrayBuffer(this._buf.length);
    new Uint8Array(ab).set(this._buf);
    return ab;
  }
  async blob() { this.bodyUsed = true; return new BlobLite([this._buf], { type: this.headers.get('content-type') || '' }); }
  clone() { return new ResponseLite(this.status, this.statusText, this.headers, this._buf, this.url); }
  get body() { return null; }
}

// ------------------------------------------------------------------ net core
class NetLayer {
  constructor(opts) {
    opts = opts || {};
    this.proxyHost = opts.proxyHost || '127.0.0.1';
    this.proxyPort = opts.proxyPort || 8888;
    this.caPath = opts.caPath || null; // our MITM CA → verify origins properly
    this.jars = new Map(); // per-page cookie jars handled by caller; this is a default
    this.userAgent = opts.userAgent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
    this.maxBody = opts.maxBody || 8 * 1024 * 1024;
    this.track = opts.track || null; // fn(promise) → for network-idle
    this.onActivity = opts.onActivity || null; // fn({type, url, method, status})
    this._trackers = new Map(); // pageId → fn(promise)
  }

  setTracker(pageId, fn) { this._trackers.set(pageId, fn); }
  trackerFor(pageId) { return this._trackers.get(pageId) || null; }
  _trackFor(pageId, promise) {
    const t = this.trackerFor(pageId);
    if (t) t(promise);
    return promise;
  }

  jarFor(pageId) {
    if (!this._jars) this._jars = new Map();
    if (!this._jars.has(pageId)) this._jars.set(pageId, new CookieJar());
    return this._jars.get(pageId);
  }

  // Core request. Returns {status, statusText, headers (HeadersLite), body (Buffer), url (final)}
  request(opts) {
    // opts: {url, method, headers (plain object), body (Buffer|string|null), signal, timeoutMs, redirect='follow', hops}
    const self = this;
    return new Promise((resolve, reject) => {
      let url;
      try { url = new URL(opts.url); } catch { return reject(new TypeError('Invalid URL: ' + opts.url)); }
      const method = (opts.method || 'GET').toUpperCase();
      const isHttp = url.protocol === 'http:';
      const isHttps = url.protocol === 'https:';
      if (!isHttp && !isHttps) return reject(new TypeError('Unsupported protocol: ' + url.protocol));
      const hops = opts.hops || 0;
      if (hops > 10) return reject(new Error('Too many redirects'));

      let settled = false;
      let req = null;
      const done = (fn, arg) => { if (!settled) { settled = true; cleanup(); fn(arg); } };
      const onAbort = () => {
        try { if (req) req.destroy(); } catch { /* ignore */ }
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        done(reject, err);
      };
      const cleanup = () => { if (opts.signal) opts.signal.removeEventListener('abort', onAbort); };
      if (opts.signal) {
        if (opts.signal.aborted) return onAbort();
        opts.signal.addEventListener('abort', onAbort);
      }

      const headers = Object.assign({}, opts.headers);
      const lowerHeaders = {};
      for (const k of Object.keys(headers)) lowerHeaders[k.toLowerCase()] = k;
      const setHeader = (k, v) => { headers[lowerHeaders[k.toLowerCase()] || k] = v; };
      if (!lowerHeaders['user-agent']) setHeader('user-agent', self.userAgent);
      if (!lowerHeaders['accept-encoding']) setHeader('accept-encoding', 'gzip, deflate, br');
      // Cloudflare bot gates (e.g. vidrift /api/source) require Client Hints;
      // without sec-ch-ua these 403-challenge node requests that curl passes.
      if (!lowerHeaders['sec-ch-ua']) setHeader('sec-ch-ua', '"Chromium";v="125", "Google Chrome";v="125", "Not.A/Brand";v="8"');
      if (!lowerHeaders['sec-ch-ua-mobile']) setHeader('sec-ch-ua-mobile', '?0');
      if (!lowerHeaders['sec-ch-ua-platform']) setHeader('sec-ch-ua-platform', '"Windows"');

      const send = (socketFactory) => {
        socketFactory((socket, targetHost, targetPort) => {
          // build the HTTP request over the (possibly tunneled) socket
          const path = isHttp && !self._tunneled(url)
            ? url.href // absolute-form for plain http through proxy
            : (url.pathname + (url.search || ''));
          const reqHeaders = Object.assign({}, headers);
          if (!lowerHeaders['host']) reqHeaders['Host'] = url.host;
          const headerStr = Object.entries(reqHeaders)
            .map(([k, v]) => k + ': ' + v).join('\r\n');
          const reqLine = method + ' ' + path + ' HTTP/1.1\r\n';
          socket.write(reqLine + headerStr + '\r\n\r\n');
          if (opts.body != null) socket.write(opts.body);

          let buf = Buffer.alloc(0);
          let headerEnd = -1;
          let resHeaders = null;
          let status = 0, statusText = '';
          const timeout = opts.timeoutMs ? setTimeout(() => {
            try { socket.destroy(); } catch { /* ignore */ }
            const err = new Error('timeout');
            err.name = 'TimeoutError';
            done(reject, err);
          }, opts.timeoutMs) : null;

          socket.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (headerEnd < 0) {
              const idx = buf.indexOf('\r\n\r\n');
              if (idx < 0) {
                if (buf.length > 64 * 1024) { try { socket.destroy(); } catch {} done(reject, new Error('header too large')); }
                return;
              }
              headerEnd = idx;
              const head = buf.slice(0, idx).toString('latin1').split('\r\n');
              const sm = /^HTTP\/\d\.\d\s+(\d{3})\s*(.*)$/.exec(head[0] || '');
              status = sm ? parseInt(sm[1], 10) : 0;
              statusText = sm ? sm[2] : '';
              resHeaders = new HeadersLite();
              for (let i = 1; i < head.length; i++) {
                const ci = head[i].indexOf(':');
                if (ci > 0) resHeaders.append(head[i].slice(0, ci).trim(), head[i].slice(ci + 1).trim());
              }
              // redirect?
              if ([301, 302, 303, 307, 308].includes(status) && resHeaders.get('location')) {
                let nextUrl;
                try { nextUrl = new URL(resHeaders.get('location'), url).href; } catch { nextUrl = null; }
                try { socket.destroy(); } catch {}
                if (timeout) clearTimeout(timeout);
                if (!nextUrl) return done(reject, new Error('bad redirect location'));
                if (self.onActivity) self.onActivity({ type: 'redirect', url: nextUrl, status });
                // 303 → always GET, drop body
                const nextMethod = status === 303 ? 'GET' : method;
                const nextBody = status === 303 ? null : opts.body;
                if (self.track) {
                  self.track(self.request({ ...opts, url: nextUrl, method: nextMethod, body: nextBody, hops: hops + 1 })
                    .then(resolve, reject));
                } else {
                  self.request({ ...opts, url: nextUrl, method: nextMethod, body: nextBody, hops: hops + 1 }).then(resolve, reject);
                }
                return;
              }
              buf = buf.slice(idx + 4);
            }
            if (buf.length > self.maxBody) {
              try { socket.destroy(); } catch {}
            }
            // keep-alive connections never send FIN — detect completeness instead
            if (headerEnd >= 0 && resHeaders && !settled) {
              let complete = status === 204 || status === 304;
              if (!complete) {
                const cl = parseInt(resHeaders.get('content-length') || '', 10);
                const te2 = (resHeaders.get('transfer-encoding') || '').toLowerCase();
                if (!isNaN(cl)) complete = buf.length >= cl;
                else if (te2.includes('chunked')) complete = dechunk(buf).complete;
              }
              if (complete) finish();
            }
          });
          socket.on('end', () => finish());
          socket.on('error', (e) => { if (timeout) clearTimeout(timeout); done(reject, e); });
          socket.on('close', () => { if (!settled) finish(); });

          function finish() {
            if (timeout) clearTimeout(timeout);
            try { socket.destroy(); } catch { /* keep-alive sockets would leak otherwise */ }
            if (settled || !resHeaders) return;
            let body = buf;
            const te = (resHeaders.get('transfer-encoding') || '').toLowerCase();
            if (te.includes('chunked')) body = dechunk(body).body;
            const enc = (resHeaders.get('content-encoding') || '').toLowerCase();
            try {
              if (enc.includes('gzip')) body = zlib.gunzipSync(body);
              else if (enc.includes('deflate')) body = zlib.inflateSync(body);
              else if (enc.includes('br')) body = zlib.brotliDecompressSync(body);
              else if (enc.includes('zstd') && typeof zlib.zstdDecompressSync === 'function') body = zlib.zstdDecompressSync(body);
            } catch { /* keep raw (possibly truncated) */ }
            done(resolve, { status, statusText, headers: resHeaders, body, url: url.href });
          }
        });
      };

      const CERT_ERRS = /certificate|ssl|altname|self.signed|unable to verify|expired/i;
      const attempt = (insecure) => {
      if (isHttps) {
        // CONNECT tunnel through the proxy, then TLS
        const tunnel = net.connect(self.proxyPort, self.proxyHost, () => {
          const auth = '';
          tunnel.write('CONNECT ' + url.host + ' HTTP/1.1\r\nHost: ' + url.host + '\r\n' + auth + '\r\n');
        });
        let tbuf = Buffer.alloc(0);
        let established = false;
        tunnel.on('data', (d) => {
          tbuf = Buffer.concat([tbuf, d]);
          const idx = tbuf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (tbuf.length > 16 * 1024) { tunnel.destroy(); return done(reject, new Error('bad CONNECT response')); }
            return;
          }
          const head = tbuf.slice(0, idx).toString('latin1');
          const rest = tbuf.slice(idx + 4);
          const sm = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
          const code = sm ? parseInt(sm[1], 10) : 0;
          if (code !== 200) {
            tunnel.destroy();
            return done(reject, new Error('proxy CONNECT failed: ' + code));
          }
          established = true;
          const tlsOpts = {
            socket: tunnel,
            servername: url.hostname,
            // verify against our own CA when available; otherwise accept (capture-tool mode)
            rejectUnauthorized: !!self.caPath && !insecure,
            ca: self.caPath ? require('fs').readFileSync(self.caPath) : undefined,
          };
          let tlsSock;
          try {
            tlsSock = tls.connect(tlsOpts);
          } catch (e) {
            try { tunnel.destroy(); } catch {}
            // cert problems on a non-MITM'd port → retry once without verification
            if (!insecure && self.caPath && CERT_ERRS.test(e.message || '')) return attempt(true);
            return done(reject, e);
          }
          tlsSock.on('error', (e) => {
            try { tunnel.destroy(); } catch {}
            if (!insecure && self.caPath && CERT_ERRS.test(e.message || '')) return attempt(true);
            done(reject, e);
          });
          const onSecure = () => {
            if (rest.length) { try { tlsSock.unshift(rest); } catch { /* ignore */ } }
            send((factory) => factory(tlsSock, url.hostname, url.port ? parseInt(url.port, 10) : 443));
          };
          if (tlsSock.authorized || !self.caPath) onSecure();
          else tlsSock.on('secureConnect', () => {
            if (!tlsSock.authorized) {
              // origin cert not verifiable — still proceed (capture tool), like --ignore-certificate-errors
            }
            onSecure();
          });
          tlsSock.on('secureConnect', () => { /* second listener harmless */ });
        });
        tunnel.on('error', (e) => { if (!established) done(reject, e); });
        tunnel.on('timeout', () => { if (!established) { tunnel.destroy(); done(reject, new Error('proxy connect timeout')); } });
        tunnel.setTimeout(15000);
        req = tunnel;
      } else {
        // plain http: send absolute-form request to the proxy itself
        req = http.request({
          host: self.proxyHost,
          port: self.proxyPort,
          method,
          path: url.href,
          headers: Object.assign({}, headers, { Host: url.host }),
        }, (res) => {
          const resHeaders = new HeadersLite();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((vv) => resHeaders.append(k, vv));
            else resHeaders.append(k, v);
          }
          const chunks = [];
          let len = 0;
          res.on('data', (c) => {
            len += c.length;
            if (len <= self.maxBody) chunks.push(c);
          });
          res.on('end', () => {
            let body = Buffer.concat(chunks);
            const enc = (resHeaders.get('content-encoding') || '').toLowerCase();
            try {
              if (enc.includes('gzip')) body = zlib.gunzipSync(body);
              else if (enc.includes('deflate')) body = zlib.inflateSync(body);
              else if (enc.includes('br')) body = zlib.brotliDecompressSync(body);
            } catch { /* keep raw */ }
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && resHeaders.get('location')) {
              let nextUrl;
              try { nextUrl = new URL(resHeaders.get('location'), url).href; } catch { nextUrl = null; }
              if (nextUrl) {
                const nextMethod = res.statusCode === 303 ? 'GET' : method;
                const nextBody = res.statusCode === 303 ? null : opts.body;
                if (self.onActivity) self.onActivity({ type: 'redirect', url: nextUrl, status: res.statusCode });
                return self.request({ ...opts, url: nextUrl, method: nextMethod, body: nextBody, hops: hops + 1 }).then(resolve, reject);
              }
            }
            done(resolve, { status: res.statusCode, statusText: res.statusMessage || '', headers: resHeaders, body, url: url.href });
          });
          res.on('error', (e) => done(reject, e));
        });
        req.on('error', (e) => done(reject, e));
        req.setTimeout(opts.timeoutMs || 30000, () => { req.destroy(new Error('timeout')); });
        if (opts.body != null) req.write(opts.body);
        req.end();
      }
      };
      attempt(false);
    });
  }

  _tunneled() { return false; }

  // ------------------------------------------------------------- fetch()
  makeFetch(pageId, resolveUrl) {
    const self = this;
    const jar = this.jarFor(pageId);
    const resolve = resolveUrl || ((u) => u);
    const fetchFn = async function fetch(input, init) {
      init = init || {};
      let urlStr = '';
      let method = (init.method || 'GET').toUpperCase();
      let headers = new HeadersLite(init.headers);
      let bodyBuf = null;

      if (typeof input === 'string') urlStr = input;
      else if (input && input.url) { urlStr = input.url; if (!init.method && input.method) method = input.method; }
      else if (input && typeof input.toString === 'function') urlStr = String(input);
      else throw new TypeError('fetch: unsupported input');
      urlStr = resolve(urlStr);

      if (init.body != null) {
        const b = init.body;
        if (typeof b === 'string') {
          bodyBuf = Buffer.from(b, 'utf8');
          if (!headers.get('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
        } else if (Buffer.isBuffer(b)) bodyBuf = b;
        else if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) {
          bodyBuf = Buffer.from(b.buffer || b, b.byteOffset || 0, b.byteLength || b.length);
        } else if (b instanceof BlobLite) bodyBuf = b._buf;
        else if (typeof b.append === 'function') { // URLSearchParams
          bodyBuf = Buffer.from(String(b), 'utf8');
          if (!headers.get('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
        } else if (typeof b === 'object') {
          try {
            bodyBuf = Buffer.from(JSON.stringify(b), 'utf8');
            if (!headers.get('content-type')) headers.set('content-type', 'application/json');
          } catch { throw new TypeError('fetch: unsupported body'); }
        }
      }

      const cookieHeader = jar.headerFor(urlStr);
      if (cookieHeader && !headers.get('cookie')) headers.set('cookie', cookieHeader);

      // Browser-default headers a real UA adds automatically. Cloudflare's bot
      // gate wants a full, consistent fingerprint (sec-fetch-* + accept-language +
      // sec-ch-ua); page JS alone won't set these, so fill them in.
      if (!headers.get('accept')) headers.set('accept', '*/*');
      if (!headers.get('accept-language')) headers.set('accept-language', 'en-US,en;q=0.9');
      if (!headers.get('sec-fetch-dest')) headers.set('sec-fetch-dest', 'empty');
      if (!headers.get('sec-fetch-mode')) headers.set('sec-fetch-mode', 'cors');
      if (!headers.get('sec-fetch-site')) headers.set('sec-fetch-site', 'same-origin');

      const plainHeaders = {};
      headers.forEach((v, k) => { plainHeaders[k] = v; });

      const promise = self.request({
        url: urlStr,
        method,
        headers: plainHeaders,
        body: bodyBuf,
        signal: init.signal,
        timeoutMs: init.timeoutMs || 60000,
      }).then((res) => {
        jar.setFromResponse(res.url || urlStr, objFromMap(res.headers));
        if (self.onActivity) self.onActivity({ type: 'fetch', url: res.url || urlStr, method, status: res.status });
        return new ResponseLite(res.status, res.statusText, res.headers, res.body, res.url || urlStr);
      });
      self._trackFor(pageId, promise.catch(() => {}));
      return promise;
    };
    return fetchFn;
  }

  // ------------------------------------------------------------- beacon
  sendBeacon(pageId, url, data) {
    const self = this;
    const jar = this.jarFor(pageId);
    let bodyBuf = null;
    let contentType = 'text/plain;charset=UTF-8';
    if (typeof data === 'string') bodyBuf = Buffer.from(data, 'utf8');
    else if (data instanceof BlobLite) { bodyBuf = data._buf; if (data.type) contentType = data.type; }
    else if (data && typeof data.append === 'function') { bodyBuf = Buffer.from(String(data), 'utf8'); contentType = 'application/x-www-form-urlencoded;charset=UTF-8'; }
    else if (data && (data.byteLength !== undefined)) bodyBuf = Buffer.from(data);
    const headers = { 'content-type': contentType };
    const cookieHeader = jar.headerFor(String(url));
    if (cookieHeader) headers.cookie = cookieHeader;
    const p = self.request({ url: String(url), method: 'POST', headers, body: bodyBuf, timeoutMs: 10000 })
      .then((res) => { jar.setFromResponse(res.url, objFromMap(res.headers)); if (self.onActivity) self.onActivity({ type: 'beacon', url: String(url), method: 'POST', status: res.status }); return true; })
      .catch(() => false);
    self._trackFor(pageId, p);
    return true; // sendBeacon always returns true (fire and forget)
  }

  // ------------------------------------------------------------- resources
  fetchResource(url, opts) {
    const self = this;
    opts = opts || {};
    const p = self.request({
      url, method: 'GET',
      headers: Object.assign({ accept: opts.accept || '*/*' }, opts.headers || {}),
      timeoutMs: opts.timeoutMs || 20000,
      signal: opts.signal,
    });
    self._trackFor(opts.pageId, p.catch(() => null));
    return p;
  }
}

function objFromMap(headersLite) {
  const out = {};
  headersLite.forEach((v, k) => { out[k.toLowerCase()] = v; });
  return out;
}

// ------------------------------------------------------------------ XHR
class XMLHttpRequest extends EventTarget {
  static UNSENT = 0; static OPENED = 1; static HEADERS_RECEIVED = 2; static LOADING = 3; static DONE = 4;
  constructor() {
    super();
    this.readyState = 0;
    this.responseType = '';
    this.timeout = 0;
    this.withCredentials = false;
    this.response = null;
    this.responseText = '';
    this.responseXML = null;
    this.responseURL = '';
    this.status = 0;
    this.statusText = '';
    this._method = ''; this._url = ''; this._async = true;
    this._headers = new HeadersLite();
    this._sendHeaders = null;
    this._net = null; this._pageId = null; this._jar = null;
    this._aborted = false;
    this.onload = null; this.onerror = null; this.ontimeout = null;
    this.onabort = null; this.onreadystatechange = null; this.onloadstart = null;
    this.onloadend = null; this.onprogress = null;
    this.upload = { addEventListener() {}, removeEventListener() {} };
  }
  static get _deps() { return this._depsImpl; }
  static init(deps) { this._depsImpl = deps; } // {net, pageId, jar, DOMParser}
  open(method, url, async, user, password) {
    if (this.readyState !== 0 && this.readyState !== 4) throw new Error('invalid state');
    this._method = String(method || 'GET').toUpperCase();
    this._url = String(url);
    this._async = async !== false;
    if (this._async === false) throw new Error('synchronous XHR is not supported in the VM browser');
    this.readyState = 1;
    this._headers = new HeadersLite();
    this.status = 0;
    this.statusText = '';
    this.response = null;
    this.responseText = '';
    this._fire('readystatechange');
    this._fire('loadstart');
  }
  setRequestHeader(name, value) {
    if (this.readyState !== 1) throw new Error('setRequestHeader invalid state');
    this._headers.append(name, value);
  }
  overrideMimeType() {}
  getAllResponseHeaders() {
    let s = '';
    this._headers.forEach((v, k) => { s += k + ': ' + v + '\r\n'; });
    return s;
  }
  getResponseHeader(name) { return this._headers.get(name); }
  send(body) {
    if (this.readyState !== 1) throw new Error('send invalid state');
    const deps = this.constructor._deps || XMLHttpRequest._deps || {};
    const net = deps.net;
    if (!net) throw new Error('XHR not wired');
    const jar = deps.jar;
    this._aborted = false;
    const url = this._url;
    let bodyBuf = null;
    if (body != null) {
      if (typeof body === 'string') {
        bodyBuf = Buffer.from(body, 'utf8');
        if (!this._headers.get('content-type')) this._headers.set('content-type', 'text/plain;charset=UTF-8');
      } else if (Buffer.isBuffer(body)) bodyBuf = body;
      else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) bodyBuf = Buffer.from(body.buffer || body, body.byteOffset || 0, body.byteLength || body.length);
      else if (body instanceof BlobLite) bodyBuf = body._buf;
      else if (typeof body.append === 'function') { bodyBuf = Buffer.from(String(body), 'utf8'); if (!this._headers.get('content-type')) this._headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8'); }
      else if (typeof body === 'object') { bodyBuf = Buffer.from(JSON.stringify(body), 'utf8'); if (!this._headers.get('content-type')) this._headers.set('content-type', 'application/json'); }
      else bodyBuf = Buffer.from(String(body), 'utf8');
    }
    const cookieHeader = jar ? jar.headerFor(url) : '';
    if (cookieHeader && !this._headers.get('cookie')) this._headers.set('cookie', cookieHeader);
    // browser-default fingerprint headers (see makeFetch) — CF bot gate wants them
    if (!this._headers.get('accept')) this._headers.set('accept', '*/*');
    if (!this._headers.get('accept-language')) this._headers.set('accept-language', 'en-US,en;q=0.9');
    if (!this._headers.get('sec-fetch-dest')) this._headers.set('sec-fetch-dest', 'empty');
    if (!this._headers.get('sec-fetch-mode')) this._headers.set('sec-fetch-mode', 'cors');
    if (!this._headers.get('sec-fetch-site')) this._headers.set('sec-fetch-site', 'same-origin');
    const plainHeaders = {};
    this._headers.forEach((v, k) => { plainHeaders[k] = v; });

    const self = this;
    const tracker = deps.pageId ? net.trackerFor(deps.pageId) : null;
    const absUrl = deps.resolve ? deps.resolve(url) : url;
    const doSend = () => net.request({
      url: absUrl, method: this._method, headers: plainHeaders, body: bodyBuf,
      timeoutMs: this.timeout || 60000,
    }).then((res) => {
      if (self._aborted) return;
      if (jar) jar.setFromResponse(res.url, objFromMap(res.headers));
      if (net.onActivity) net.onActivity({ type: 'xhr', url: res.url || url, method: self._method, status: res.status });
      self._net = res;
      self.status = res.status;
      self.statusText = res.statusText;
      self.responseURL = res.url || absUrl;
      self._headers = res.headers;
      self.readyState = 2;
      self._fire('readystatechange');
      self._parseBody(res.body);
      self.readyState = 3;
      self._fire('readystatechange');
      self.readyState = 4;
      self._fire('readystatechange');
      self._fire('load');
      self._fire('loadend');
    }, (err) => {
      if (self._aborted) return;
      self.status = 0;
      self.readyState = 4;
      self._fire('readystatechange');
      const isTimeout = err && err.name === 'TimeoutError';
      self._fire(isTimeout ? 'timeout' : 'error');
      self._fire('loadend');
    });
    const resultPromise = doSend();
    if (tracker) tracker(resultPromise.catch(() => {}));
    else resultPromise.catch(() => {});
  }
  _parseBody(buf) {
    const rt = (this.responseType || '').toLowerCase();
    if (rt === 'json') {
      try { this.response = JSON.parse(buf.toString('utf8')); } catch { this.response = null; }
      this.responseText = buf.toString('utf8');
    } else if (rt === 'arraybuffer') {
      const ab = new ArrayBuffer(buf.length);
      new Uint8Array(ab).set(buf);
      this.response = ab;
    } else if (rt === 'blob') {
      this.response = new BlobLite([buf], { type: this._headers.get('content-type') || '' });
    } else if (rt === 'document' || rt === '') {
      this.responseText = buf.toString('utf8');
      this.response = this.responseText;
      if (rt === 'document' && XMLHttpRequest._deps && XMLHttpRequest._deps.DOMParser) {
        const ct = this._headers.get('content-type') || '';
        if (/xml|html/i.test(ct)) {
          try {
            const parser = new XMLHttpRequest._deps.DOMParser();
            this.responseXML = /html/i.test(ct)
              ? parser.parseFromString(this.responseText, 'text/html')
              : parser.parseFromString(this.responseText, 'application/xml');
          } catch { this.responseXML = null; }
        }
      }
    } else {
      this.responseText = buf.toString('utf8');
      this.response = this.responseText;
    }
  }
  abort() {
    this._aborted = true;
    if (this.readyState !== 0 && this.readyState !== 4) {
      this.readyState = 4; // simplified: no live socket cancellation bookkeeping
      this._fire('abort');
      this._fire('loadend');
    }
  }
  _fire(type) {
    // browsers invoke BOTH the dispatched event and the on<type> property
    const ev = new ProgressEvent(type, {});
    try { this.dispatchEvent(ev); } catch { /* ignore */ }
    const h = this['on' + type];
    if (typeof h === 'function') {
      try { h.call(this, ev); } catch { /* listener errors surface via window.onerror */ }
    }
  }
}

// ------------------------------------------------------------------ WebSocket
class WebSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url, protocols) {
    super();
    this.url = String(url);
    this.readyState = 0;
    this.extensions = '';
    this.protocol = (Array.isArray(protocols) ? protocols[0] : protocols) || '';
    this.binaryType = 'blob';
    this.bufferedAmount = 0;
    this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null;
    this._net = null;
    this._socket = null;
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragOp = 0;
    WebSocket._pending = WebSocket._pending || [];
    WebSocket._pending.push(this);
    const deps = WebSocket._deps || {};
    const self = this;
    setImmediate(() => self._connect(deps.net, deps.pageId));
  }
  static init(deps) { this._depsImpl = deps; }
  static get _deps() { return this._depsImpl; }
  _connect(net, pageId) {
    if (!net) return this._fail('no network');
    let u;
    try { u = new URL(this.url); } catch { return this._fail('bad url'); }
    const isWss = u.protocol === 'wss:' || (u.protocol === 'https:' );
    const isWs = u.protocol === 'ws:';
    if (!isWss && !isWs) return this._fail('unsupported protocol');
    const host = u.hostname;
    const port = u.port ? parseInt(u.port, 10) : (isWss ? 443 : 80);
    const path = (u.pathname || '/') + (u.search || '');
    const key = crypto.randomBytes(16).toString('base64');
    const self = this;

    const afterConnect = (socket) => {
      self._socket = socket;
      const headers = [
        'GET ' + path + ' HTTP/1.1',
        'Host: ' + u.host,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + key,
        'Sec-WebSocket-Version: 13',
        'User-Agent: ' + net.userAgent,
        'Origin: ' + u.protocol.replace('ws', 'http') + '//' + u.host,
      ];
      if (this.protocol) headers.push('Sec-WebSocket-Protocol: ' + this.protocol);
      socket.write(headers.join('\r\n') + '\r\n\r\n');
      let buf = Buffer.alloc(0);
      let handshook = false;
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!handshook) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (buf.length > 64 * 1024) { socket.destroy(); return self._fail('bad handshake'); }
            return;
          }
          const head = buf.slice(0, idx).toString('latin1');
          const sm = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
          const code = sm ? parseInt(sm[1], 10) : 0;
          if (code !== 101) {
            socket.destroy();
            return self._closeWith(1002, 'handshake failed: ' + code);
          }
          handshook = true;
          buf = buf.slice(idx + 4);
          self.readyState = 1;
          const deps = self.constructor._deps || WebSocket._deps || {};
          if (deps.page && deps.page._wsSet) deps.page._wsSet.add(self);
          self._fire('open', new Event('open', {}));
          if (self.onopen) self.onopen.call(self, new Event('open', {}));
        }
        if (buf.length) self._consumeFrames(buf);
      });
      socket.on('error', () => self._closeWith(1006, 'socket error'));
      socket.on('close', () => { if (self.readyState !== 3) self._closeWith(1006, 'closed'); });
      if (buf.length) self._consumeFrames(buf);
    };

    if (isWss) {
      const tunnel = net.request ? null : null;
      // CONNECT via the net layer's proxy config
      const proxySock = net.connect({ port: net.proxyPort, host: net.proxyHost }, () => {
        proxySock.write('CONNECT ' + u.host + ' HTTP/1.1\r\nHost: ' + u.host + '\r\n\r\n');
      });
      let tbuf = Buffer.alloc(0);
      let ok = false;
      proxySock.on('data', (d) => {
        tbuf = Buffer.concat([tbuf, d]);
        const idx = tbuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const sm = /^HTTP\/\d\.\d\s+(\d{3})/.exec(tbuf.slice(0, idx).toString('latin1'));
        if (!sm || sm[1] !== '200') { proxySock.destroy(); return self._fail('CONNECT failed'); }
        ok = true;
        const rest = tbuf.slice(idx + 4);
        const tlsSock = tls.connect({
          socket: proxySock, servername: host,
          rejectUnauthorized: !!net.caPath,
          ca: net.caPath ? require('fs').readFileSync(net.caPath) : undefined,
        });
        tlsSock.on('error', () => self._closeWith(1006, 'tls error'));
        const start = () => { if (rest.length) proxySock.unshift(rest); afterConnect(tlsSock); };
        if (tlsSock.authorized || !net.caPath) start();
        else tlsSock.on('secureConnect', start);
      });
      proxySock.on('error', () => self._fail('proxy error'));
    } else {
      // ws:// through proxy: absolute-form handshake request on a direct connection to the proxy?
      // WS over a plain proxy: CONNECT is the standard way even for ws:// — use it.
      const proxySock = net.connect({ port: net.proxyPort, host: net.proxyHost }, () => {
        proxySock.write('CONNECT ' + u.host + ':' + port + ' HTTP/1.1\r\nHost: ' + u.host + ':' + port + '\r\n\r\n');
      });
      let tbuf = Buffer.alloc(0);
      proxySock.on('data', (d) => {
        tbuf = Buffer.concat([tbuf, d]);
        const idx = tbuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const sm = /^HTTP\/\d\.\d\s+(\d{3})/.exec(tbuf.slice(0, idx).toString('latin1'));
        if (!sm || sm[1] !== '200') { proxySock.destroy(); return self._fail('CONNECT failed'); }
        const rest = tbuf.slice(idx + 4);
        afterConnect(proxySock);
        if (rest.length) { try { proxySock.unshift(rest); } catch { /* ignore */ } }
      });
      proxySock.on('error', () => self._fail('proxy error'));
    }
  }
  _consumeFrames(buf) {
    this._buf = Buffer.concat([this._buf, buf]);
    let b = this._buf;
    while (true) {
      if (b.length < 2) break;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < off + 2) break;
        len = b.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (b.length < off + 8) break;
        const big = b.readBigUInt64BE(off); off += 8;
        len = Number(big);
      }
      let maskKey = null;
      if (masked) {
        if (b.length < off + 4) break;
        maskKey = b.slice(off, off + 4); off += 4;
      }
      if (b.length < off + len) break;
      let payload = b.slice(off, off + len);
      if (maskKey) {
        const un = Buffer.from(payload);
        for (let i = 0; i < un.length; i++) un[i] ^= maskKey[i % 4];
        payload = un;
      }
      b = b.slice(off + len);
      this._handleFrame(fin, opcode, payload);
    }
    this._buf = b;
  }
  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      return this._closeWith(payload.length >= 2 ? payload.readUInt16BE(0) : 1005, '');
    }
    if (opcode === 0x9) { // ping → pong
      return this._sendFrame(0xa, payload);
    }
    if (opcode === 0xa) return; // pong
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0) { this._fragOp = opcode; this._fragments = [payload]; }
      else this._fragments.push(payload);
      if (!fin) return;
      const full = Buffer.concat(this._fragments);
      this._fragments = [];
      const isBinary = this._fragOp === 0x2;
      let data;
      if (isBinary && this.binaryType === 'arraybuffer') {
        const ab = new ArrayBuffer(full.length);
        new Uint8Array(ab).set(full);
        data = ab;
      } else if (isBinary) {
        data = new BlobLite([full], { type: 'application/octet-stream' });
      } else {
        data = full.toString('utf8');
      }
      const ev = new MessageEvent('message', { data, origin: this.url });
      this.dispatchEvent(ev);
      if (this.onmessage) this.onmessage.call(this, ev);
    }
  }
  _sendFrame(opcode, payload) {
    if (!this._socket || this.readyState !== 1) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2 + 4);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4 + 4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10 + 4);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const mask = crypto.randomBytes(4);
    mask.copy(header, header.length - 4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    try { this._socket.write(Buffer.concat([header, masked])); } catch { /* ignore */ }
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('send: not open (readyState ' + this.readyState + ')');
    if (typeof data === 'string') return this._sendFrame(0x1, Buffer.from(data, 'utf8'));
    if (data instanceof BlobLite) return this._sendFrame(0x2, data._buf);
    if (Buffer.isBuffer(data)) return this._sendFrame(0x2, data);
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      return this._sendFrame(0x2, Buffer.from(data.buffer || data, data.byteOffset || 0, data.byteLength || data.length));
    }
    throw new TypeError('send: unsupported data type');
  }
  close(code, reason) {
    if (this.readyState === 1 || this.readyState === 0) {
      this.readyState = 2;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code || 1000, 0);
      if (reason) Buffer.from(reason, 'utf8').copy(payload, 2);
      this._sendFrame(0x8, payload);
      setImmediate(() => this._closeWith(code || 1000, reason || ''));
    }
  }
  _closeWith(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    try { if (this._socket) this._socket.destroy(); } catch { /* ignore */ }
    const deps = this.constructor._deps || WebSocket._deps || {};
    if (deps.page && deps.page._wsSet) deps.page._wsSet.delete(this);
    const ev = new Event('close', {});
    ev.code = code; ev.reason = reason || ''; ev.wasClean = code === 1000 || code === 1005;
    this.dispatchEvent(ev);
    if (this.onclose) this.onclose.call(this, ev);
  }
  _fail(msg) {
    const ev = new Event('error', {});
    ev.message = msg;
    this.dispatchEvent(ev);
    if (this.onerror) this.onerror.call(this, ev);
    this._closeWith(1006, msg);
  }
  _fire(type, ev) { try { this.dispatchEvent(ev); } catch { /* ignore */ } }
}

// ------------------------------------------------------------------ DOMParser
class DOMParserLite {
  parseFromString(str, contentType) {
    const { parseHTML } = require('./vmdom.js');
    if (/xml/i.test(contentType)) {
      // minimal XML support: wrap in a generic document; treat as text-ish
      const doc = parseHTML('<body></body>');
      const pre = doc.createElement('parsererror');
      pre.textContent = 'XML parsing is limited in the VM browser';
      doc.body.appendChild(pre);
      return doc;
    }
    return parseHTML(String(str));
  }
}

module.exports = {
  NetLayer, HeadersLite, ResponseLite, BlobLite, FileReaderLite, CookieJar,
  XMLHttpRequest, WebSocket, DOMParserLite, objFromMap,
};