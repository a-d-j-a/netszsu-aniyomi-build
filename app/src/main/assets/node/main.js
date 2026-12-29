'use strict';
/*
 * main.js — embedded Node host.
 * Usage: node main.js <mitmPort> <caDir> <apiPort>
 * Starts the MITM forward proxy, then serves the VM extraction API
 * as newline-JSON over TCP 127.0.0.1:<apiPort>:
 *   request:  {"url": "...", "forceGeneric": false}
 *   response: {"ok":bool,"candidates":[...],"subtitles":[...],"ms":n}
 */
const net = require('net');
const path = require('path');
const { startMitmProxy } = require('./mitm.js');
const { extract } = require('./vmapi.js');

const mitmPort = parseInt(process.argv[2] || '8899', 10);
const caDir = process.argv[3] || path.join(__dirname, 'mitm-ca');
const apiPort = parseInt(process.argv[4] || '8798', 10);

let caCertPath = path.join(caDir, 'ca.pem');
const proxy = startMitmProxy(mitmPort, caDir, (info) => {
  caCertPath = info.caCertPath;
  console.log('[node-host] mitm on ' + mitmPort + ' ca=' + caCertPath);
});

const api = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', async (chunk) => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let req = {};
    try { req = JSON.parse(line); } catch { /* ignore */ }
    let out;
    try {
      out = await extract(req.url || '', {
        proxyPort: mitmPort,
        caPath: caCertPath,
        forceGeneric: !!req.forceGeneric,
      });
    } catch (e) {
      out = { ok: false, error: String((e && e.message) || e), candidates: [], subtitles: [] };
    }
    try { sock.write(JSON.stringify(out) + '\n'); } catch {}
  });
  sock.on('error', () => { try { sock.destroy(); } catch {} });
});
api.listen(apiPort, '127.0.0.1', () => {
  console.log('[node-host] extract api on 127.0.0.1:' + apiPort);
});
