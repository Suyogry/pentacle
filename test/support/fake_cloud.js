'use strict';
// HTTPS loopback stand-in for a cloud speech/reasoning origin. The server is
// named `example.test` (or another *.test name), resolved by the injected
// resolver to 127.0.0.1 and admitted through the module-only
// `testCloudAddresses` seam. The real address policy, pinning, TLS
// verification and redirect refusal all still run.
const https = require('node:https');
const { createTestTls } = require('./test_tls');
const { Transport } = require('../../server/speech/transport');
const { loadProfiles } = require('../../server/speech/profiles');

const NAMES = ['example.test', 'redirect.test', 'mac.test'];
let shared = null; let users = 0;

// One test CA per test file; released when the last user's test ends.
function tlsFor(t) {
  // The IP entry lets an IP-literal local profile verify without test seams.
  if (!shared) shared = createTestTls({ names: NAMES, ips: ['127.0.0.1'] });
  users++;
  t.after(() => { if (--users === 0) { shared.cleanup(); shared = null; } });
  return shared;
}

// Starts a server for `handler(request, res)` with the request body already
// read. Returns { origin, requests, transport, profiles(config) }.
async function fakeCloud(t, handler, { name = 'example.test' } = {}) {
  const tls = tlsFor(t);
  const requests = [];
  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    requests.push(request);
    try { await handler(request, res); } catch { res.destroy(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const origin = 'https://' + name + ':' + server.address().port;
  const transport = new Transport({ resolver: async host => NAMES.includes(host) ? ['127.0.0.1'] : [],
    ca: tls.ca, testCloudAddresses: ['127.0.0.1'] });
  return { origin, requests, transport,
    // The Wave 1 (environment) profiles with this server as the OpenAI origin.
    profiles: config => loadProfiles({}, config, { openaiOrigin: origin }) };
}

module.exports = { fakeCloud, tlsFor, NAMES };
