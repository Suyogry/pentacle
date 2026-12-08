'use strict';
// Wave 2h: the digit-only check on listening rewrites.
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
  assert.equal(spokenRewrite('x', out('a'.repeat(521))), null);
  assert.equal(spokenRewrite('x', out('a'.repeat(520))), 'a'.repeat(520));
  assert.equal(spokenRewrite('x', out('One. Two. Three. Four. Five. Six.')), 'One. Two. Three. Four. Five. Six.');
  assert.equal(spokenRewrite('x', out('One. Two. Three. Four. Five. Six. Seven.')), null, 'over six sentences');
});
