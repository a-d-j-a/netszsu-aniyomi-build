'use strict';
/*
 * mitm.js — minimal CONNECT MITM forward proxy (for the embedded build).
 * Terminates TLS per-host with certs signed by a local CA generated
 * on first run (pure-JS DER builder + node:crypto RSA signing), parses
 * HTTP, forwards upstream via https.request, relays the response.
 * Same shape as api-catcher's proxy, stripped to the forwarding core.
 */
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------------- minimal DER/X.509 ----------------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const setOf = (...parts) => tlv(0x31, Buffer.concat(parts));
const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
function integer(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.slice(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const ia5 = (s) => tlv(0x16, Buffer.from(s, 'ascii'));
const utcTime = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));
const bitString = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const octetString = (buf) => tlv(0x04, buf);
const OID_SHA256_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
const OID_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_CN = [0x55, 0x04, 0x03];
const OID_BC = [0x55, 0x1d, 0x13];        // basicConstraints 2.5.29.19
const OID_SAN = [0x55, 0x1d, 0x11];       // subjectAltName 2.5.29.17
const NULL_DER = Buffer.from([0x05, 0x00]);

function nameDER(cn) {
  return seq(setOf(seq(oid(OID_CN), utf8(cn))));
}
function spkiFromPublicPem(pubPem) {
  const der = Buffer.from(pubPem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, ''), 'base64');
  return der; // already a full SubjectPublicKeyInfo DER
}
function signCert({ serial, issuerCN, subjectCN, subjectPubPem, isCA, sanHost, notBefore, notAfter, issuerKey }) {
  const algId = seq(oid(OID_SHA256_RSA), NULL_DER);
  const version = tlv(0xa0, integer(Buffer.from([2])));
  const now = new Date();
  const nb = notBefore || new Date(now.getTime() - 864e5);
  const na = notAfter || new Date(now.getTime() + 3650 * 864e5);
  const exts = [];
  // basicConstraints
  const bcVal = isCA ? seq(tlv(0x01, Buffer.from([0xff]))) : seq();
  exts.push(seq(oid(OID_BC), octetString(bcVal)));
  if (!isCA && sanHost) {
    const isIP = /^\d+\.\d+\.\d+\.\d+$/.test(sanHost) || sanHost.includes(':');
    let sanEntry;
    if (isIP && sanHost.includes('.')) {
      sanEntry = tlv(0x87, Buffer.from(sanHost.split('.').map(Number)));
    } else {
      sanEntry = tlv(0x82, Buffer.from(sanHost, 'ascii')); // dNSName IA5
    }
    exts.push(seq(oid(OID_SAN), octetString(seq(sanEntry))));
  }
  const tbs = seq(
    version,
    integer(serial),
    algId,
    nameDER(issuerCN),
    seq(utcTime(nb), utcTime(na)),
    nameDER(subjectCN),
    spkiFromPublicPem(subjectPubPem),
    tlv(0xa3, seq(...exts)),
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tbs);
  const sig = signer.sign(issuerKey);
  return seq(tbs, algId, bitString(sig));
}
function pem(label, der) {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}
function genKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

// ---------------- CA management ----------------
class CertAuthority {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.caCertPath = path.join(dir, 'ca.pem');
    this.caKeyPath = path.join(dir, 'ca-key.pem');
    this.cache = new Map();
    if (fs.existsSync(this.caCertPath) && fs.existsSync(this.caKeyPath)) {
      this.caKey = fs.readFileSync(this.caKeyPath, 'utf8');
    } else {
      const kp = genKeyPair();
      this.caKey = kp.keyPem;
      const cert = signCert({
        serial: crypto.randomBytes(8),
        issuerCN: 'netszsu-local-ca', subjectCN: 'netszsu-local-ca',
        subjectPubPem: kp.pubPem, isCA: true, issuerKey: kp.keyPem,
      });
      fs.writeFileSync(this.caCertPath, pem('CERTIFICATE', cert));
      fs.writeFileSync(this.caKeyPath, kp.keyPem);
    }
    this.caCert = fs.readFileSync(this.caCertPath);
  }
  leafFor(host) {
    if (this.cache.has(host)) return this.cache.get(host);
    const kp = genKeyPair();
    const cert = signCert({
      serial: crypto.randomBytes(8),
      issuerCN: 'netszsu-local-ca', subjectCN: host,
      subjectPubPem: kp.pubPem, isCA: false, sanHost: host,
      issuerKey: this.caKey,
      notAfter: new Date(Date.now() + 730 * 864e5),
    });
    const mat = { key: kp.keyPem, cert: pem('CERTIFICATE', cert) };
    if (this.cache.size > 64) this.cache.clear();
    this.cache.set(host, mat);
    return mat;
  }
}

// ---------------- MITM proxy ----------------
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
function startMitmProxy(port, caDir, onReady) {
  const ca = new CertAuthority(caDir);
  const inner = http.createServer((req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    const isHttps = !!req.socket.encrypted;
    const targetPort = isHttps ? 443 : 80;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP.has(k.toLowerCase())) headers[k] = v;
    }
    headers.host = req.headers.host || host;
    const mod = isHttps ? https : http;
    const up = mod.request({
      host, port: targetPort, method: req.method,
      path: req.url, headers, rejectUnauthorized: false,
    }, (upRes) => {
      const outH = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (!HOP.has(k.toLowerCase())) outH[k] = v;
      }
      res.writeHead(upRes.statusCode, outH);
      upRes.pipe(res);
    });
    up.on('error', () => { try { res.writeHead(502); res.end('upstream error'); } catch {} });
    req.pipe(up);
  });
  inner.on('clientError', (_e, sock) => { try { sock.destroy(); } catch {} });
  const proxy = net.createServer((client) => {
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) { if (buf.length > 16384) client.destroy(); return; }
      client.removeListener('data', onData);
      const head = buf.slice(0, idx).toString('latin1');
      const rest = buf.slice(idx + 4);
      const m = /^CONNECT\s+(\S+)\s/i.exec(head);
      if (!m) { client.destroy(); return; }
      const hp = m[1];
      const ci = hp.lastIndexOf(':');
      const host = (ci > 0 ? hp.slice(0, ci) : hp).replace(/^\[|\]$/g, '');
      const prt = ci > 0 ? parseInt(hp.slice(ci + 1), 10) || 443 : 443;
      if (prt !== 443 && prt !== 8443) {
        // plain tunnel for other ports
        const up = net.connect(prt, host, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) up.write(rest);
          client.pipe(up); up.pipe(client);
        });
        up.on('error', () => client.destroy());
        client.on('error', () => up.destroy());
        return;
      }
      try {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) client.unshift(rest);
        const mat = ca.leafFor(host);
        const tlsSock = new tls.TLSSocket(client, { isServer: true, key: mat.key, cert: mat.cert });
        tlsSock.on('error', () => { try { tlsSock.destroy(); } catch {} });
        inner.emit('connection', tlsSock);
      } catch (e) {
        try { client.destroy(); } catch {}
      }
    };
    client.on('data', onData);
    client.on('error', () => { try { client.destroy(); } catch {} });
  });
  proxy.listen(port, '127.0.0.1', () => onReady && onReady({ port, caCertPath: ca.caCertPath, ca }));
  return proxy;
}

if (require.main === module) {
  const port = parseInt(process.argv[2] || '8890', 10);
  const dir = process.argv[3] || path.join(__dirname, 'mitm-ca');
  startMitmProxy(port, dir, ({ caCertPath }) => {
    console.log('MITM proxy listening on 127.0.0.1:' + port + ' ca=' + caCertPath);
  });
}

module.exports = { startMitmProxy, CertAuthority };
