'use strict';
// The only network path for speech and reasoning providers. Every request:
//   - resolves the approved host itself and checks EVERY returned address
//     (cloud: no private/special address; local: enrolled addresses only),
//     applying the same policy to IP-literal hosts, which Node never looks up;
//   - pins the first validated address for that one connection;
//   - keeps the approved name for SNI, certificate verification and Host;
//   - uses `agent: false`, so no socket is shared across profiles and no
//     ambient proxy (HTTP(S)_PROXY, ALL_PROXY, NODE_USE_ENV_PROXY) applies;
//   - treats any redirect as a protocol failure and never follows it.
// Headers, including credentials, are written only after the lookup policy
// and TLS verification succeed.
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { SpeechError } = require('./contract');

const block = (ranges) => {
  const list = new net.BlockList();
  for (const [address, prefix, family] of ranges) list.addSubnet(address, prefix, family);
  return list;
};
// Addresses a cloud provider may never resolve to.
const FORBIDDEN = block([
  ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'], ['2002::', 16, 'ipv6'],
]);
// Addresses a local (enrolled) speech service may use.
const PRIVATE = block([
  ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.1', 32, 'ipv4'], ['fc00::', 7, 'ipv6'], ['::1', 128, 'ipv6'],
]);

// Canonical text form: IPv4-mapped IPv6 is unwrapped to IPv4, IPv6 is
// compressed. Returns null for anything that is not an IP literal.
function canonical(address) {
  if (typeof address !== 'string') return null;
  const raw = address.replace(/^\[|\]$/g, '');
  const family = net.isIP(raw);
  if (!family) return null;
  if (family === 4) return new net.SocketAddress({ address: raw, family: 'ipv4' }).address;
  const v6 = new net.SocketAddress({ address: raw, family: 'ipv6' }).address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v6) || /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v6);
  if (mapped && mapped.length === 2) return mapped[1];
  if (mapped) {
    const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  }
  return v6;
}
const familyOf = address => net.isIP(address) === 4 ? 'ipv4' : 'ipv6';
const forbiddenCloud = address => FORBIDDEN.check(address, familyOf(address));
const privateAddress = address => PRIVATE.check(address, familyOf(address));

// Address policy for one profile: `route` is 'local' (enrolled set) or
// 'cloud' (no forbidden address). `extra` is a test-only allowance for cloud
// happy-path fixtures; it is only reachable through the module API.
function admits(profile, address, extra) {
  const value = canonical(address);
  if (!value) return false;
  if (profile.route === 'local') return profile.enrolled.includes(value);
  if (extra && extra.includes(value)) return true;
  return !forbiddenCloud(value);
}

class Transport {
  // resolver(host) -> Promise<string[]>; ca: PEM for test trust anchors;
  // testCloudAddresses: addresses a cloud fixture may use despite the policy.
  constructor({ resolver = defaultResolver, ca = null, testCloudAddresses = null, timeoutMs = 20000 } = {}) {
    this.resolver = resolver; this.ca = ca; this.extra = testCloudAddresses ? testCloudAddresses.map(canonical) : null;
    this.timeoutMs = timeoutMs;
  }
  // Every address the approved host resolves to must be admitted.
  async addresses(profile, host) {
    const literal = canonical(host);
    const list = literal ? [literal] : (await this.resolver(host)).map(canonical);
    if (!list.length || list.some(a => !a || !admits(profile, a, this.extra))) {
      throw new SpeechError(profile.route === 'local' ? 'protocol' : 'protocol', 'voice_speech_peer_refused');
    }
    return list;
  }
  // Returns a fetch-like response: { status, ok, headers.get, body }.
  // `body` is the IncomingMessage (async iterable of Buffers).
  async request(profile, url, { method = 'GET', headers = {}, body = null, signal } = {}) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.origin !== profile.origin) throw new SpeechError('protocol', 'voice_speech_origin_refused');
    if (signal?.aborted) throw signal.reason || new Error('aborted');
    const pinned = await this.addresses(profile, target.hostname);
    const ca = profile.ca || this.ca || undefined;
    return new Promise((resolve, reject) => {
      const request = https.request({
        protocol: 'https:', hostname: target.hostname, port: target.port || 443, path: target.pathname + target.search,
        method, agent: false, servername: net.isIP(target.hostname.replace(/^\[|\]$/g, '')) ? undefined : target.hostname,
        ca, rejectUnauthorized: true,
        // Pinned: the validated address list, never a second resolution.
        lookup: (hostname, options, callback) => {
          if (options && options.all) callback(null, pinned.map(address => ({ address, family: net.isIP(address) })));
          else callback(null, pinned[0], net.isIP(pinned[0]));
        },
        headers: { ...headers, Host: target.host, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
        signal,
      }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy();
          reject(new SpeechError('protocol', 'voice_speech_redirect_refused'));
          return;
        }
        resolve({
          status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
          headers: { get: name => { const v = response.headers[String(name).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v ?? null; } },
          body: response,
        });
      });
      request.on('error', reject);
      request.setTimeout(this.timeoutMs, () => request.destroy(new Error('socket timeout')));
      request.end(body || undefined);
    });
  }
}

// One Realtime WebSocket (Wave 2b), under the same policy as `request`: the
// approved origin only, every resolved address admitted and pinned, SNI and
// certificate verification on the approved name, no agent or proxy, no
// redirects and no compression. Resolves with the open socket; any upgrade
// answer other than 101 rejects with the classified SpeechError.
Transport.prototype.socket = async function socket(profile, url, { headers = {}, signal, maxPayload = 256 * 1024,
  handshakeMs = this.timeoutMs } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'wss:' || 'https://' + target.host !== profile.origin) {
    throw new SpeechError('protocol', 'voice_speech_origin_refused');
  }
  if (signal?.aborted) throw signal.reason || new Error('aborted');
  const pinned = await this.addresses(profile, target.hostname);
  // A cancel during the lookup: nothing (no credential) is sent.
  if (signal?.aborted) throw signal.reason || new Error('aborted');
  const ca = profile.ca || this.ca || undefined;
  const WebSocket = require('ws');
  const { errorFrom } = require('./contract');
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return; settled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (error) { try { ws.terminate(); } catch { /* not open */ } reject(error); } else resolve(value);
    };
    const ws = new WebSocket(target.href, {
      ca, rejectUnauthorized: true, perMessageDeflate: false, followRedirects: false, maxPayload,
      lookup: (hostname, options, callback) => {
        if (options && options.all) callback(null, pinned.map(address => ({ address, family: net.isIP(address) })));
        else callback(null, pinned[0], net.isIP(pinned[0]));
      },
      headers: { ...headers, Host: target.host },
    });
    const timer = setTimeout(() => finish(new Error('handshake timeout')), handshakeMs);
    const onAbort = () => finish(signal.reason || new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    ws.once('unexpected-response', (request, response) => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy(); finish(new SpeechError('protocol', 'voice_speech_redirect_refused')); return;
      }
      errorFrom({ status: response.statusCode, body: response }, profile.dialect)
        .then(error => finish(error), () => finish(new SpeechError('protocol')));
    });
    const onError = error => finish(error);
    ws.once('open', () => { ws.off('error', onError); ws.removeAllListeners('unexpected-response'); finish(null, ws); });
    ws.once('error', onError);
  });
};

async function defaultResolver(host) {
  const list = await dns.promises.lookup(host, { all: true, verbatim: true });
  return list.map(entry => entry.address);
}

// FormData -> exact multipart bytes and content type (no network involved).
async function encodeForm(form) {
  const request = new Request('https://encode.invalid/', { method: 'POST', body: form });
  return { body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get('content-type') };
}

module.exports = { Transport, canonical, forbiddenCloud, privateAddress, admits, encodeForm, defaultResolver };
