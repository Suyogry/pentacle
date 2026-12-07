'use strict';
// Test-only TLS material, created fresh for each run with the system openssl
// and deleted afterwards. A missing openssl is a setup failure, never a skip.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function openssl(args, cwd) {
  try { return execFileSync('openssl', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('test setup: the system openssl is required to create the test CA');
    throw new Error('test setup: openssl failed: ' + (error.stderr || error.message));
  }
}

// Returns { ca, key, cert, otherCa, otherKey, otherCert, cleanup }. The leaf
// is valid for the given DNS names and IPs; `other*` is a separate CA/leaf
// for wrong-certificate fixtures.
function createTestTls({ names = ['example.test', 'mac.test', 'localhost'], ips = ['127.0.0.1', '::1'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentacle-tls-'));
  const make = prefix => {
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Pentacle test CA ' + prefix,
      '-keyout', prefix + '-ca.key', '-out', prefix + '-ca.pem'], dir);
    const ext = ['basicConstraints=CA:FALSE', 'keyUsage=digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth',
      'subjectAltName=' + [...names.map(n => 'DNS:' + n), ...ips.map(i => 'IP:' + i)].join(',')].join('\n');
    fs.writeFileSync(path.join(dir, prefix + '.ext'), ext + '\n');
    openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + names[0], '-keyout', prefix + '.key', '-out', prefix + '.csr'], dir);
    openssl(['x509', '-req', '-in', prefix + '.csr', '-CA', prefix + '-ca.pem', '-CAkey', prefix + '-ca.key', '-CAcreateserial',
      '-days', '2', '-extfile', prefix + '.ext', '-out', prefix + '.pem'], dir);
    const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
    return { ca: read(prefix + '-ca.pem'), key: read(prefix + '.key'), cert: read(prefix + '.pem') };
  };
  const main = make('main'); const other = make('other');
  return { ...main, otherCa: other.ca, otherKey: other.key, otherCert: other.cert,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

module.exports = { createTestTls };
