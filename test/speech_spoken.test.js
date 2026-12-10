'use strict';
// Waves 2h and 2k: the checks on spoken summaries and the fallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spokenSummary: spokenRewrite, spokenFallback, asks } = require('../server/speech/conversation');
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
  assert.equal(spokenRewrite('x', out('a'.repeat(601))), null);
  assert.equal(spokenRewrite('x', out('a'.repeat(600))), 'a'.repeat(600));
  const seven = 'One. Two. Three. Four. Five. Six. Seven.';
  assert.equal(spokenRewrite(seven, out(seven)), seven, 'no sentence limit');
});

test('a summary may not ask anything: questions are added by the server', () => {
  assert.equal(spokenRewrite('Ship it?', out('It asks whether to ship?')), null);
});

test('asks: questions from the last paragraph, verbatim and bounded; else a needed action', () => {
  assert.equal(asks('Done. **Ship 1a?** Or 1b? Why? "Really?"'), 'It asks: Or 1b? Why? "Really?"');
  assert.equal(asks('Ship it? See https://x.example/a.'), 'It asks: Ship it?', 'a remark after a closing question keeps it an ask');
  assert.equal(asks('Which option do you want, 1a or 1b? I recommend 1a.'), 'It asks: Which option do you want, 1a or 1b?');
  assert.equal(asks('Which option do you want, 1a or 1b? I recommend 1a.', true), 'It asks: Which option do you want, 1a or 1b?');
  assert.equal(asks('Should I roll back the deploy? Thanks!'), 'It asks: Should I roll back the deploy?');
  assert.equal(asks('Should I promote it to production? I will hold until you answer.'), 'It asks: Should I promote it to production?');
  assert.equal(asks('Done.\n\nWhy did it fail? Because the cache was stale.'), '', 'an answered question in the last paragraph is rhetorical');
  assert.equal(asks('Done.\n\nThe build needs your SSH key on the runner.'), 'It needs: The build needs your SSH key on the runner.', 'a stated need is an ask');
  assert.equal(asks('Is https://x.example/a right?'), 'It asks: Is a link right?');
  assert.equal(asks('No questions here.'), '');
  assert.equal(asks('Why did it fail? The cache was stale.\n\nIt is fixed now.'), 'It asks: Why did it fail?', 'a possible question is spoken rather than lost');
  const body = 'Deploy finished and checks passed. '.repeat(10);
  for (const waiting of [false, true]) {
    assert.equal(asks(body + '\n\nWhich one, 1a or 1b? I recommend 1a.\n\nLet me know.', waiting), 'It asks: Which one, 1a or 1b?');
    assert.equal(asks(body + '\n\nWhich one, 1a or 1b? I recommend 1a.\n\nThanks!', waiting), 'It asks: Which one, 1a or 1b?');
    assert.equal(asks(body + '\n\nWhich one, 1a or 1b? I recommend 1a.\n\n- 1a: roll back\n- 1b: keep', waiting), 'It asks: Which one, 1a or 1b? Options: 1a: roll back 1b: keep');
  }
  for (const waiting of [false, true]) {
    assert.equal(asks('Done.\n\nCan you approve the PR? It is ready for review.', waiting), 'It asks: Can you approve the PR?');
    assert.equal(asks('Done.\n\nShould I merge it? It was approved by CI.', waiting), 'It asks: Should I merge it?');
    assert.equal(asks('Done.\n\nCould you check the logs? It is in /var/log.', waiting), 'It asks: Could you check the logs?');
  }
  assert.equal(asks('Why did it fail? Because the cache was stale.', true), 'It needs: Why did it fail?', 'an answer sentence is never the needed action');
  assert.equal(asks('All done.\n\nThanks!', true), 'It needs: All done.', 'a thank-you is never the needed action');
  assert.equal(asks('Run this:\n\n```sql\nselect * from t where id = ?\n```'), '', 'code is not an ask');
  assert.equal(asks('Plan below.\n\nWaiting on you: approve the migration window or pick another time.'),
    'It needs: Waiting on you: approve the migration window or pick another time.');
  assert.equal(asks('All set.\n\nPlease confirm the target branch before I merge.'), 'It needs: Please confirm the target branch before I merge.');
  assert.equal(asks('The plan is ready.', true), 'It needs: The plan is ready.', 'a question-kind reply needs its last sentence');
  assert.equal(asks('The plan is ready.'), '');
  const longQ = Array.from({ length: 3 }, (_, i) => 'Should I keep option ' + i + ' ' + 'and more words '.repeat(20) + '?');
  const said = asks(longQ.join(' '));
  assert.ok(said.length - 'It asks: '.length <= 600 && said.endsWith(longQ[2]), 'bounded, last whole');
  assert.equal(asks('Which should I do?\n\n1a. Roll back.\n1b. Keep it.', true), 'It asks: Which should I do? Options: 1a. Roll back. 1b. Keep it.');
  assert.equal(asks('Context first.\nWhich should I do?\n- 1a. Roll back.\n- 1b. Keep it.'), 'It asks: Which should I do? Options: 1a. Roll back. 1b. Keep it.');
  assert.equal(asks('Should I roll back?\n\nLet me know.'), 'It asks: Should I roll back?', 'a sign-off does not hide the question');
  assert.equal(asks('All done.\n\nLet me know if you have any questions.'), '', 'a courtesy ending is not an ask');
  assert.equal(asks('Ready.\n\nLet me know which branch to merge.'), 'It needs: Let me know which branch to merge.');
  const longNeed = asks('Please confirm ' + 'this long thing '.repeat(40) + 'now.');
  assert.ok(longNeed.length - 'It needs: '.length <= 300 && !longNeed.endsWith(' '));
});

test('a summary may be much shorter than the reply', () => {
  const original = 'one two three four five six seven eight nine ten. '.repeat(50);
  assert.equal(spokenRewrite(original, out('It lists the numbers to ten.')), 'It lists the numbers to ten.');
});

test('the fallback: a short reply whole, a long one as leading sentences up to 400 characters and an offer', () => {
  assert.equal(spokenFallback('**Done.** All clear.'), 'Done. All clear.');
  const five = 'a'.repeat(499) + '.';
  assert.equal(spokenFallback(five), five);
  const long = Array.from({ length: 40 }, (_, i) => `Sentence ${i} has a few words.`).join(' ');
  const said = spokenFallback(long);
  assert.ok(said.endsWith(' Ask me for the details.'));
  const lead = said.slice(0, -' Ask me for the details.'.length);
  assert.ok(lead.length <= 400 && long.startsWith(lead) && /\.$/.test(lead));
  assert.ok(lead.length > 350, 'fills up to the limit');
  const run = 'word '.repeat(200).trim();
  const cut = spokenFallback(run).slice(0, -' Ask me for the details.'.length);
  assert.ok(cut.length <= 400 && run.startsWith(cut) && !cut.endsWith(' '), 'one long sentence is cut at a word');
  assert.equal(spokenFallback(''), '');
  const asking = long + ' Should I keep option 1a?';
  const withQ = spokenFallback(asking);
  const needing = spokenFallback(long, true);
  assert.ok(needing.endsWith(' It needs: Sentence 39 has a few words.') && !needing.includes('Ask me for the details'));
  assert.ok(withQ.endsWith(' It asks: Should I keep option 1a?') && !withQ.includes('Ask me for the details'));
  assert.equal(spokenFallback('Short. Keep it?'), 'Short. Keep it?', 'a short reply is spoken whole');
  assert.ok(spokenFallback(long + '\n\nLet me know if you have any questions.').endsWith(' Ask me for the details.'));
});
