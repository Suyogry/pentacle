'use strict';
// Builder-only visual fixture. No provider, daemon, or real microphone is used.
// Run: node test/voice_companion_visual.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const assets = path.resolve(__dirname, '../server/voice-client');
  const outputDir = process.env.PENTACLE_VISUAL_OUTPUT_DIR || (process.platform === 'win32' ? os.tmpdir() : '/tmp');
  let mode = 'ready', sessionRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/voice/v1/status') {
      if (mode === 'auth') { res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'authentication_required' })); return; }
      const ready = mode === 'ready';
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ protocol: 1, enabled: true, ready, backend_connected: true, assistant_available: true, reason: ready ? null : 'api_key_missing' }));
      return;
    }
    if (req.url.startsWith('/api/voice/v1/sessions')) {
      sessionRequests++;
      res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'fixture_no_sessions' })); return;
    }
    const name = req.url === '/voice/' ? 'index.html' : req.url.slice('/voice/'.length);
    if (!['index.html', 'style.css', 'client.js'].includes(name)) { res.writeHead(404).end(); return; }
    const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'application/javascript' : 'text/html';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(assets, name)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const candidates = [process.env.PENTACLE_VISUAL_BROWSER, chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  const executablePath = candidates.find(candidate => fs.existsSync(candidate));
  let browser;
  try {
    if (!executablePath) throw new Error('Chromium is unavailable. Install the configured Playwright browser or set PENTACLE_VISUAL_BROWSER.');
    browser = await chromium.launch({ headless: true, executablePath });
    const results = [];
    for (const [label, width, height, colorScheme] of [['desktop', 1440, 900, 'dark'], ['mobile', 390, 844, 'dark'], ['small', 320, 700, 'light']]) {
      mode = 'ready';
      const page = await browser.newPage({ viewport: { width, height }, colorScheme });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(() => {
        window.__voiceMicrophoneRequests = 0;
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
          window.__voiceMicrophoneRequests++;
          throw new DOMException('Fixture denies microphone access without touching hardware.', 'NotAllowedError');
        } });
      });
      await page.goto('http://127.0.0.1:' + server.address().port + '/voice/');
      await page.getByText('Ready when you are', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.__voiceMicrophoneRequests), 0);
      const start = page.getByRole('button', { name: 'Start conversation', exact: true });
      assert.equal(await start.isEnabled(), true);
      assert.equal(await page.getByRole('button', { name: 'End conversation', exact: true }).isEnabled(), false);
      const sizes = await page.locator('button').evaluateAll(buttons => buttons.filter(button => !button.hidden).map(button => ({ name: button.textContent, height: button.getBoundingClientRect().height, width: button.getBoundingClientRect().width })));
      assert.ok(sizes.every(button => button.height >= 44 && button.width >= 44), 'visible controls have usable touch targets');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, label + ' has no horizontal overflow');
      await page.screenshot({ path: path.join(outputDir, 'pentacle-voice-' + label + '.png'), fullPage: true });

      // The replacement throws before any hardware or paid session is touched.
      await start.click();
      await page.getByText('Voice needs attention', { exact: true }).waitFor();
      await page.getByText(/Microphone access was denied/).waitFor();
      assert.equal(await page.getByText('Microphone off', { exact: true }).count(), 1);
      assert.equal(await page.evaluate(() => window.__voiceMicrophoneRequests), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (label === 'mobile') await page.screenshot({ path: path.join(outputDir, 'pentacle-voice-error.png'), fullPage: true });

      mode = 'missing-key';
      await page.getByRole('button', { name: 'Check connection', exact: true }).click();
      await page.getByText('Setup needed', { exact: true }).waitFor();
      await page.getByText(/Add an OpenAI project API key/).waitFor();
      assert.equal(await start.isEnabled(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      mode = 'auth';
      await page.getByRole('button', { name: 'Check connection', exact: true }).click();
      await page.getByText(/Your sign-in has expired/).waitFor();
      assert.equal(await start.isEnabled(), false);
      assert.deepEqual(errors, []);
      results.push({ label, width, height, colorScheme, noHorizontalOverflow: true, accessibleControls: true, deniedMicAndSetupAndAuthStates: true });
      await page.close();
    }
    assert.equal(sessionRequests, 0, 'fixture must never create a speech session');
    console.log(JSON.stringify({ browser: path.basename(executablePath), providerCalls: 0, realMicrophoneRequests: 0, results }, null, 2));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
