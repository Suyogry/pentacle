'use strict';
// STT accuracy scoring helpers (Wave 2c packet section 4). One normaliser is
// applied identically to labels, prompts and transcripts.

const CONTRACTIONS = [
  [/\bcan't\b/g, 'can not'], [/\bwon't\b/g, 'will not'], [/\bshan't\b/g, 'shall not'],
  [/\b(\w+)n't\b/g, '$1 not'], [/\bi'm\b/g, 'i am'], [/\blet's\b/g, 'let us'],
  [/\b(\w+)'re\b/g, '$1 are'], [/\b(\w+)'ll\b/g, '$1 will'], [/\b(\w+)'ve\b/g, '$1 have'],
  [/\b(\w+)'d\b/g, '$1 would'], [/\b(it|that|what|there|here|who|he|she)'s\b/g, '$1 is'],
  [/\b(\w+)'s\b/g, '$1'],
];
// Fixed format equivalences (packet section 4), applied after contractions.
const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const EQUIVALENCES = [
  [/\b(10|[1-9])(?:st|nd|rd|th)\b/g, (_, n) => ORDINALS[Number(n)]],
  [/\b(\d+) ?mb\b/g, '$1 megabytes'], [/\bmb\b/g, 'megabytes'], [/\bv\.? ?(\d+)\b/g, 'version $1'],
  [/\bokay\b/g, 'ok'], [/(?<!\bthe )\b(\d{1,3})s\b/g, '$1 seconds'],
];
const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven',
  'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function numbers(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const unit = UNITS.indexOf(t), ten = TENS.indexOf(t);
    if (ten >= 2) {
      const next = UNITS.indexOf(tokens[i + 1]);
      if (next >= 1 && next <= 9) { out.push(String(ten * 10 + next)); i++; } else out.push(String(ten * 10));
    } else if (unit >= 0) out.push(String(unit));
    else out.push(t);
  }
  return out;
}

function tokens(text) {
  let s = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[‘’ʼ`]/g, "'");
  for (const [pattern, value] of CONTRACTIONS) s = s.replace(pattern, value);
  for (const [pattern, value] of EQUIVALENCES) s = s.replace(pattern, value);
  // "twenty-one" style hyphens become spaces first, then everything else.
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  return s ? numbers(s.split(' ')) : [];
}
const normalise = text => tokens(text).join(' ');

// Every phrase occurs as a whole-word token sequence, in the listed order,
// without overlap.
function criticalPreserved(transcript, phrases) {
  const words = tokens(transcript);
  let at = 0;
  for (const phrase of phrases) {
    const want = tokens(phrase);
    if (!want.length) return false;
    let found = -1;
    for (let i = at; i + want.length <= words.length; i++) {
      if (want.every((w, j) => words[i + j] === w)) { found = i; break; }
    }
    if (found < 0) return false;
    at = found + want.length;
  }
  return true;
}

// Word error rate (reported only; never the authority oracle).
function wer(reference, hypothesis) {
  const r = tokens(reference), h = tokens(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const row = [i];
    for (let j = 1; j <= h.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[h.length] / r.length;
}

module.exports = { tokens, normalise, criticalPreserved, wer };
