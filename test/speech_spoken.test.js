'use strict';
// Waves 2h and 2j: the checks on listening rewrites and the reply parts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spokenRewrite } = require('../server/speech/conversation');
const out = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];

test('the number check: separators and leading zeros are not new numbers; changed digits are', () => {
  assert.equal(spokenRewrite('Exit code 0.', out('Exit code 0.')), 'Exit code 0.');
  assert.equal(spokenRewrite('About 1,200 lines.', out('About 1200 lines.')), 'About 1200 lines.');
  assert.equal(spokenRewrite('At 02:09Z.', out('At two oh nine, UTC.')), 'At two oh nine, UTC.');
  assert.equal(spokenRewrite('At 02:09Z.', out('At 2:09 UTC.')), 'At 2:09 UTC.');
  assert.equal(spokenRewrite('At 14:30.', out('At 2:30 PM.')), null);
  assert.equal(spokenRewrite('Cost 0.80.', out('Cost 0.8.')), null, 'a changed decimal is new');
  assert.equal(spokenRewrite('Three items.', out('Three items, 4 left.')), null);
});

test('the shape check: tools, markdown, URLs, empty and over-long text fall back', () => {
  assert.equal(spokenRewrite('x', [{ type: 'function_call', name: 'pentacle_request', arguments: '{}' }, ...out('x')]), null);
  assert.equal(spokenRewrite('x', out('**x**')), null);
  assert.equal(spokenRewrite('x', out('See https://example.com')), null);
  assert.equal(spokenRewrite('x', out('   ')), null);
  assert.equal(spokenRewrite('x', out('a'.repeat(2001))), null);
  assert.equal(spokenRewrite('x', out('a'.repeat(2000))), 'a'.repeat(2000));
  const seven = 'One. Two. Three. Four. Five. Six. Seven.';
  assert.equal(spokenRewrite(seven, out(seven)), seven, 'no sentence limit');
});

test('the completeness check: a rewrite keeps at least 70% of the words', () => {
  const original = 'one two three four five six seven eight nine ten';
  assert.equal(spokenRewrite(original, out('one two three four five six seven')), 'one two three four five six seven');
  assert.equal(spokenRewrite(original, out('one two three four five six')), null);
  assert.equal(spokenRewrite('**one** two', out('one two')), 'one two', 'markdown is not counted as words');
  const links = 'See https://a.example/x, https://b.example/y and https://c.example/z for the full details today.';
  assert.equal(spokenRewrite(links, out('See the three links for the full details today.')), 'See the three links for the full details today.');
});

test('passages split at sentences within 1,200 characters and lose nothing', () => {
  const { passages } = require('../server/speech/conversation');
  const text = Array.from({ length: 100 }, (_, i) => `Sentence ${i} has a few words.`).join(' ');
  const parts = passages(text);
  assert.ok(parts.length >= 3 && parts.every(p => p.length <= 1200 && /\.$/.test(p)));
  assert.equal(parts.join(' '), text);
  const huge = 'word '.repeat(600).trim();
  const split = passages(huge);
  assert.ok(split.every(p => p.length <= 1200)); assert.equal(split.join(' '), huge);
  assert.deepEqual(passages('Short.'), ['Short.']);
});
