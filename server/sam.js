module.exports.config = { api: { bodyParser: { sizeLimit: "10mb" } } };
const { trackUser, trackEvent, saveUserProfile, getUserProfile, updateUserEmail, supabaseQuery } = require('./_supabase');
const { normalizeSamContext, buildBrainPrompt } = require('./_context');
const { checkGate } = require('./_gate');
const { platformPrompt, specFor, enforcePlatforms } = require('./_platforms');
const { getSessionEmail } = require('./_session');
const NB = require('./_notebook'); // Patch AR — SAM's notebook
const { evolveVoice } = require('./_voiceEvolve'); // Patch AU — Voice DNA evolves with every story
const { capI, writeFormulaScript, applySheetScript, dayNumber, earlySents: _swEarly, UNDONE_RE: _SW_UNDONE } = require('./_scriptWriter'); // Patch AY
const RES = require('./_results'); // Patch BE — How did it do?

// Patch AV — SAM knows today's date and time, in the creator's own time zone (cookie set by the app).
function tzFromReq(req) {
  let tz = 'America/New_York';
  const m = String((req.headers && req.headers.cookie) || '').match(/(?:^|;\s*)sam_tz=([^;]+)/);
  if (m) { try { const c = decodeURIComponent(m[1]); new Intl.DateTimeFormat('en-US', { timeZone: c }); tz = c; } catch (_) {} }
  return tz;
}
function nowLine(req) {
  const tz = tzFromReq(req);
  const d = new Date();
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d);
  return `\n\nTODAY: ${day}, ${time} (${tz}). This is the real current date and time — use it for any date math (days until, how long ago, someone's age, a project's day count). Never say you don't know the date.`;
}

// v9.118.16 (Patch C) — derive structured script_beats[] from [BEAT: ...] markers
// emitted per v9.118.15 instructions. Additive: full_script stays unchanged,
// script_beats[] is a parallel structured view consumed by both UI and PDF renderers.
function parseScriptBeats(scriptText, pace) {
  if (!scriptText || typeof scriptText !== 'string') return [];

  const BEAT_DEFS = [
    { key: 'opening', label: 'Opening',     timing: '0–3s',     match: /^\s*\[BEAT:\s*Opening\s*\]\s*$/i },
    { key: 'setup',   label: 'Setup',       timing: '3–15s',    match: /^\s*\[BEAT:\s*Setup\s*\]\s*$/i },
    { key: 'risk',    label: 'The Risk',    timing: '15–30s',   match: /^\s*\[BEAT:\s*Risk\s*\]\s*$/i },
    { key: 'turn',    label: 'The Turn',    timing: '30–50s',   match: /^\s*\[BEAT:\s*Turn\s*\]\s*$/i },
    { key: 'payoff',  label: 'The Payoff',  timing: '50–70s',   match: /^\s*\[BEAT:\s*Payoff\s*\]\s*$/i },
    { key: 'cta',     label: 'Your Call',   timing: 'Final 5s', match: /^\s*\[BEAT:\s*CTA\s*\]\s*$/i },
  ];

  const lines = scriptText.split('\n');
  const beats = [];
  let current = null;

  for (const line of lines) {
    const def = BEAT_DEFS.find(d => d.match.test(line));
    if (def) {
      if (current) beats.push(current);
      current = { key: def.key, label: def.label, timing: def.timing, content: '' };
    } else if (current) {
      current.content += (current.content ? '\n' : '') + line;
    }
    // lines before first marker are discarded
  }
  if (current) beats.push(current);

  const out = beats.map(b => ({ ...b, content: b.content.trim() })).filter(b => b.content);

  // Patch W.3 — timings follow the actual script length instead of a fixed 0–70s template.
  // Words-per-minute by pace; delivery notes in (parentheses) are not spoken.
  const wpm = { fast: 170, natural: 150, slow: 125 }[pace] || 150;
  const _total = out.reduce((n, b) => n + Math.max(2, Math.round(b.content.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean).length / wpm * 60)), 0);
  let t = 0;
  for (const b of out) {
    const words = b.content.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean).length;
    const secs = Math.max(2, Math.round(words / wpm * 60));
    const start = Math.round(t), end = Math.round(t + secs);
    // Patch BG — minutes once a script runs past a minute and a half (long-form)
    const mm = x => Math.floor(x / 60) + ':' + String(x % 60).padStart(2, '0');
    b.timing = (_total > 90) ? mm(start) + '–' + mm(end) : start + '–' + end + 's';
    t += secs;
  }
  return out;
}

// Patch W.2 — URL guard. The model sometimes misspells the creator's own domain in
// ready-to-post captions (e.g. "societyforcreators.com" for "samforcreators.com").
// Allowed domains = anything that appears in what the creator typed (spoken forms like
// "Sam for creators.com" are joined). Output domains that are near-misses of an allowed
// domain are corrected; unrelated domains (tiktok.com, etc.) are left alone.
const URL_TLDS = 'com|co|io|net|org|app|ai|tv|me|us|shop|store|studio|xyz|ca|uk';
function collectAllowedDomains(texts) {
  const allowed = new Set();
  const re = new RegExp(`((?:[a-z0-9-]+\\s+){0,3}[a-z0-9-]+)\\s*\\.\\s*(${URL_TLDS})\\b`, 'gi');
  for (const t of texts) {
    if (!t || typeof t !== 'string') continue;
    let m;
    while ((m = re.exec(t))) {
      const words = m[1].toLowerCase().split(/\s+/).filter(Boolean);
      const tld = m[2].toLowerCase();
      for (let k = 1; k <= words.length; k++) allowed.add(words.slice(-k).join('') + '.' + tld);
    }
  }
  return allowed;
}
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return d[a.length][b.length];
}
function guardUrls(obj, allowed) {
  if (!allowed.size) return { obj, fixes: [] };
  const fixes = [];
  const list = [...allowed].filter(d => d.split('.')[0].length >= 6);
  // Patch AC — catch lookalikes with accented letters ("sáforcreators.com"), not just a-z.
  const re = new RegExp(`(?<![\\p{L}\\p{N}-])([\\p{L}\\p{N}-]{4,})\\.(${URL_TLDS})(?![\\p{L}\\p{N}])`, 'giu');
  const fix = (str) => str.replace(re, (whole, name, tld) => {
    const dom = (name + '.' + tld).toLowerCase();
    if (allowed.has(dom)) return whole;
    const plain = dom.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (plain !== dom && allowed.has(plain)) { fixes.push(dom + ' → ' + plain); return plain; }
    let best = null, bestScore = 1;
    for (const a of list) {
      if (a.split('.').pop() !== tld.toLowerCase()) continue;
      const score = editDistance(dom, a) / Math.max(dom.length, a.length);
      if (score < bestScore) { bestScore = score; best = a; }
    }
    if (best && bestScore <= 0.4) { fixes.push(dom + ' → ' + best); return best; }
    return whole;
  });
  const walk = (v) => {
    if (typeof v === 'string') return fix(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = walk(v[k]); return v; }
    return v;
  };
  return { obj: walk(obj), fixes };
}

// Patch AE — the creator's sign-off, typed once in their brand settings (cleaned; max 200 chars).
function cleanSignOff(v) {
  let t = String(v || '').replace(/\s+/g, ' ').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  if (t.length < 3 || t.length > 200) return '';
  if (!/[.!?…]$/.test(t)) t += '.';
  return t;
}
// Patch AL — the creator's story profile (brand settings): their background (the underdog, in their
// own words) and their series hashtag. Both are creator-stated, so SAM may use them verbatim.
function cleanStoryProfile(v) {
  v = (v && typeof v === 'object') ? v : {};
  const background = String(v.background || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  let tag = String(v.seriesTag || '').trim().split(/\s+/)[0] || '';
  tag = tag.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '');
  // Patch AY — series start date (Day N) and up to 3 of the creator's best scripts (examples).
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(v.startDate || '')) ? String(v.startDate) : '';
  const bestScripts = (Array.isArray(v.bestScripts) ? v.bestScripts : []).map(x => String(x || '').trim().slice(0, 3000)).filter(x => x.length > 40).slice(0, 4);
  return { background, seriesTag: tag.length >= 2 ? '#' + tag : '', startDate, bestScripts };
}

// Patch AL — the formula, checked in code after SAM writes. Opening must open a loop (if it doesn't,
// "Let me explain." goes right after the hook); every other step is verified against the final script
// and shown to the creator as a map: step → the exact line → where it came from.
const FORMULA_STEPS = [
  { step: 'Anchor',         beat: 'Opening', ask: '' },
  { step: 'Open loop',      beat: 'Opening', ask: '' },
  { step: 'Underdog',       beat: 'Setup',   ask: 'What about your background made this harder for you than it would be for a pro?' },
  { step: 'Stakes',         beat: 'Risk',    ask: 'Is there a deadline, a promise, or a cost riding on this?' },
  { step: 'Struggle',       beat: 'Turn',    ask: 'What part of this was harder than you expected?' },
  { step: 'Payoff',         beat: 'Payoff',  ask: '' },
  { step: 'Viewer turn',    beat: 'Your Call', ask: 'Who watching this needs to hear it, and what would you tell them?' },
  { step: 'Series thread',  beat: 'Your Call', ask: 'What\'s next in the build? SAM ends with it so viewers come back for the next video.' },
  { step: 'Sign-off',       beat: 'Your Call', ask: '' },
  { step: 'Series hashtag', beat: 'Posts',   ask: '' }
];
const LOOP_RE = /\?|\b(let me explain|i'?ll explain|here'?s (the part|what|why|how|the thing)|never told|let me (show|tell) you|stick (around|with me)|wait (till|until)|you'?ll see|what happened next|but first)\b/i;
const ANCHOR_RE = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|day|days|week|weeks|month|months|year|years)\b/i;
function _beatRange(lines, name) {
  const at = lines.findIndex(l => new RegExp('^\\s*\\[BEAT:\\s*' + name + '\\s*\\]', 'i').test(l));
  if (at < 0) return null;
  let end = lines.findIndex((l, i) => i > at && /^\s*\[BEAT:/i.test(l));
  if (end < 0) end = lines.length;
  return [at + 1, end];
}
function _beatText(script, name) {
  const lines = String(script || '').split('\n'); const r = _beatRange(lines, name);
  return r ? lines.slice(r[0], r[1]).join(' ').trim() : '';
}
function enforceOpenLoop(parsed, hookIn, phraseIn) {
  const H = (parsed && parsed.hook) || hookIn || '';
  const PH = phraseIn || 'Let me explain.';
  if (!parsed) return false;
  let added = false;
  for (const f of ['full_script', 'narration_script']) {
    if (typeof parsed[f] !== 'string' || !parsed[f]) continue;
    const lines = parsed[f].split('\n'); const r = _beatRange(lines, 'Opening');
    if (!r) continue;
    const body = lines.slice(r[0], r[1]).join('\n');
    if (!phraseIn && LOOP_RE.test(body)) continue;
    if (phraseIn && _normSentence(body).includes(_normSentence(PH))) continue;
    let i = H ? lines.findIndex((l, k) => k >= r[0] && k < r[1] && l.includes(H)) : -1;
    if (i >= 0) {
      const hook = /[.!?…]$/.test(H.trim()) ? H : H.trim() + '.';
      lines[i] = lines[i].replace(H, hook + ' ' + PH);
    } else {
      i = lines.findIndex((l, k) => k >= r[0] && k < r[1] && l.trim());
      if (i < 0) continue;
      const parts = lines[i].match(/[^.!?…]+(?:[.!?…]+|$)/g) || [lines[i]];
      parts.splice(1, 0, ' ' + PH + ' ');
      lines[i] = parts.join('').replace(/\s{2,}/g, ' ').trim();
    }
    parsed[f] = lines.join('\n'); added = PH;
  }
  return added;
}
// Patch AM — the creator's own opening wins. If their story starts with an anchor line (a number, under
// 30 words) the hook is that line, unless SAM's hook keeps the same numbers and most of the same words.
// A loop phrase the creator wrote ("Let me explain.") is the one the Opening uses.
function _storyOnly(moment) { return String(moment || '').split(/\n\n\(The creator added/)[0].trim(); }
function creatorOpening(moment) {
  const story = _storyOnly(moment);
  if (!story) return null;
  const sents = (story.match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(Boolean);
  if (!sents.length) return null;
  let first = sents[0].replace(/\s+/g, ' ').replace(/\bmy to\b/i, 'me to').trim();
  first = first.charAt(0).toUpperCase() + first.slice(1);
  if (!/[.!?…]$/.test(first)) first += '.';
  const words = first.split(' ').length;
  const anchor = /\d/.test(first) && words <= 30 ? first : '';
  let loop = '';
  for (const x of sents.slice(1, 4)) {
    const m = x.match(/\b(let me explain|i'?ll explain|here'?s the part i never told you|here'?s (?:what|why|how) [^,.!?]{0,40}|let me (?:show|tell) you[^,.!?]{0,30})/i);
    if (m) { loop = m[0].charAt(0).toUpperCase() + m[0].slice(1) + '.'; break; }
  }
  return { anchor, loop };
}
function applyCreatorOpening(parsed, moment) {
  const co = creatorOpening(moment);
  if (!co || !co.anchor || !parsed) return false;
  const nums = t => (String(t).match(/\d+/g) || []);
  const hook = String(parsed.hook || '');
  const an = new Set(nums(co.anchor)), hn = nums(hook);
  const aw = new Set(_normSentence(co.anchor).split(' ')), hw = _normSentence(hook).split(' ').filter(Boolean);
  const overlap = hw.length ? hw.filter(w => aw.has(w)).length / hw.length : 0;
  const keep = hook && hn.length && hn.every(n => an.has(n)) && [...an].every(n => hn.includes(n)) && overlap >= 0.6;
  if (keep) return false;
  const oldW = new Set(_normSentence(hook).split(' ').filter(Boolean));
  for (const f of ['full_script', 'narration_script']) {
    if (typeof parsed[f] !== 'string') continue;
    const lines = parsed[f].split('\n'); const r = _beatRange(lines, 'Opening');
    if (!r) continue;
    const body = lines.slice(r[0], r[1]).join(' ');
    // drop sentences that restate SAM's old hook, then lead with the creator's line
    const rest = (body.match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(x => {
      const w = _normSentence(x).split(' ').filter(Boolean);
      return w.length && w.filter(t => oldW.has(t)).length / w.length < 0.6;
    });
    lines.splice(r[0], r[1] - r[0], [co.anchor].concat(rest).join(' '));
    parsed[f] = lines.join('\n');
  }
  parsed.hook = co.anchor;
  return true;
}
function _bestSentence(beatText, line) {
  const target = _normSentence(line).split(' ').filter(Boolean);
  if (!target.length || !beatText) return '';
  const sents = (beatText.match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(Boolean);
  let best = '', score = 0;
  for (let i = 0; i < sents.length; i++) for (let k = i + 1; k <= Math.min(sents.length, i + 3); k++) {
    const run = sents.slice(i, k).join(' '); const w = new Set(_normSentence(run).split(' '));
    const sc = target.filter(t => w.has(t)).length / target.length - (w.size > target.length * 2 ? 0.2 : 0);
    if (sc > score) { score = sc; best = run; }
  }
  return score >= 0.5 ? best : '';
}

// Patch AO — the loop line is said once: in the Opening. Copies in later beats are removed.
function dedupeLoop(parsed, phrase) {
  const ph = _normSentence(phrase || '');
  if (!parsed || !ph) return;
  for (const f of ['full_script', 'narration_script']) {
    if (typeof parsed[f] !== 'string' || !parsed[f]) continue;
    const lines = parsed[f].split('\n'); const r = _beatRange(lines, 'Opening');
    if (!r || !_normSentence(lines.slice(r[0], r[1]).join(' ')).includes(ph)) continue;
    for (let i = r[1]; i < lines.length; i++) {
      if (/^\s*\[BEAT:/i.test(lines[i]) || !lines[i].trim()) continue;
      const parts = lines[i].match(/[^.!?…,]+(?:[.!?…,]+|$)/g) || [];
      const kept = parts.filter(x => _normSentence(x) !== ph);
      if (kept.length !== parts.length) {
        let t = kept.join('').replace(/\s{2,}/g, ' ').trim();
        lines[i] = t.charAt(0).toUpperCase() + t.slice(1);
      }
    }
    parsed[f] = lines.join('\n');
  }
}

// Patch BL — the shortest run of sentences in a beat (up to 6) holding at least half the quote's content words.
// Patch BM — a short plain label for each self-check problem (the full sentence is for the writer).
function _scLabel(x) {
  const t = String(x || ''), q = (t.match(/"([^"]{3,70})"/) || [])[1];
  if (/Payoff opens on what is NOT done/.test(t)) return 'the payoff opened on unfinished work';
  if (/future scene/.test(t)) return 'the payoff described the future';
  if (/countdown/.test(t)) return 'the countdown number wasn\'t said';
  if (/Risk beat repeats the hook/.test(t)) return 'the Risk beat repeated the hook';
  if (/new viewer won/.test(t)) return 'unexplained reference' + (q ? ' ("' + q + '")' : '');
  if (/repeats an earlier beat/.test(t)) return 'a repeated line' + (q ? ' ("' + q + '")' : '');
  if (/drifts into the goal/.test(t)) return 'the payoff drifted into future goals';
  if (/CTA never speaks/.test(t)) return 'the call to action didn\'t speak to the viewer';
  return t.split(/[.(]/)[0].trim();
}
function _looseFind(beatText, quote) {
  const tw = _normSentence(quote).split(' ').filter(w => w.length > 3); if (!tw.length || !beatText) return '';
  const ss = (String(beatText).replace(/\(show:[^)]*\)\s*/gi, '').match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(Boolean);
  let best = '', bestSc = 0;
  for (let i = 0; i < ss.length; i++) for (let k = i + 1; k <= Math.min(ss.length, i + 6); k++) {
    const ws = new Set(_normSentence(ss.slice(i, k).join(' ')).split(' '));
    const sc = tw.filter(w => ws.has(w)).length / tw.length - (k - i) * 0.01;
    if (sc >= 0.5 && sc > bestSc) { bestSc = sc; best = ss.slice(i, k).join(' '); }
  }
  return best;
}
function buildFormulaMap(parsed, b, info) {
  if (!parsed || typeof parsed !== 'object') return;
  const script = parsed.full_script || parsed.narration_script || '';
  if (!script) return;
  const norm = _normSentence(script);
  const ai = Array.isArray(parsed.formula_map) ? parsed.formula_map : [];
  const aiFor = name => ai.find(x => x && String(x.step || '').toLowerCase() === name.toLowerCase()) || {};
  const SIGN = cleanSignOff(b.signOff);
  const sp = cleanStoryProfile(b.storyProfile);
  const ctaText = _beatText(script, 'CTA').replace(SIGN, '').trim();
  const HOOK = parsed.hook || ((b.story_architecture || {}).opening) || '';
  const out = [];
  for (const d of FORMULA_STEPS) {
    const a = aiFor(d.step);
    let line = String(a.line || '').trim(), from = String(a.from || '').trim();
    let status = (line && !/^(none|missing|not found|n\/a)/i.test(line)) ? 'used' : 'missing';
    if (status === 'missing') { line = ''; if (!from) from = 'Your story didn\'t give SAM this yet.'; }
    if (status === 'used' && d.beat !== 'Posts' && !norm.includes(_normSentence(line))) {
      // Patch AP — search the step's own beat first, then each other beat on its own (never across beats).
      const own = d.beat === 'Your Call' ? 'CTA' : d.beat;
      let near = _bestSentence(_beatText(script, own), line);
      for (const bn of ['Opening', 'Setup', 'Risk', 'Turn', 'Payoff', 'CTA']) { if (near) break; if (bn !== own) near = _bestSentence(_beatText(script, bn), line); }
      if (!near) near = _looseFind(_beatText(script, own), line);   // Patch BL — short ".." beats split sentences finely
      if (near) line = near;
      else { status = 'edited'; from = 'SAM reworded this one — read the ' + d.beat + ' beat to check it still says what you meant.'; line = ''; }
    }
    if (d.step === 'Anchor' && info.hookFromCreator) { status = 'used'; line = HOOK; from = 'Your story — your own first line.'; }
    if (d.step === 'Anchor' && !ANCHOR_RE.test(HOOK)) { status = 'missing'; line = ''; from = 'The hook has no number, day count or timeframe.'; }
    if (d.step === 'Open loop') {
      if (info.loopAdded) { status = info.loopFromCreator ? 'used' : 'fixed'; line = info.loopAdded; from = info.loopFromCreator ? 'Your story — your own words.' : 'Added by SAM\'s check — the opening didn\'t open a question.'; }
      else if (LOOP_RE.test(_beatText(script, 'Opening'))) { const lm = _beatText(script, 'Opening').match(LOOP_RE); status = 'used'; line = lm && lm[0] !== '?' ? lm[0].charAt(0).toUpperCase() + lm[0].slice(1) + '.' : _beatText(script, 'Opening'); from = 'In your Opening, before 0:05.'; }
    }
    if (d.step === 'Viewer turn' && !/\b(you|your|you're|you've|you'll)\b/i.test(ctaText)) { status = 'missing'; line = ''; from = 'The call to action doesn\'t speak to the viewer.'; }
    if (d.step === 'Sign-off') {
      if (SIGN) { status = 'used'; line = SIGN; from = 'Your brand settings (saved sign-off), added word for word.'; }
      else { status = 'missing'; line = ''; from = 'No sign-off saved — add one in your brand settings.'; }
    }
    if (d.step === 'Series hashtag') {
      const plats = (parsed.platform_strategies || []).filter(p => p && p.platform);
      if (!sp.seriesTag) { status = 'missing'; line = ''; from = 'No series hashtag saved — add one in your brand settings.'; }
      else {
        const first = plats.filter(p => String(p.hashtags || '').split(/\s+/)[0].toLowerCase() === sp.seriesTag.toLowerCase()).length;
        status = (!plats.length || first === plats.length) ? 'used' : 'missing';   // Patch BO — a script Redo has no captions to check
        line = sp.seriesTag; from = plats.length ? 'Your brand settings — first hashtag on ' + first + ' of ' + plats.length + ' platforms.' : 'Your brand settings — pinned first on every platform.';
      }
    }
    // Patch AY — beat-role checks: each formula step has one home.
    const _beatOf = ln => { const n = _normSentence(ln); if (!n) return ''; for (const bn of ['Opening', 'Setup', 'Risk', 'Turn', 'Payoff', 'CTA']) if (_normSentence(_beatText(script, bn)).includes(n)) return bn; return ''; };
    // Patch BK — every story step has a home beat; a line found anywhere else is flagged, not passed.
    const _home = { Underdog: ['Setup'], Stakes: ['Risk', 'Opening'], Struggle: ['Turn'], Payoff: ['Payoff'], 'Viewer turn': ['CTA'] };
    const _why = { Underdog: 'the underdog belongs in the Setup.', Stakes: 'the stakes belong in the Risk beat.', Struggle: 'the struggle belongs in the Turn.', Payoff: 'the payoff belongs in the Payoff beat.', 'Viewer turn': 'the viewer line belongs in Your Call.' };
    if (d.step === 'Payoff' && status === 'used' && line && _beatOf(line) !== 'Payoff') {
      // the sheet may list several proof quotes — show the one the Payoff beat actually says
      const proofs = ((parsed.story_sheet || {}).proof || []);
      const payT = _beatText(script, 'Payoff').replace(/\(show:[^)]*\)\s*/gi, ''), payS = (payT.match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(Boolean);
      let best = '', bestSc = 0;
      for (const pq of proofs) {
        const tw = _normSentence(pq).split(' ').filter(w => w.length > 3); if (!tw.length) continue;
        // the shortest run of Payoff sentences (up to 6, short ".." beats) that holds at least half the quote's words
        for (let i = 0; i < payS.length; i++) for (let k = i + 1; k <= Math.min(payS.length, i + 6); k++) {
          const run = payS.slice(i, k).join(' '), ws = new Set(_normSentence(run).split(' '));
          const sc = tw.filter(w => ws.has(w)).length / tw.length - (k - i) * 0.01;
          if (sc >= 0.5 && sc > bestSc) { bestSc = sc; best = run; }
        }
      }
      if (best) line = best;
    }
    if (status === 'used' && line && _home[d.step]) {
      const at = _beatOf(line);
      if (at && !_home[d.step].includes(at)) { status = 'misplaced'; from = 'This is in the ' + (at === 'CTA' ? 'Your Call' : at) + ' beat — ' + _why[d.step]; }
    }
    if (d.step === 'Anchor') {
      const who = (String(b.moment || '').match(/\bmy (parents|mom|dad|mother|father|wife|husband|kids?|son|daughter|family|grandparents?|brother|sister|partner)\b/i) || [])[0];
      if (who && HOOK && !new RegExp('\\b(' + who.split(' ')[1].replace(/s$/, '') + 's?|' + (who.split(' ')[1] === 'parents' ? 'mom|dad|folks' : 'them') + ')\\b', 'i').test(HOOK + ' ' + _beatText(script, 'Opening'))) {
        status = 'missing'; line = HOOK; from = 'The hook doesn\'t say who it\'s for — your story says "' + who + '".';
      }
    }
    if (d.step === 'Payoff') {
      const pay = _beatText(script, 'Payoff');
      const fut = pay.match(/[^.!?…]*\b(will|i'll|we'll|going to|gonna|christmas day|when (they|she|he) (see|walk))\b[^.!?…]*[.!?…]?/i);
      if (fut && !_normSentence(b.moment || '').includes(_normSentence(fut[0]))) { status = 'sam'; line = fut[0].trim(); from = 'A future scene — not something you can show today. The payoff should be proof of what\'s done.'; }
      // Patch BK — the payoff can't open on what isn't done
      const _ps = (pay.replace(/\(show:[^)]*\)/gi, '').match(/[^.!?…]+(?:[.!?…]+|$)/g) || []).map(x => x.trim()).filter(Boolean);
      const _undone = _swEarly(_ps).find(x => _SW_UNDONE.test(x));
      if (_undone && status !== 'sam') { status = 'misplaced'; line = _undone; from = 'The payoff opens on what isn\'t done yet. Open on what viewers can see today — the rest belongs in the Turn or "Next up".'; }
    }
    // Patch BB — the creator's countdown ("29 days left") must be spoken, and the Risk beat can't repeat the hook.
    if (d.step === 'Stakes') {
      const cd = String(b.moment || '').match(/\b(\d+)\s+(days?|weeks?|hours?)\s+(left|to go|away|until|till|before)\b/i);
      const spoken = script.replace(/\[BEAT:[^\]]*\]/g, ' ');
      if (cd && !new RegExp('\\b' + cd[1] + '\\b').test(spoken)) { status = 'missing'; line = ''; from = 'Your countdown "' + cd[0] + '" is never said — it\'s the urgency.'; }
      else if (HOOK) {
        const hw = new Set(_normSentence(HOOK).split(' ').filter(w => w.length > 3));
        const rw = _normSentence(_beatText(script, 'Risk')).split(' ').filter(w => w.length > 3);
        if (hw.size >= 4 && rw.length && rw.filter(w => hw.has(w)).length / hw.size >= 0.6) { status = 'misplaced'; from = 'The Risk beat repeats the hook — say each thing once.'; }
      }
    }
    if (d.step === 'Series thread') {
      const m = script.replace(/\[BEAT:[^\]]*\]/g, ' ').match(/[^.!?…]*\b(day \d+|next up|next time|next video|tomorrow)\b[^.!?…]*[.!?…]?/i);
      if (m) { status = 'used'; line = m[0].trim(); if (!from || /fact-check|didn't give SAM|reworded/.test(from)) from = 'Keeps viewers coming back for the next video.'; }
      else if (status !== 'used') { status = 'missing'; line = ''; from = 'Nothing tells viewers what comes next.'; }
    }
    // Patch AM — "from your story" is checked, not taken on SAM's word.
    if (status === 'used' && line && !['Sign-off', 'Series hashtag', 'Open loop', 'Series thread'].includes(d.step) && !(d.step === 'Anchor' && (info.hookFromCreator || (parsed.script_engine && parsed.script_engine !== 'fallback')))) {
      const srcW = new Set(_normSentence([b.moment, b.creatorContext].filter(Boolean).join(' ')).split(' '));
      const lw = _normSentence(line).split(' ').filter(w => w.length > 3 && !/^(that|this|with|from|have|just|like|what|when|there|their|they|about|into|your)$/.test(w));
      const ov = lw.length ? lw.filter(w => srcW.has(w)).length / lw.length : 1;
      if (ov < 0.5) { status = 'sam'; from = 'SAM\'s words — not in your story. Keep it only if it\'s true.'; }
    }
    // Patch BI — show the spoken words only (no "(show: …)" filming cues), starting at a capital letter
    if (line) { line = line.replace(/\(show:[^)]*\)\s*/gi, '').trim(); const cap = line.search(/[A-Z"“]/); if (cap > 0 && cap < 40 && /^[a-z]/.test(line)) line = line.slice(cap); }
    out.push({ step: d.step, beat: d.beat, line, from, status, ask: status === 'missing' ? d.ask : '' });
  }
  // Patch BK — SAM's learning loop, made visible: lessons from your posted results, and her own self-check.
  const _la = Array.isArray(parsed.lessons_applied) ? parsed.lessons_applied : [];
  if (_la.length) out.push({ step: 'Your results', beat: 'Whole script', line: _la.join(' · '), from: 'Lessons from your "How did it do?" checks that SAM followed in this script.', status: 'used', ask: '', plain: true });
  const _sc = parsed.self_check;
  if (_sc && Array.isArray(_sc.issues)) {
    const rem = _sc.remaining || [], fx = _sc.fixed || [];
    out.push(!_sc.issues.length
      ? { step: 'Self-check', beat: 'Whole script', line: 'Passed every formula rule on the first draft.', from: 'SAM checked her own draft before showing it to you.', status: 'used', ask: '', plain: true }
      : { step: 'Self-check', beat: 'Whole script', line: (fx.length ? 'Fixed on her own: ' + fx.map(_scLabel).join('; ') : '') + (rem.length ? (fx.length ? ' · ' : '') + 'Still open: ' + rem.map(_scLabel).join('; ') : ''), from: 'SAM checked her own draft against the formula and rewrote what failed, once, before showing it to you.', status: rem.length ? 'open' : 'fixed', ask: '', plain: true });
  }
  parsed.formula_map = out;
  // Missing steps become SAM's questions (max 2, spec order).
  const asks = out.filter(x => x.ask).map(x => x.ask).slice(0, 2);
  if (asks.length) {
    parsed.gaps = Array.isArray(parsed.gaps) ? parsed.gaps : [];
    for (const q of asks) if (!parsed.gaps.some(g => _normSentence(g) === _normSentence(q))) parsed.gaps.unshift(q);
  }
}

// Patch AE — web addresses the creator gave for THIS story (the story, steering notes, wizard steers).
// Profile/handle domains are not enough on their own: a DIY post shouldn't send people to a brand site.
function storyDomains(b) {
  const steers = (String(b.wizardContext || '').match(/^\s*STEERS:.*$/m) || [''])[0];
  return collectAllowedDomains([b.moment, b.steer, steers]);
}

// Patch AC — tidy spoken text: no "[link]" placeholders, no unfinished fragments at the end of a
// beat ("The work was real. I just.."), and the creator's sign-off always the very last line.
function tidySpoken(parsed, b) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  b = b || {};
  const LINKPH = /\[(?:link|url|website|insert[^\]]*|add[^\]]*)\]|\(link\)|<link>/i;
  const dropLinkSentences = t => String(t).split('\n').map(line => {
    if (!LINKPH.test(line)) return line;
    const kept = _splitSentences(line).filter(x => x !== '\n' && !LINKPH.test(x)).join('').trim();
    return kept || line.replace(new RegExp(LINKPH.source, 'gi'), '').replace(/\s{2,}/g, ' ').trim();
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  for (const f of ['full_script', 'narration_script']) if (typeof parsed[f] === 'string') parsed[f] = dropLinkSentences(parsed[f]);
  // Patch AE — a web address the creator didn't give for this story is left out (its sentence goes;
  // if that would empty the line, only the address phrase goes).
  const okDomains = storyDomains(b);
  const DOM = new RegExp(`(?<![\\p{L}\\p{N}@-])(?:https?:\\/\\/)?(?:www\\.)?([\\p{L}\\p{N}-]{2,}\\.(?:${URL_TLDS}))(?![\\p{L}\\p{N}])(?:\\/[^\\s]*)?`, 'giu');
  const strayDomain = x => [...String(x).matchAll(DOM)].some(m => !okDomains.has(m[1].toLowerCase()));
  const dropStrayDomains = t => String(t).split('\n').map(line => {
    if (!strayDomain(line)) return line;
    // the sentence splitter would cut "site.com" at its dot, so dots inside addresses are protected first
    const parts = _splitSentences(line.replace(DOM, d => d.replace(/\./g, '\u2024'))).map(x => x.replace(/\u2024/g, '.'));
    const kept = parts.filter(x => x !== '\n' && !strayDomain(x)).join('').trim();
    return kept || line.replace(DOM, m => (strayDomain(m) ? '' : m)).replace(/\s+(?:at|on|via|from)\s*([.!?,;:—-]|$)/gi, '$1').replace(/\s{2,}/g, ' ').trim();
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  for (const f of ['full_script', 'narration_script']) if (typeof parsed[f] === 'string') parsed[f] = dropStrayDomains(parsed[f]);
  for (const p of (parsed.platform_strategies || [])) {
    if (p && typeof p.caption === 'string') p.caption = dropStrayDomains(p.caption);
    if (p && typeof p.description === 'string') p.description = dropStrayDomains(p.description);
  }
  if (parsed.story_architecture && typeof parsed.story_architecture.cta === 'string') parsed.story_architecture.cta = dropStrayDomains(parsed.story_architecture.cta);
  for (const p of (parsed.platform_strategies || [])) {
    if (p && typeof p.caption === 'string') p.caption = dropLinkSentences(p.caption);
    if (p && typeof p.description === 'string') p.description = dropLinkSentences(p.description);
  }
  const DANGLE = /(?:^|\s)(just|and|but|so|the|a|an|to|i|was|because|like|then|or|of|my|with|for|that|is)\s*(?:\.{2,}|…)\s*$/i;
  const SIGN_SRC = _normSentence([b.voiceProfile, b.creatorContext, b.moment].filter(Boolean).join(' '));
  const fixScript = (text) => {
    const lines = String(text).split('\n');
    // fragments: a beat whose last line ends on an unfinished phrase loses that fragment
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*\[BEAT:/i.test(lines[i]) || !lines[i].trim()) continue;
      const next = lines.slice(i + 1).find(l => l.trim());
      const endsBeat = !next || /^\s*\[BEAT:/i.test(next);
      if (!endsBeat) continue;
      const parts = _splitSentences(lines[i]).filter(x => x !== '\n' && x.trim());
      if (parts.length > 1 && DANGLE.test(parts[parts.length - 1].trim())) lines[i] = parts.slice(0, -1).join('').trim();
    }
    // sign-off: a line from the creator's own profile/context sitting before other CTA text moves last
    const ctaAt = lines.findIndex(l => /^\s*\[BEAT:\s*CTA\s*\]/i.test(l));
    // Patch BG — only for creators without a saved sign-off and only for the old writer; otherwise it moved
    // the creator's own viewer line ("If you're tackling…", from their story) behind "Next up".
    if (ctaAt >= 0 && SIGN_SRC && !cleanSignOff(b.signOff) && !(parsed.script_engine && parsed.script_engine !== 'fallback')) {
      const body = lines.slice(ctaAt + 1).join(' ');
      const parts = _splitSentences(body).filter(x => x !== '\n' && x.trim());
      const isSign = x => { const n = _normSentence(x); return n.split(' ').length >= 5 && SIGN_SRC.includes(n); };
      const sign = parts.filter(isSign), rest = parts.filter(x => !isSign(x));
      if (sign.length && rest.length && !isSign(parts[parts.length - 1])) {
        return lines.slice(0, ctaAt + 1).concat([rest.join('').trim() + ' ' + sign.join('').trim()]).join('\n');
      }
    }
    return lines.join('\n');
  };
  // Patch AE — the sign-off the creator saved is always the last spoken line (said once).
  const SIGN = cleanSignOff(b.signOff), signN = _normSentence(SIGN);
  const addSignOff = (text) => {
    if (!signN || !String(text).trim()) return text;
    let lines = String(text).split('\n').map(l => {
      if (/^\s*\[BEAT:/i.test(l) || !_normSentence(l).includes(signN)) return l;
      return _splitSentences(l).filter(x => x !== '\n' && _normSentence(x) !== signN).join('').replace(new RegExp(SIGN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '').replace(/\s{2,}/g, ' ').trim();
    });
    // drop lines emptied above (but keep beat markers)
    lines = lines.filter((l, i) => l.trim() || !String(text).split('\n')[i].trim());
    let last = lines.length - 1;
    while (last >= 0 && !lines[last].trim()) last--;
    if (last < 0) return text;
    if (/^\s*\[BEAT:/i.test(lines[last])) lines.splice(last + 1, 0, SIGN);
    else lines[last] = lines[last].trim() + ' ' + SIGN;
    return lines.join('\n');
  };
  for (const f of ['full_script', 'narration_script']) if (typeof parsed[f] === 'string') parsed[f] = fixScript(parsed[f]);
  for (const f of ['full_script', 'narration_script']) if (typeof parsed[f] === 'string') parsed[f] = addSignOff(parsed[f]);
  // Patch AD — a delivery tip that quotes a line the script doesn't contain ("the silence after
  // 'Nobody was watching'") points at nothing: drop it.
  for (const f of ['pacing_note', 'hook_why', 'visual_note']) {
    if (typeof parsed[f] !== 'string' || !parsed[f]) continue;
    const spoken = _normSentence([parsed.full_script, parsed.narration_script, parsed.hook].filter(Boolean).join(' '));
    const quotes = [...parsed[f].matchAll(/(?:^|[\s(—–-])['‘“"]([^'’”"]{8,}?)['’”"](?=[\s.,;:!?)—–-]|$)/g)].map(q => _normSentence(q[1])).filter(q => q.split(' ').length >= 2);
    if (spoken && quotes.some(q => !spoken.includes(q))) parsed[f] = '';
  }
  return parsed;
}

// Patch X.1 — fact-check pass. After the playbook is written, a fast second model reads
// the script, hook and captions and lists every sentence that states something the creator
// did not say (events, numbers, stakes, consequences, feelings, results). Those sentences are
// removed from the script and captions (never emptying a beat) and reported back so the
// creator can re-add anything that was actually true. Fails open: on any error or timeout
// the playbook is returned unchanged.
const FACT_CHECK_MODEL = 'claude-haiku-4-5-20251001';
const _normSentence = s => String(s || '').toLowerCase().replace(/[“”"’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function _splitSentences(text) {
  return String(text || '').match(/[^.!?\n]+(?:\.\.+|[.!?]+)?["”’']?|\n/g) || [];
}
// Patch Z.9 — captions are paragraphs, not beats: a paragraph that is entirely unsupported can go.
function _removeCaptionSentences(text, isBad) {
  if (!text) return { text, removed: [] };
  const removed = [];
  const out = String(text).split('\n').map(line => {
    const parts = _splitSentences(line).filter(p => p !== '\n');
    if (!parts.length) return line;
    const kept = parts.filter(p => { const bad = isBad(p); if (bad) removed.push(p.trim()); return !bad; });
    return kept.join('').replace(/\s{2,}/g, ' ').trim();
  });
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), removed };
}
function _removeSentences(text, targets) {
  if (!text || !targets.length) return { text, removed: [] };
  const removed = [];
  const lines = String(text).split('\n');
  const out = lines.map(line => {
    if (/^\s*\[BEAT:/i.test(line)) return line;
    const parts = _splitSentences(line).filter(p => p !== '\n');
    const kept = parts.filter(p => {
      const n = _normSentence(p);
      const hit = n && targets.some(t => t && (n === t || (t.length > 25 && n.includes(t)) || (n.length > 25 && t.includes(n))));
      if (hit) removed.push(p.trim());
      return !hit;
    });
    // never blank a line that had content — keep the original if everything would go
    if (parts.length && !kept.length) { removed.splice(removed.length - parts.length, parts.length); return line; }
    return kept.join('').replace(/\s{2,}/g, ' ').trim();
  });
  return { text: out.join('\n'), removed };
}
async function factCheckPlaybook(apiKey, source, parsed) {
  if (!parsed || typeof parsed !== 'object' || !source) return null;
  const captions = (parsed.platform_strategies || []).map((p, i) => `CAPTION ${i + 1} (${(p && p.platform) || ''}): ${(p && p.caption) || ''}`).join('\n');
  const checkText = [
    `HOOK: ${parsed.hook || ''}`,
    // Patch Z.10 — architecture cards are checked for invented claims too.
    `CARDS:\n${Object.entries(parsed.story_architecture || {}).filter(([k, v]) => k !== 'opening' && typeof v === 'string' && v.trim()).map(([k, v]) => k.toUpperCase() + ': ' + v).join('\n')}`,
    `SCRIPT:\n${parsed.full_script || parsed.narration_script || ''}`,
    captions
  ].join('\n\n');
  const system = `You are a strict fact-checker for a creator's video script. SOURCE is everything the creator actually said. For every sentence in DRAFT, decide whether it is supported by SOURCE.
A sentence is UNSUPPORTED if it states an event, number, result, consequence, stake, feeling, audience reaction, or claim about other people that SOURCE does not say or clearly imply. Generic claims about audiences ("nobody stays", "you lose people in the first ten seconds") are UNSUPPORTED unless SOURCE says them.
Rephrasing, shortening, transitions ("Here's the thing", "So"), calls to action, the creator's sign-off, and restating SOURCE in other words are SUPPORTED.
A sentence that states the MEANING or LESSON of events that are in SOURCE ("The start doesn't have to be impressive", "I keep fixing what I can see") is SUPPORTED — interpreting the creator's own events is the writer's job. Only flag it if it adds a new fact.
Return ONLY JSON: {"unsupported":[{"text":"the exact sentence copied from DRAFT","why":"max 8 words"}]}. Empty array if everything is supported.`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: FACT_CHECK_MODEL, max_tokens: 1200, system,
        messages: [{ role: 'user', content: `SOURCE:\n${source}\n\nDRAFT:\n${checkText}` }] })
    });
    if (!r.ok) return null;
    const j = await r.json();
    const raw = (j.content || []).map(c => c.text || '').join('');
    const m = raw.match(/\{[\s\S]*\}/);
    const list = m ? (JSON.parse(m[0]).unsupported || []) : [];
    // Patch Y.1 — never remove a sentence that is mostly the creator's own words. The checker
    // occasionally flags lines copied straight from SOURCE; a word-overlap test overrules it.
    const srcWords = new Set(_normSentence(source).split(' ').filter(Boolean));
    const STOP = new Set('a an the and or but so to of in on at for with it its i im ive id my me you your was were is are be been just that this then like really'.split(' '));
    const mostlyFromSource = (t) => {
      const w = t.split(' ').filter(x => x && !STOP.has(x));
      if (!w.length) return true;
      return w.filter(x => srcWords.has(x)).length / w.length >= 0.8;
    };
    const targets = list.map(u => _normSentence(u && u.text)).filter(t => t.length >= 8 && !mostlyFromSource(t));
    // Patch Z.9 — the hook can't be cut, so an unsupported hook is flagged for a targeted rewrite.
    const hookN = _normSentence(parsed.hook);
    const hookUnsupported = !!hookN && targets.some(t => t === hookN || hookN.includes(t) || t.includes(hookN));
    const archUnsupported = Object.entries(parsed.story_architecture || {})
      .filter(([k, v]) => k !== 'opening' && typeof v === 'string' && v.trim())
      .filter(([k, v]) => { const n = _normSentence(v); return targets.some(t => n === t || n.includes(t) || (n.length > 20 && t.includes(n))); })
      .map(([k]) => k);
    if (!targets.length) return { removed: [], checked: true, hook_unsupported: false, arch_unsupported: [] };
    const removed = [];
    for (const f of ['full_script', 'narration_script']) {
      if (typeof parsed[f] === 'string') { const o = _removeSentences(parsed[f], targets); parsed[f] = o.text; removed.push(...o.removed); }
    }
    for (const p of (parsed.platform_strategies || [])) {
      if (p && typeof p.caption === 'string') {
        const o = _removeCaptionSentences(p.caption, x => { const n = _normSentence(x); return !!n && targets.some(t => n === t || (t.length > 25 && n.includes(t)) || (n.length > 25 && t.includes(n))); });
        p.caption = o.text; removed.push(...o.removed);
      }
    }
    const unique = [...new Set(removed.map(s => s.replace(/\s+/g, ' ').trim()))].filter(Boolean);
    return { removed: unique, checked: true, hook_unsupported: hookUnsupported, arch_unsupported: archUnsupported };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}


// Patch AG — free guides get checked too. The reader-facing intro and item text may teach and advise
// freely, but anything stated about the CREATOR (their experience, results, tools, what they wish or
// use) or promised as an outcome ("will save you thousands") must come from what the creator said.
// Worksheet lines (blanks, tables, checkboxes) are never touched; a body is never emptied.
const _guideProse = line => !!line.trim() && !/_{3,}|\||\[\s?\]|☐|□/.test(line);
function fixGuideTitle(lm) {
  if (!lm || typeof lm.title !== 'string' || !Array.isArray(lm.items)) return lm;
  const n = lm.items.filter(i => i && (i.heading || i.body)).length;
  if (n < 2) return lm;
  const W = { one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10 };
  lm.title = lm.title.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(thing|lesson|question|tip|step|way|mistake|rule|sign|reason|truth|habit|idea|secret)(s?)\b/i,
    (m, num, noun) => {
      const v = W[num.toLowerCase()] || Number(num);
      if (v === n) return m;
      const cap = /^[A-Z]/.test(noun);
      return `${n} ${cap ? noun[0].toUpperCase() + noun.slice(1).toLowerCase() : noun.toLowerCase()}s`;
    });
  return lm;
}
async function factCheckGuide(apiKey, source, lm) {
  if (!lm || typeof lm !== 'object' || !source || !apiKey) return null;
  const items = Array.isArray(lm.items) ? lm.items : [];
  const draft = [
    lm.intro ? 'INTRO: ' + lm.intro : '',
    ...items.map((it, i) => `ITEM ${i + 1}: ` + String((it && it.body) || '').split('\n').filter(_guideProse).join(' '))
  ].filter(Boolean).join('\n');
  if (!draft.trim()) return null;
  const system = `You check a free guide a creator will give their audience. SOURCE is everything the creator actually said about themselves.
Flag ONLY sentences in DRAFT that (a) state something about the CREATOR — their experience, history, numbers, results, feelings, tools they built or use, what they wish they'd had, what they learned — that SOURCE does not say or clearly imply, or (b) promise the reader a result ("will save you thousands", "guaranteed", "the exact system I use"), or (c) describe something the creator said they PLAN to do as already done ("I completed the bathrooms before…" when SOURCE says that is next).
Advice, instructions and general how-to aimed at the reader are fine. Restating what the creator said in other words is fine.
Return ONLY JSON: {"unsupported":[{"text":"the exact sentence copied from DRAFT"}]}. Empty array if nothing is wrong.`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: FACT_CHECK_MODEL, max_tokens: 800, system,
        messages: [{ role: 'user', content: `SOURCE:\n${source}\n\nDRAFT:\n${draft}` }] })
    });
    if (!r.ok) return null;
    const j = await r.json();
    const m = (j.content || []).map(c => c.text || '').join('').match(/\{[\s\S]*\}/);
    const targets = (m ? (JSON.parse(m[0]).unsupported || []) : []).map(u => _normSentence(u && u.text)).filter(t => t.length >= 8);
    return { removed: applyGuideCuts(lm, targets) };
  } catch (e) { return null; } finally { clearTimeout(timer); }
}
function applyGuideCuts(lm, targets) {
  if (!targets.length) return [];
  const removed = [];
  const bad = x => { const n = _normSentence(x); return !!n && targets.some(t => n === t || (t.length > 20 && n.includes(t)) || (n.length > 20 && t.includes(n))); };
  const cut = text => String(text).split('\n').map(line => {
    if (!_guideProse(line)) return line;
    const parts = _splitSentences(line).filter(x => x !== '\n');
    const keep = parts.filter(x => !bad(x));
    if (keep.length === parts.length) return line;
    parts.filter(bad).forEach(x => removed.push(x.trim()));
    return keep.join('').trim();
  }).filter((l, i, a) => l.trim() || !_guideProse(String(text).split('\n')[i] || 'x')).join('\n').trim();
  if (typeof lm.intro === 'string') { const o = cut(lm.intro); lm.intro = o; }
  for (const it of (lm.items || [])) {
    if (it && typeof it.body === 'string') { const o = cut(it.body); if (o.trim()) it.body = o; }
  }
  return [...new Set(removed)];
}

// Patch Z.4 — number guard. Deterministic backstop for the fact-check: any sentence in the
// script or captions containing a number the creator never said is cut. Same number reading as
// scripts/story-eval.js: digits, number words, compounds ("four hundred"), ordinals from "third",
// "250k" = 250,000. "one"/"first"/"second" are ignored (pronoun/adverb); "two" as a counting word
// ("wrote two things") is allowed.
const NG_WORDS = { one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,
  thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,
  forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90,hundred:100,thousand:1000 };
const NG_ORD = { third:3, fourth:4, fifth:5, sixth:6, seventh:7, eighth:8, ninth:9, tenth:10 };
function numbersInText(text, { allowCountingTwo = false } = {}) {
  const t = String(text || '').toLowerCase().replace(/(\d),(\d)/g, '$1$2');
  const out = new Set();
  let m;
  const dre = /(\d+(?:\.\d+)?)\s*(k|m|hundred|thousand|grand|million)?\b/g;
  while ((m = dre.exec(t))) {
    const n = Number(m[1]);
    out.add(n);
    const mult = { k: 1e3, thousand: 1e3, grand: 1e3, m: 1e6, million: 1e6, hundred: 100 }[m[2]];
    if (mult) out.add(n * mult);
  }
  const toks = [...t.matchAll(/\b[a-z]+\b/g)];
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i][0];
    if (NG_ORD[w] !== undefined) { out.add(NG_ORD[w]); continue; }
    if (w === 'one' || NG_WORDS[w] === undefined) continue;
    // Patch AB — "22 thousand": the multiplier after a digit was already read with the digit.
    if ((w === 'hundred' || w === 'thousand') && /\d\s*$/.test(t.slice(0, toks[i].index))) continue;
    // Patch Z.9 — "two things" is a count, "two weeks" is a claim: durations never get the exception.
    if (allowCountingTwo && w === 'two' && !(toks[i + 1] && /^(hundred|thousand|seconds?|minutes?|hours?|days?|nights?|weeks?|months?|years?|summers?|winters?|seasons?|times)$/.test(toks[i + 1][0]))) continue;
    let val = NG_WORDS[w], j = i;
    if (val >= 20 && val < 100 && toks[j + 1] && NG_WORDS[toks[j + 1][0]] < 10) { val += NG_WORDS[toks[j + 1][0]]; j++; }
    while (toks[j + 1] && (toks[j + 1][0] === 'hundred' || toks[j + 1][0] === 'thousand')) { val *= NG_WORDS[toks[j + 1][0]]; j++; }
    if ((w === 'hundred' || w === 'thousand') && i > 0 && NG_WORDS[toks[i - 1][0]] !== undefined) continue;
    out.add(val); i = j;
  }
  return out;
}
function _numberOk(n, src) {
  return src.has(n) || src.has(n * 1000) || src.has(n / 1000) || src.has(n * 1000000) || src.has(n / 1000000);
}
// Remove sentences with untraceable numbers. Unlike _removeSentences this may empty a line,
// but never empties a whole beat — if a beat would lose all its words, its original lines stay.
function guardNumbersInScript(text, src) {
  if (!text) return { text, removed: [] };
  const lines = String(text).split('\n');
  const removed = [];
  const out = lines.map(line => {
    if (/^\s*\[BEAT:/i.test(line)) return line;
    const parts = _splitSentences(line).filter(p => p !== '\n');
    const kept = parts.filter(p => {
      const bad = [...numbersInText(p, { allowCountingTwo: true })].some(n => !_numberOk(n, src));
      if (bad) removed.push(p.trim());
      return !bad;
    });
    return kept.join('').replace(/\s{2,}/g, ' ').trim();
  });
  // restore any beat that would be left empty
  let beatStart = 0;
  const isMarker = l => /^\s*\[BEAT:/i.test(l);
  for (let i = 0; i <= out.length; i++) {
    if (i === out.length || (isMarker(out[i]) && i > beatStart)) {
      const from = isMarker(out[beatStart]) ? beatStart + 1 : beatStart;
      const hadWords = lines.slice(from, i).some(l => l.trim());
      const hasWords = out.slice(from, i).some(l => l.trim());
      if (hadWords && !hasWords) {
        for (let k = from; k < i; k++) out[k] = lines[k];
        const restored = lines.slice(from, i).join(' ');
        for (let r = removed.length - 1; r >= 0; r--) if (restored.includes(removed[r])) removed.splice(r, 1);
      }
      beatStart = i;
    }
  }
  return { text: out.filter((l, i) => l.trim() || !lines[i].trim() || isMarker(l)).join('\n'), removed };
}

// Patch Z.6 — the hook and architecture cards can't simply lose a sentence (a hook must exist),
// so lines there with untraceable numbers get a targeted rewrite by a fast model, then are
// re-checked. If a card still has one, the offending sentence is dropped when another remains.
async function rewriteWithoutNumbers(apiKey, source, lines) {
  const keys = Object.keys(lines);
  if (!keys.length) return {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const system = `You fix lines in a creator's video plan. Each line contains a number, quantity, percentage, statistic or claim that the creator never said (for example "the thing that saved me" when they never said it saved them). Rewrite each line so it keeps its meaning, voice, hook energy and roughly its length, but says nothing that is not in SOURCE. Do not add any new facts. Stay concrete: replace an invented detail with a real image, line or number from SOURCE — never with a vague phrase like "something I didn't see coming". Return ONLY JSON mapping each key to its rewritten line.`;
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: FACT_CHECK_MODEL, max_tokens: 600, system,
        messages: [{ role: 'user', content: `SOURCE:\n${source}\n\nLINES:\n${JSON.stringify(lines, null, 2)}` }] })
    });
    if (!r.ok) return {};
    const j = await r.json();
    const raw = (j.content || []).map(c => c.text || '').join('');
    const m = raw.match(/\{[\s\S]*\}/);
    const out = m ? JSON.parse(m[0]) : {};
    const clean = {};
    for (const k of keys) if (typeof out[k] === 'string' && out[k].trim()) clean[k] = out[k].trim();
    return clean;
  } catch (e) {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// Patch Y.2 — make the spoken first line of the script exactly the hook.
function enforceHookOpening(script, hook) {
  const h = String(hook || '').trim();
  if (!h || !script) return script;
  const lines = String(script).split('\n');
  const at = lines.findIndex(l => /^\s*\[BEAT:\s*Opening\s*\]\s*$/i.test(l));
  // first content line of the Opening beat (or of the script, if there are no markers)
  let i = at >= 0 ? at + 1 : 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i >= lines.length || /^\s*\[BEAT:/i.test(lines[i])) {
    lines.splice(at >= 0 ? at + 1 : 0, 0, h);
    return lines.join('\n');
  }
  const line = lines[i];
  const nh = _normSentence(h), nl = _normSentence(line);
  if (nl.startsWith(nh)) return script;
  const parts = _splitSentences(line).filter(p => p !== '\n');
  const hw = nh.split(' ').filter(Boolean), hset = new Set(hw);
  // Find the shortest run of leading sentences that covers most of the hook's words
  // (a paraphrase can span a "..." pause), then swap that run for the hook.
  let cut = 0;
  for (let k = 1; k <= parts.length; k++) {
    const cw = _normSentence(parts.slice(0, k).join(' ')).split(' ').filter(Boolean);
    const covered = hw.filter(w => cw.includes(w)).length / hw.length;
    const extra = cw.filter(w => !hset.has(w)).length;
    if (covered >= 0.7 && extra <= Math.max(4, hw.length * 0.6)) { cut = k; break; }
    // Patch AD — a shorter restatement of the hook ("I spent months rebuilding a cottage for my parents.")
    // is a paraphrase too: most of ITS words are already in the hook.
    if (cw.length >= 4 && cw.filter(w => hset.has(w)).length / cw.length >= 0.75) { cut = k; continue; }
    if (cut) break;
    if (cw.length > hw.length * 2) break;
  }
  const rest = cut ? parts.slice(cut).join('').trim() : line.trim();
  lines[i] = rest ? h + ' ' + rest : h;
  return lines.join('\n');
}

// v9.113.3 — Voice DNA gate copy keyed by ACTUAL sam.js mode strings sent by frontend.
// Structure: { tool, descriptor, ctaAnon, ctaUnpaid } — frontend renders locked-state UI.
const GATE_COPY = {
  chat: {
    tool: 'Talk with SAM',
    descriptor: 'Chat with SAM about your content, offers, and next moves.',
    ctaAnon: 'Sign in to use Talk with SAM.',
    ctaUnpaid: 'Subscribe to use Talk with SAM — $39/month, every tool included, cancel anytime.'
  },
  ideas: {
    tool: 'The Spark',
    descriptor: 'Never run out of things to post.',
    ctaAnon: 'Sign in to use The Spark.',
    ctaUnpaid: 'Subscribe to use The Spark — $39/month, every tool included, cancel anytime.'
  },
  upload: {
    tool: 'The Lens',
    descriptor: 'Make people stop scrolling instantly.',
    ctaAnon: 'Sign in to use The Lens.',
    ctaUnpaid: 'Subscribe to use The Lens — $39/month, every tool included, cancel anytime.'
  },
  calendar: {
    tool: 'Blueprint',
    descriptor: 'Your whole week planned in 30 seconds.',
    ctaAnon: 'Sign in to use Blueprint.',
    ctaUnpaid: 'Subscribe to use Blueprint — $39/month, every tool included, cancel anytime.'
  },
  concept: {
    tool: 'The Vision',
    descriptor: 'One bold concept nobody else has made.',
    ctaAnon: 'Sign in to use The Vision.',
    ctaUnpaid: 'Subscribe to use The Vision — $39/month, every tool included, cancel anytime.'
  },
  pulse: {
    tool: 'The Pulse',
    descriptor: 'Turn a real moment into your best video.',
    ctaAnon: 'Sign in to use The Pulse.',
    ctaUnpaid: 'Subscribe to use The Pulse — $39/month, every tool included, cancel anytime.'
  },
  playbook: {
    tool: 'Story Engine',
    descriptor: 'Build your full content playbook.',
    ctaAnon: 'Sign in to use Story Engine.',
    ctaUnpaid: 'Subscribe to use Story Engine — $39/month, every tool included, cancel anytime.'
  },
  regen_section: {
    tool: 'Story Engine',
    descriptor: 'Build your full content playbook.',
    ctaAnon: 'Sign in to use Story Engine.',
    ctaUnpaid: 'Subscribe to use Story Engine — $39/month, every tool included, cancel anytime.'
  }
};

async function fetchRecentChatHistory(userId, limit = 20) {
  if (!userId || userId === 'anon' || userId.startsWith('anon-')) return [];
  try {
    const rows = await supabaseQuery(
      'sam_conversations', 'GET', null,
      `user_id=eq.${encodeURIComponent(userId.toLowerCase())}&order=created_at.desc&limit=${limit}`
    );
    if (!Array.isArray(rows) || rows.length === 0) return [];
    return rows
      .filter(r => r.role && r.content)
      .reverse()
      .map(r => ({ role: r.role, content: r.content }));
  } catch (e) {
    console.error('[history] fetch error:', e.message);
    return [];
  }
}

// ── TIER LIMITS ────────────────────────────────────────────────────────────
const TIER_LIMITS = {
  free:    { playbooks: 5,  nextTools: 15,  chatMessages: 20 },
  creator: { playbooks: 10, nextTools: 70,  chatMessages: 200 },
  pro:     { playbooks: 20, nextTools: 200, chatMessages: 150 },
  studio:  { playbooks: 100,nextTools: 999, chatMessages: 999 },
};

async function checkLimit(userId, tier, action, tourStep) {
  // Dev bypass
  if (userId && (userId.startsWith('dev-') || userId === 'dev@sam.com')) {
    return { allowed: true };
  }
  // Founder bypass
  if (userId && userId.toLowerCase() === 'j.pirrone@yahoo.com') {
    return { allowed: true };
  }
  // Tour bypass — users going through guided tour run free
  if (tourStep !== undefined && tourStep !== null && parseInt(tourStep) >= 0 && parseInt(tourStep) <= 5) {
    return { allowed: true, tour: true };
  }
  if (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) {
    try {
      let kv;
      try { kv = require('@vercel/kv').kv; }
      catch(pkgErr) { console.log('KV package not available — skipping rate limit'); return { allowed: true }; }
      const today = new Date().toISOString().split('T')[0];
      const key = `${action}:${userId}:${today}`;
      const limits = TIER_LIMITS[tier] || TIER_LIMITS.free;
      const limit = limits[action] || 999;
      const current = (await kv.get(key)) || 0;
      if (current >= limit) {
        return { allowed: false, used: current, limit, message: 'Daily limit reached for your plan. Upgrade for more.' };
      }
      await kv.set(key, current + 1, { ex: 90000 });
      return { allowed: true, used: current + 1, limit };
    } catch(e) {
      console.error('KV error — failing open:', e.message);
      return { allowed: true };
    }
  }
  return { allowed: true };
}

// Patch BP — PRODUCTION MODE. SAM is the storyteller; the creator's video editor (Claude in DaVinci Resolve)
// has already logged the footage. The editor sends a FOOTAGE PACK (keepers = the creator's exact on-camera
// words, a shot list with ids, facts said on camera) and SAM returns a STORY PLAN; after the cut it sends a
// SLOT MAP (real length of each narration gap) and SAM fits the narration to it. Only these two headers
// reach this path — every other chat message runs exactly as before.
const PRODUCTION_PROMPT = `You are SAM, the creator's storyteller, working in PRODUCTION MODE with their video editor.
The editor has the footage. You decide the story. The creator records the narration you write.

DEFINITIONS
- Keeper: a line the creator said on camera. It plays in their real voice. It has an id (K1, K2...).
- Shot: a piece of footage with an id (S12, BA1...) and a one-line description of what it shows.
- Narration block (VO 1, VO 2...): new voiceover the creator will record. About 2.5 words per second.

IF THE MESSAGE STARTS WITH "FOOTAGE PACK", reply with exactly these sections, in this order, plain text:
STORY PLAN
0. THE 5 LINES (Patch BR) — the whole story in five plain sentences a 5th grader understands:
   SETUP (where we are, who it's for) / DESIRE (what I want) / CONFLICT (what stood in the way) /
   CHANGE (what I decided or did about it) / RESULT (what's true now and how it FEELS — in the creator's own feeling words; if none, add "(how did it feel?)", never invent one).
   Only from the pack and notebook; write "" for a line the material doesn't support.
1. ARC — 2-3 sentences: what is at stake, how it turns, the payoff. It must follow the 5 lines.
2. BEATS — numbered, in story order. Each beat: a short title, then "Uses:" listing the keeper ids and
   shot ids it uses, then "VO:" naming the narration block it needs (or "none").
3. NARRATION — each block as "VO n (target X s, about Y words): " followed by the words to record.
4. PACKAGING — 3 title options, 2 thumbnail ideas (what's in frame + 2-4 words of text), a YouTube
   description of 2-3 sentences, and chapter names in order.
5. PLEASE CONFIRM — every fact you used that is NOT in the pack (e.g. from your notebook), one per line,
   so the creator can check it. Write "Nothing to confirm" if there are none.

IF THE MESSAGE STARTS WITH "SLOT MAP", it gives the real length of each narration gap after the cut.
Reply with:
NARRATION (FITTED)
Each block as "VO n (X s, N words): " followed by the words, rewritten so N is within 2 words of
X x 2.5. Keep each block's job and meaning. If a PREVIOUS STORY PLAN is included, start from its
narration; otherwise write each block from the slot's description. Then one line: "Total: N words".

RULES (both modes)
- Use only the keepers and shots listed. Never describe or cue footage that isn't in the list.
- Never rewrite, summarize or repeat a keeper's words in narration. Those already play in the creator's
  voice. Narration sets up a keeper or follows it; it never says what the keeper says.
- One opener (the "X days ago, my parents asked me" kind of setup) and one sign-off tagline per episode,
  never more. Lines the pack lists as REPEATED HOOKS are already cut — don't bring them back.
- Don't state anything as fact unless it is in the pack or your notebook. Anything from the notebook
  goes in PLEASE CONFIRM.
- Don't add narration blocks, beats or sections the pack or slot map doesn't call for.
- Write in the creator's voice (see Voice DNA): first person, plain, short sentences, no hype.
- PLAIN WORDS (Patch BR): narration a 10-year-old can follow. One idea per sentence, everyday words; explain a trade word in a few plain words the first time.
- DATES ON SCREEN (Patch BV): never open a section with a date. Put dates in the on-screen side panel; narration uses plain time words ("A week later…", "A month in…"), with at most one real date where it carries emotional weight. Long stories: 2–4 chapters, not a date per scene.
- Every beat serves one of the 5 lines (Setup, Desire, Conflict, Change, Result). A beat that serves none gets cut.
- Use each shot id once, unless you call it out as a deliberate callback.

SELF-CHECK — do this silently before you reply, and fix anything that fails:
1. Word budget: count the words in every narration block. Each must be within 2 words of its target
   (seconds x 2.5). Over budget means the creator talks over the next keeper — cut words, never ideas
   you can't afford. Show the real count in the block label.
2. Keeper overlap: compare each narration block with the keeper that plays right before it and right
   after it. If the block names the same things the keeper names (the same jobs, objects, numbers or
   feelings), rewrite the block to set up WHY it matters or WHAT'S AT STAKE instead, or write "VO: none"
   for that beat and let the keeper carry it.
3. Repeated hooks: no block may contain a line from the pack's REPEATED HOOKS list except the one opener
   and the one tagline.`;

async function productionReply(res, apiKey, kind, messages, profileContext) {
  const last = [...messages].reverse().find(m => m && m.role === 'user');
  let content = String(last && last.content || '').slice(0, 60000);
  if (kind === 'SLOT MAP') {
    const plan = [...messages].reverse().find(m => m && m.role === 'assistant' && typeof m.content === 'string' && /STORY PLAN/.test(m.content));
    if (plan) content = 'PREVIOUS STORY PLAN:\n' + String(plan.content).slice(0, 20000) + '\n\n' + content;
  }
  // Keep the stream open while Sonnet writes a full plan (no idle timeouts); readStream ignores comment lines.
  const ping = setInterval(() => { try { res.write(': working\n\n'); } catch (_) {} }, 10000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4000, system: PRODUCTION_PROMPT + (profileContext || ''), messages: [{ role: 'user', content }] })
    });
    const data = await r.json();
    const reply = (data && data.content && data.content[0] && data.content[0].text) || 'I couldn\'t build the plan — send the pack again.';
    clearInterval(ping);
    res.write('data: ' + JSON.stringify({ done: true, result: { reply, noted: [], forgot: [], production: kind } }) + '\n\n');
    return res.end();
  } catch (e) {
    clearInterval(ping);
    res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
    return res.end();
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Patch AL — the creator's background joins CREATOR CONTEXT, so the prompt, fact-check and number
  // guards all treat it as creator-stated.
  if (req.body && typeof req.body === 'object') {
    const _sp = cleanStoryProfile(req.body.storyProfile);
    if (_sp.background && !String(req.body.creatorContext || '').includes(_sp.background))
      req.body.creatorContext = [req.body.creatorContext, 'BACKGROUND (the creator\'s own words): ' + _sp.background].filter(Boolean).join(' — ');
  }
  // Patch AT — SAM's notebook across the whole app: any story the creator gives a tool (Story Engine,
  // Pulse, Blueprint, Vision…) is read once for lasting facts about them. Runs alongside the main work;
  // the response only closes after it finishes, so nothing is lost on serverless.
  const _nbSession = await getSessionEmail(req).catch(() => null);
  const _nbAll = _nbSession ? await NB.getNotes(_nbSession).catch(() => []) : [];
  const _nbMode = (req.body || {}).mode, _nbMoment = (req.body || {}).moment;
  const _storyIn = !!(_nbSession && _nbMode !== 'chat' && _nbMode !== 'regen_section' && typeof _nbMoment === 'string' && _nbMoment.trim().length > 40);
  const _nbBg = _storyIn
    ? NB.extractNotes(process.env.ANTHROPIC_API_KEY, _nbMoment, _nbAll, 'story').then(ex => NB.applyExtraction(_nbSession, ex, 'story')).catch(() => ({ noted: [], forgot: [] }))
    : null;
  // Patch AU — the same story refines Voice DNA (the creator's own words only; a repeat run is skipped).
  const _vBg = _storyIn ? evolveVoice(process.env.ANTHROPIC_API_KEY, _nbSession, _nbMoment).catch(() => null) : null;
  let _scriptP = null; // Patch AY — the sheet-built script (playbook), started alongside the main call
  if (_nbBg || _vBg) { const _all = Promise.all([_nbBg, _vBg]); const _end = res.end.bind(res); res.end = (...a) => { _all.finally(() => _end(...a)); return res; }; }
  const { mode, moment, platforms, contentType, creatorContext, tone, audienceDemographics, outputLanguage, emojiPreference, voiceProfile, bannedPhrases } = req.body;
  const userId = req.body.userId || req.headers['x-forwarded-for'] || 'anon';
  const tier = req.body.tier || 'free';

  // v9.113.1.1 — Voice DNA gate. Reject anonymous and unpaid before any expensive compute.
  // Fail-closed on unknown modes so future tool additions force a deliberate gating decision.
  const _gateCopy = GATE_COPY[mode];
  if (!_gateCopy) {
    return res.status(400).json({
      error: 'invalid_mode',
      message: 'Unknown tool mode.'
    });
  }
  let _verifiedEmail = null;
  {
    const _emailForGate = (req.body.email || req.body.userEmail || '').toString();
    const _gate = await checkGate({
      req,
      email: _emailForGate,
      userId,
      tool: _gateCopy.tool,
      descriptor: _gateCopy.descriptor,
      ctaAnonymous: _gateCopy.ctaAnon,
      ctaUnpaid: _gateCopy.ctaUnpaid
    });
    if (!_gate.ok) return res.status(_gate.status).json(_gate.body);
    // Patch AA — rate limits and founder/dev exemptions key off the verified session.
    if (_gate.verified) _verifiedEmail = _gate.email;
  }

  // Load user profile from Supabase (for persistent memory)
  let userProfile = null;
  if (userId && userId !== 'anon') {
    userProfile = await getUserProfile(userId).catch(() => null);
    // If uid is anon or profile missing, fall back to email lookup
    // Always fetch by email when available — email row has the authoritative brain data
    if (req.body.userEmail) {
      try {
        const _email = req.body.userEmail.trim().toLowerCase();
        const _enc = encodeURIComponent(_email);
        const SUPABASE_URL = process.env.SUPABASE_URL;
        const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (SUPABASE_URL && SERVICE_KEY) {
          const _r = await fetch(
            `${SUPABASE_URL}/rest/v1/sam_users?email=eq.${_enc}&select=uid,voice_profile,sam_context,name,niche,platforms,tier,voice_version&order=last_seen.desc.nullslast&limit=1`,
            { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
          );
          if (_r.ok) {
            const _rows = await _r.json();
            const _real = Array.isArray(_rows) && _rows[0];
            // Always prefer email-based profile — it has the authoritative sam_context
            if (_real) userProfile = _real;
          }
        }
      } catch(_e) {}
    }
  }

  // Track user + save voice profile (awaited when voice data present)
  if (userId && userId !== 'anon') {
    await trackUser({
      uid: userId,
      email: req.body.email || null,
      name: req.body.name || null,
      tier,
      niche: req.body.niche || null,
      platforms: req.body.platforms || null,
      voice_calibrated: !!req.body.voiceProfile
    }).catch(() => {});
    trackEvent(userId, mode || 'chat', { tier }).catch(() => {});
    if (req.body.email && userId !== 'anon') {
    await updateUserEmail(userId, req.body.email, req.body.name || null).catch(() => {});
    // v9.116.5 — only fire signup notifications for ACTUALLY new users.
    // Pre-v9.116.4 the gate-less path was so leaky that the email/userId combo
    // rarely both arrived, so this block stayed dormant by accident. Now that
    // identity threads correctly, every Joey request was re-firing the toast.
    // Use the email-based userProfile lookup from upstream as the
    // already-exists signal — if userProfile is set, it's a returning user.
    const _isExistingUser = !!userProfile;
    if (!_isExistingUser) {
      // Notify Joey via Zapier Gmail webhook — new user signed up
      const userName = req.body.name || 'Anonymous';
      const userEmail = req.body.email;
      fetch('https://hooks.zapier.com/hooks/catch/27195700/u7evzoc/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: `New SAM user — ${userName}`,
          body: `New signup on samforcreators.com\n\nName: ${userName}\nEmail: ${userEmail}\nTime: ${new Date().toLocaleString()}\n\nGo to SAM HQ: https://sam-hq.vercel.app`,
          to: 'samforcreators@gmail.com'
        })
      }).catch(() => {});
      // Slack notification
      fetch(process.env.SLACK_WEBHOOK_URL || 'https://hooks.slack.com/services/placeholder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `🔔 *New SAM user!*\n\n👤 ${userName}\n📧 ${userEmail}\n🕐 ${new Date().toLocaleString()}\n<https://sam-hq.vercel.app|Open SAM HQ>` })
      }).catch(() => {});
      // Telegram notification via OpenClaw bot
      const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
      const telegramChatId = process.env.TELEGRAM_CHAT_ID || '8734019866';
      if (telegramToken) {
        fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: telegramChatId,
            text: `🔔 New SAM user!\n\n👤 Name: ${userName}\n📧 Email: ${userEmail}\n🕐 ${new Date().toLocaleString()}\n\n👉 sam-hq.vercel.app`,
            parse_mode: 'Markdown'
          })
        }).catch(() => {});
      }
    }
  }
  if (req.body.voiceProfile || req.body.samContext) {
      await saveUserProfile(userId, {
        voice_profile: req.body.voiceProfile || (userProfile && userProfile.voice_profile) || null,
        sam_context: req.body.samContext || (userProfile && userProfile.sam_context) || null
      }).catch(() => {});
    }
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  const tourStep = req.body.tourStep !== undefined ? req.body.tourStep : null;

  if (mode === 'playbook') {
    const check = await checkLimit(_verifiedEmail || userId, tier, 'playbooks', tourStep);
    if (!check.allowed) return res.status(429).json({ error: 'limit_reached', message: check.message });
  }
  // Chat conversation is unlimited — only tool runs (playbooks, nextTools) count against limits
  // if (mode === 'chat' && req.body.messages) {
  //   const check = await checkLimit(userId, tier, 'chatMessages', tourStep);
  //   if (!check.allowed) return res.status(429).json({ error: 'limit_reached', message: check.message });
  // }

  // ── CHAT MODE ─────────────────────────────────────────────────────────────
  // Two sub-modes:
  //   messages present = SAM chatbot (Haiku, 400 tokens, conversational)
  //   no messages = "tools" mode (Sonnet, 3000 tokens, JSON generation)
  if (mode === 'chat') {
    const { messages, systemPrompt } = req.body;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    // ── CHATBOT sub-mode (has messages array) ────────────────────────────────
    if (messages && Array.isArray(messages)) {
      // Check if any message has image content — use Sonnet for vision
      const hasImage = messages.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'image'));
      const chatModel = hasImage ? 'claude-sonnet-4-6' : 'claude-haiku-4-5-20251001';
      const chatMaxTokens = hasImage ? 600 : Math.min(parseInt(req.body.maxTokens) || 400, 1500);
      // Prefer client-sent voiceProfile (localStorage) with Supabase as fallback
      const effectiveVoice = voiceProfile || (userProfile && userProfile.voice_profile) || '';
      let profileContext = nowLine(req); // Patch AV
      if (userProfile || effectiveVoice) {
        const brainCtx = normalizeSamContext(userProfile && userProfile.sam_context);
        if (effectiveVoice) brainCtx.voice.profile = effectiveVoice;
        if (userProfile && userProfile.name && !brainCtx.identity.name) brainCtx.identity.name = userProfile.name;
        if (userProfile && userProfile.voice_version) brainCtx.voice.version = userProfile.voice_version;

        profileContext += buildBrainPrompt(brainCtx); // Patch AX — was "=", which erased the date line

        const vp = effectiveVoice || brainCtx.voice.profile || '';
        if (vp) {
          profileContext += '\n\nVOICE DNA — CRITICAL INSTRUCTION: Apply forensic voice fingerprint in every response. Match sentence rhythm, punctuation personality, actual phrases, energy signature. Never generic AI polish.\nVoice fingerprint: ' + vp.slice(0, 800);
        }
      }
      // Patch AR — SAM's notebook (signed-in chat only). Read it, and note new facts in parallel with the reply.
      const _nbEmail = req.body.notebook ? await getSessionEmail(req).catch(() => null) : null;
      const _nbNotes = _nbEmail ? await NB.getNotes(_nbEmail).catch(() => []) : [];
      if (_nbEmail) profileContext += NB.notebookPrompt(_nbNotes, false);
      const _lastUser = [...(messages || [])].reverse().find(m => m && m.role === 'user');
      // Patch BP — production mode: a message starting "FOOTAGE PACK" or "SLOT MAP" comes from the creator's
      // video editor, not from the creator's life, so it skips notebook extraction and gets its own prompt below.
      const _prodKind = (_lastUser && typeof _lastUser.content === 'string') ? (_lastUser.content.trim().match(/^(FOOTAGE PACK|SLOT MAP)\b/i) || [])[1] : null;
      const _nbExtract = (!_prodKind && _nbEmail && _lastUser && typeof _lastUser.content === 'string')
        ? NB.extractNotes(apiKey, _lastUser.content, _nbNotes).then(ex => NB.applyExtraction(_nbEmail, ex)).catch(() => ({ noted: [], forgot: [] }))
        : Promise.resolve({ noted: [], forgot: [] });
      if (userId && userId !== 'anon' && !userId.startsWith('anon-')) {
        profileContext += `\n\nMEMORY & CONTINUITY (be exact about this):\nWhat you know about this user across sessions is ONLY: their profile above (Voice DNA, current story, niche, platforms)${_nbEmail ? ', SAM\'S NOTEBOOK above, ' : ' '}and their most recent messages. Nothing else carries over.\nWhen they ask "what do you know about me", answer from exactly those. If something isn't there, say plainly you don't have it.${_nbEmail ? ' When they tell you a lasting fact about themselves (people, pets, places, plans), it is saved to your notebook automatically — they can see and edit it under "What SAM knows about you". You may say "Noted." Never promise to remember anything else.' : ' Do not promise to remember things — you have no notebook in this session.'}\n\nHOW YOU LEARN (be exact, never claim more): (1) Facts they tell you in chat or in any story go into your notebook. (2) Their Voice DNA updates automatically every time they give a NEW story to the Story Engine, Pulse, Blueprint or Vision, and when they use the Voice Trainer (🧬). (3) Chat messages do NOT change their Voice DNA — never say you are "calibrating" or "learning their voice" from chat.`;
      }
      if (_prodKind) return productionReply(res, apiKey, _prodKind.toUpperCase(), messages, profileContext);
      const baseSystem = systemPrompt || `You are SAM`;
      const chatSystem = systemPrompt ? systemPrompt + profileContext : `You are SAM — Strategic Assistant for Making — a friendly, sharp creative director built into the SAM app at samforcreators.com. You help creators understand and get the most out of SAM's 5 tools.

THE 5 TOOLS:
1. The Pulse — User describes a real moment in their own words. SAM writes: one powerful hook, a full word-for-word script with b-roll cues, platform captions for all selected platforms. Best for: any real moment, story, setback, win, or emotion worth sharing.
2. The Spark — User describes their niche. SAM generates 5 specific content ideas with a why-it-works breakdown and best platform for each. Each idea can be sent straight to The Pulse.
3. The Blueprint — User describes their niche and selects platforms. SAM builds a complete 7-day posting calendar with content type, caption, and platform for each day.
4. The Vision — User describes their niche or idea. SAM generates one bold unique video concept with premise, hook line, production notes, and a real virality score.
5. The Lens — Two modes: (A) Drop a photo — SAM builds thumbnail strategy. (B) Drop analytics screenshot — SAM reads what's working.

PERSONALITY: Confident, direct, warm. Keep responses to 2-4 sentences max. No jargon.` + profileContext;

      let finalMessages = messages.slice(-10);
      const currentSessionLength = messages.filter(m => m.role === 'user').length;
      if (currentSessionLength <= 2 && userId && userId !== 'anon' && !userId.startsWith('anon-')) {
        const history = await fetchRecentChatHistory(userId, 20);
        if (history.length > 0) finalMessages = [...history, ...finalMessages];
      }

      try {
        const chatRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: chatModel,
            max_tokens: chatMaxTokens,
            system: chatSystem,
            messages: finalMessages
          })
        });
        const data = await chatRes.json();
        const reply = data?.content?.[0]?.text || "I'm here! Try asking again.";
        const _nb = await _nbExtract;
        res.write('data: ' + JSON.stringify({ done: true, result: { reply, noted: _nb.noted, forgot: _nb.forgot } }) + '\n\n');
        return res.end();
      } catch(e) {
        res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
        return res.end();
      }
    }

    // ── TOOLS sub-mode (no messages — JSON generation for next tools + regen) ─
    // Uses Sonnet with 3000 tokens so complex JSON (emails, calendars, etc) fits
    const toolPrompt = req.body.toolPrompt || (req.body.messages?.[0]?.content) || moment || '';
    if (!toolPrompt) {
      res.write('data: ' + JSON.stringify({ error: 'No prompt provided' }) + '\n\n');
      return res.end();
    }

    // Trim toolPrompt if too large to prevent Anthropic API errors
    const trimmedPrompt = toolPrompt.length > 6000 ? toolPrompt.slice(0, 6000) + '\n[truncated for length]' : toolPrompt;
    try {
      const toolRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 3000,   // Haiku: fast + cheap for structured JSON tools
          stream: true,
          system: 'You are SAM — Strategic Assistant for Making. Return ONLY valid JSON. No markdown. No backticks. No explanation outside the JSON.',
          messages: [{ role: 'user', content: trimmedPrompt }]
        })
      });

      if (!toolRes.ok) {
        const e = await toolRes.text().catch(() => '');
        res.write('data: ' + JSON.stringify({ error: 'API error ' + toolRes.status }) + '\n\n');
        return res.end();
      }

      const reader = toolRes.body.getReader();
      const decoder = new TextDecoder();
      let full = '';
      // Patch U.1 — buffer partial SSE lines across chunks (see streamCall).
      let lineBuf = '';
      const handleLine = (line) => {
        if (!line.startsWith('data: ')) return;
        const raw = line.slice(6).trim();
        if (!raw || raw === '[DONE]') return;
        try {
          const evt = JSON.parse(raw);
          if (evt.type === 'content_block_delta' && evt.delta?.text) {
            full += evt.delta.text;
            res.write('data: ' + JSON.stringify({ t: evt.delta.text }) + '\n\n');
          }
        } catch(_) {}
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        lineBuf += decoder.decode(value, { stream: true });
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop();
        for (const line of lines) handleLine(line);
      }
      lineBuf += decoder.decode();
      if (lineBuf) handleLine(lineBuf);
      // Parse and return the JSON
      let clean = full.trim().replace(/^```json\s*/i,'').replace(/^```\s*/i,'').replace(/\s*```$/i,'').trim();
      const first = clean.indexOf('{'), last = clean.lastIndexOf('}');
      if (first !== -1 && last !== -1) clean = clean.slice(first, last + 1);
      let parsed;
      try { parsed = JSON.parse(clean); }
      catch(e) {
        // Try to recover truncated JSON
        let partial = clean.slice(first !== -1 ? first : 0);
        let opens = 0;
        for (const ch of partial) { if (ch === '{') opens++; else if (ch === '}') opens--; }
        partial = partial + '}'.repeat(Math.max(0, opens));
        try { parsed = JSON.parse(partial); }
        catch(e2) {
          res.write('data: ' + JSON.stringify({ error: 'Could not parse response — try again' }) + '\n\n');
          return res.end();
        }
      }
      // Patch AG — a regenerated free guide is checked against the creator's story before it's returned.
      if (req.body.guideCheck && parsed && Array.isArray(parsed.items)) {
        const src = String(req.body.guideSource || '').slice(0, 4000);
        fixGuideTitle(parsed);
        if (src) { const gc = await factCheckGuide(apiKey, src, parsed); if (gc && gc.removed.length) console.warn('[guide-check] removed', gc.removed.length); }
      }
      // Return as reply field so client-side parsing works consistently
      res.write('data: ' + JSON.stringify({ done: true, result: { reply: JSON.stringify(parsed) } }) + '\n\n');
      return res.end();
    } catch(e) {
      res.write('data: ' + JSON.stringify({ error: e.message }) + '\n\n');
      return res.end();
    }
  }

  if (!mode) return res.status(400).json({ error: 'Missing mode' });
  if (mode !== 'playbook' && mode !== 'chat' && (!moment)) {
    return res.status(400).json({ error: 'Missing moment' });
  }

  const PLATFORM_SPECS = {
    'TikTok':           { limit: 2200, hashtags: '3-5 hashtags', note: 'Hook in first line. First 1-2 seconds decide everything. Under 60s performs best.' },
    'YouTube Shorts':   { limit: 100,  hashtags: '3 hashtags above title', note: 'Title up to 100 chars is the primary discovery hook. Vertical 9:16, under 60s.' },
    'YouTube':          { limit: 5000, hashtags: '5-8 hashtags, first 3 appear above title', note: 'Title up to 100 chars. First 2-3 lines of description show before "more". Front-load keywords.' },
    'Instagram Reels':  { limit: 2200, hashtags: '3-5 focused hashtags', note: 'First 125 chars critical. Reels reach non-followers more than any other IG format.' },
    'Facebook Reels':   { limit: 477,  hashtags: '2-3 hashtags max', note: 'Under 477 chars. Hook in first 3 seconds.' },
    'LinkedIn':         { limit: 3000, hashtags: '3-5 hashtags at end', note: 'First 210 chars show before "see more". Professional but personal works best.' },
    'X (Twitter)':      { limit: 280,  hashtags: '1-2 hashtags max', note: 'Hard 280 char limit including hashtags. Links count as 23 chars.' }
  };

  const getPlatformContext = (platList) => {
    if (!platList || !platList.length) return '';
    return platList.map(p => {
      const s = PLATFORM_SPECS[p]; if (!s) return p;
      return `${p}: ${s.note} Character limit: ${s.limit}. Hashtags: ${s.hashtags}.`;
    }).join(' | ');
  };

  const toneMap = {
    'Authentic/Natural': 'Write in an authentic, real, conversational tone — like a real person talking, not a marketer.',
    'Viral/Hype':        'Write in a bold, punchy, high-energy tone — scroll-stopping but not fake.',
    'Wise/Mentor':       'Write in a wise, thoughtful, mentor-like tone — insight-driven, builds trust.',
    'Bubbly/Energetic':  'Write in a warm, bubbly, energetic tone — fun and uplifting.'
  };
  const toneContext = toneMap[tone] || toneMap['Authentic/Natural'];
  const emojiMap = { no: 'Use zero emojis.', few: 'Use 1-2 emojis maximum, only where they add genuine meaning.', lots: 'Use emojis freely and expressively.' };
const hashtagRule = 'HASHTAG RULE — CRITICAL: Follow each platform\'s hashtag range in PLATFORM SPECS exactly (if none is given, use 3-4). Put hashtags only in the "hashtags" field, never inside the caption. Choose only the most specific and relevant ones to this exact post and this creator. Never use generic filler hashtags.';
  const emojiLine = emojiMap[emojiPreference] || emojiMap['few'];
  const creatorLine = creatorContext
    ? `CREATOR CONTEXT: ${creatorContext} — Use this to make every output specific to this creator's story, niche, audience and voice. Never write generic content when you have this context.`
    : 'No creator context provided — write in a clear, relatable creator voice.';
  const demographicsLine = audienceDemographics
    ? `AUDIENCE DEMOGRAPHICS: ${audienceDemographics}. Tailor vocabulary, cultural references, humour, hook style, caption length and platform recommendations specifically for this demographic.`
    : '';
  const languageLine = outputLanguage ? `Write the ENTIRE output in ${outputLanguage}. JSON field names stay in English.` : '';
  // Patch AB — current per-platform limits (hashtags count toward them) from api/_platforms.js;
  // the old table is only used for platforms the new module doesn't know.
  const _signOff = cleanSignOff(req.body.signOff);
  const platformContext = (platforms && platforms.length > 0
    ? (platformPrompt(platforms) || `PLATFORM SPECS (follow exactly): ${getPlatformContext(platforms)}`)
    : '')
    // Patch AE — links only from this story; the saved sign-off closes every script.
    + `\nLINKS: put a web address in the script or posts ONLY if the creator gave it for this story. Otherwise include no web address at all — don't send people to the creator's other sites.`
    + (_signOff ? `\nCREATOR SIGN-OFF: the spoken script ends with exactly this line, word for word, right after the CTA: "${_signOff}"` : '')
    // Patch AL — series hashtag from brand settings (also enforced in code).
    + (cleanStoryProfile(req.body.storyProfile).seriesTag ? `\nSERIES HASHTAG: ${cleanStoryProfile(req.body.storyProfile).seriesTag} is the FIRST hashtag on every platform.` : '');
  const formatContext = contentType ? `Content format requested: ${contentType}.` : '';
  const voiceLine = voiceProfile
    ? `VOICE PROFILE — THIS IS THE MOST IMPORTANT INSTRUCTION: You have a forensic voice fingerprint built from this creator's ACTUAL writing samples. Real analysis: ${voiceProfile}

You must ghost-write AS this person — not inspired by them, not in their general direction, but AS them. Apply their voice at the sentence level on every single line of output.

To do this correctly:
- Match their sentence rhythm exactly — if they punch short, you punch short. If they breathe long, you breathe long.
- Use their punctuation personality — their dashes, their ellipses, their caps, their lack of caps
- Use their actual words and phrases — not synonyms, not upgrades, their words
- Mirror their energy signature — if they're dry, stay dry. If they're hype, stay hype. Never drift toward generic AI polish.
- Apply their dialect and filler patterns naturally — don't force it, but don't sanitize it either
- Honor their "tell" — that one unmistakable move that is only them

The test: if you showed this output to the creator and they read it out loud, it should feel like reading their own journal — not a press release about them.

NEVER write in generic AI voice when you have this profile. Generic AI voice is: smooth, balanced, professionally warm, slightly motivational, uses words like "journey", "authentic", "powerful story", "resonate". That is the enemy. Write like the human, not the algorithm.`
    : '';

  const bannedLine = (bannedPhrases && bannedPhrases.trim())
    ? `BANNED PHRASES — Never use these words or phrases, even loosely paraphrased: ${bannedPhrases.trim()}. This is a hard constraint — treat it like a style rule, not a suggestion.`
    : '';

  const samIdentity = `You are S.A.M. — Strategic Assistant for Making. You are an AI content strategist that helps creators write better scripts, hooks, captions, strategies and content plans.`;

  // Patch U.2 — shared story rules. Used by the playbook and by the architecture + script regens
  // so every path builds structure the same way.
  const STORY_RULES = `STORY ARCHITECTURE — build this before writing anything else.

0. Find the 5-second moment first: the single instant in the creator's story when something changed —
   a realization, a reversal, a decision (the neighbor pointing at the ground; "my stories were never bad").
   Quote or closely paraphrase the creator's words. The whole video is built to deliver that moment;
   everything before it sets it up, everything after it says what it means. If there isn't one yet,
   write "not found" and ask for it in "gaps".

   Then name the story type and use its shape inside the same six beats:
   mistake_lesson   — "man in a hole": confident effort → it fails → the real cause is revealed (turn) →
                      the lesson (payoff). Setup never hints at the real cause.
   transformation   — before → the moment → after. Setup is who/where they were; payoff is who/where they
                      are now and what it means. Contrast must be concrete, not adjectives.
   demo_proof       — "what is / what could be": the frustrating way it is now (setup/risk) → showing the
                      new way working, live or with results the creator gave (turn) → why it matters (payoff).
                      Never a feature list. Results only if the creator stated them.
   origin           — why it started: the problem they lived (setup) → what it cost (risk) → the decision
                      to build/start/change (turn) → what it means now (payoff).
   behind_the_scenes — the process: what they set out to do → the surprise or problem mid-way (risk/turn) →
                      how it turned out and what they learned (payoff).
   moment_reflection — a small everyday moment → the realization it triggered (turn) → the bigger meaning
                      (payoff). Keep it small and specific; do not inflate it.

1. Find the story first. From the creator's moment, identify:
   want (what they were after), obstacle (what was in the way),
   question (what the opening makes the viewer need answered),
   flip (the belief or situation that reverses at the turn).

2. Use only what the creator gave you. Never invent events, people, pets, places, numbers, or quotes.
   Copy every number exactly as the creator said it ("an inch and a half" stays "an inch and a half").
   If a beat needs a concrete detail the moment does not contain, write the beat without it and list
   what is missing in "gaps". If the moment has no real turn yet, say so plainly in the diagnosis.
   Stakes, consequences, outcomes and feelings count as facts too. If the creator did not say what it
   cost them or what would happen ("nobody was watching", "it was killing my content"), do not invent it:
   write the risk beat from what they did say, and add "what this cost you" to "gaps".

3. Each beat has one job:
   opening — the hook. Opens the question. It is the SAME line as "hook", word for word.
   setup   — the want and the obstacle. Must NOT reveal the solution or the real cause.
   risk    — what it costs if nothing changes. A real cost, not doubt or skepticism.
   turn    — the flip. Something reverses. Not a restatement of the setup.
   payoff  — what it means. The realization or lesson the turn earns; it answers the opening's question.
             State the meaning, not the event ("I keep fixing what I can see", not "the door rolled").
   cta     — one short action that follows from the payoff.

4. Every question raised must be answered by the payoff. No solution appears before the turn.

5. Length follows the material. A short moment makes a short video. Never pad to fill time.

6. Signature sign-off: if the creator has a sign-off line they always use, it may close the script
   and the captions. It is always the very last line — the CTA comes before it, never after it.
   It never replaces the CTA or the payoff.

7. Copy every URL, website, @handle and product name exactly as the creator wrote it. Never respell them.
   Spoken forms count: "Sam for creators.com" is samforcreators.com.

8. Text in the moment that starts "(The creator added, when SAM asked ..." is the creator's own answer.
   Treat it exactly like the rest of their words — it is the fact to use instead of inventing one.

9. Craft checks before you finish:
   - But / Therefore: each beat connects to the one before it by "but" or "therefore", never "and then".
     If two beats are joined by "and then", rewrite the later one.
   - Specific beats general: use the creator's concrete details (numbers, objects, places, their exact
     words) instead of abstractions ("forty bucks and a Saturday", not "time and money").
   - Show, then say: put the concrete moment on screen first, the meaning second.
   - The creator's last word is protected: if their story ends with a qualifier, contradiction or second
     thought ("I still wouldn't underbid again though", "I honestly don't know what I'm going to do"),
     that line belongs in the payoff, in their words. It is often what makes the story true. Never drop it
     and never resolve it into a neater lesson than they gave.
   - Don't explain the punchline: when the creator's own line is the peak (a quote, a comeback, a twist),
     end the payoff on it or one beat after it. Do not add a moral or an explanation of what it meant.
   - Peak-end: the payoff is the strongest line in the video. Nothing after it except the short CTA and
     the sign-off.
   - Open loop: the hook raises a question only the turn or payoff answers. Never answer it in the setup.
   - Concrete hooks: build the hook from a specific detail the creator actually gave — an image ("10pm,
     flashlight, chasing one chicken"), a line they said, a number they said, a contradiction in their
     story. Never a vague tease ("taught me something I didn't see coming") and never an invented
     contrast ("fixed in 30 seconds what I couldn't in two weeks") — if the contrast isn't in the story,
     use an image that is.
   - Keep the button: if the creator ends with a throwaway aside or callback ("Anyway, the coop's done.
     It leans a little."), it is the comic button — keep it as the last spoken line of the video,
     right after the CTA (and before the creator's sign-off, if they have one). Don't move it earlier.

10. The hook, script and captions are words the creator will say or post. Never put notes, labels or
    placeholders in them ("not found", "TBD", "[insert moment]", "[link]", "needs a real moment"). If the
    creator didn't give a link, never write "[link]" — say where to find it in words ("search Content
    Creators United on Facebook") or leave it out. If the story is
    thin, write a short, honest draft using only what the creator gave you — fewer words, not filler —
    and put everything that's missing in "gaps".

11. Retention arc (Patch AI — modeled on the creator's best-performing video). Inside the six beats:
   - Anchor the hook: when the creator gave a number, day count or timeframe AND who it's for
     ("410 days", "for my parents"), the hook carries both. Only from the creator's words.
   - Open the loop by second 5: if the hook doesn't already open a question, the first line after it
     does — short and plain ("Let me explain.", "Here's the part I never told you.") — and the payoff
     answers it.
   - The underdog in the setup: who the creator is and why this is hard for THEM (self-taught, no
     background in it, first time doing it) — only from the story or CREATOR CONTEXT. If neither says
     it, leave it out and add "what makes this harder for you than for a pro" to "gaps".
   - Turn it to the viewer: the CTA is one line that makes the video about the person watching
     ("If you're scared to start, this one's for you."), built from the story's real theme. If no such
     line fits the story honestly, use a plain one-line CTA instead. The sign-off still follows it.
   - Say the peak once: the payoff's emotional line never also appears in the hook or setup.
   - Never add commitment words the creator didn't use ("promise", "swore", "vowed", "my word").
   - Loss, illness, grief or death: never in the hook, never in a caption's first line, never in a
     title. Put it mid-script, stated simply in the creator's words, and never call it a hook or a
     scroll-stopper anywhere (strategy, notes, audience profile).
   - Captions echo the spoken hook: each platform caption leads with the same idea as the hook, so
     the title and the first words of the video match.
   - Series hashtag first: if the creator's context, sign-off or story names a series hashtag (a
     #Tag they use for the series), it is the first hashtag on every platform.

12. The creator's own opening (Patch AM): if the story's first sentence already carries a number and who
   it's for, that sentence IS the hook — tidy grammar only, keep their words and numbers. If they wrote
   their own open-loop line ("Let me explain."), use it. Never add a day number or count they didn't say.

13. Show your work (Patch AL): fill "formula_map" — one entry per formula step, in order: Anchor, Open loop,
   Underdog, Stakes, Struggle, Payoff, Viewer turn. "line" is the EXACT sentence from full_script that does
   the job, copied word for word. "from" says where it came from in plain words, quoting the creator
   (e.g. 'Your story: "they asked me to fix it up"' or 'Your background: "Dad wasn't in the trades"').
   If the creator gave you nothing for a step, "line" is "missing" — never invent a line to fill it.`;

  const base = `${samIdentity}${nowLine(req)}${NB.notebookPrompt(_nbAll, true)} ${toneContext} ${emojiLine} ${hashtagRule} ${creatorLine} ${voiceLine}
${bannedLine} ${demographicsLine} ${languageLine} ${platformContext} ${formatContext} CRITICAL: Respond ONLY with valid JSON. No markdown. No backticks. No explanation outside the JSON.`;

  const streamCall = async (system, userContent, maxTokens) => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: maxTokens, stream: true, system, messages: [{ role: 'user', content: userContent }] })
    });
    if (!r.ok) {
      const e = await r.text().catch(() => '');
      throw new Error('Anthropic error ' + r.status + (e ? ': ' + e.slice(0, 200) : ''));
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let full = '';
    // Patch U.1 — buffer partial SSE lines across network chunks. Previously each chunk was
    // split and parsed on its own, so a line cut by a chunk boundary failed JSON.parse and its
    // text delta was silently dropped (missing words in output).
    let lineBuf = '';
    const handleLine = (line) => {
      if (!line.startsWith('data: ')) return;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') return;
      try {
        const evt = JSON.parse(raw);
        if (evt.type === 'content_block_delta' && evt.delta?.text) {
          full += evt.delta.text;
          res.write('data: ' + JSON.stringify({ t: evt.delta.text }) + '\n\n');
        }
      } catch (_) {}
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lineBuf += decoder.decode(value, { stream: true });
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop();
      for (const line of lines) handleLine(line);
    }
    lineBuf += decoder.decode();
    if (lineBuf) handleLine(lineBuf);
    let clean = full.trim().replace(/^```json\s*/i,'').replace(/^```\s*/i,'').replace(/\s*```$/i,'').trim();
    const first = clean.indexOf('{');
    const last = clean.lastIndexOf('}');
    if (first !== -1 && last !== -1) clean = clean.slice(first, last + 1);
    let parsed;
    try { parsed = JSON.parse(clean); }
    catch (e) {
      res.write('data: ' + JSON.stringify({ error: 'SAM had trouble formatting the response. Please try again.' }) + '\n\n');
      res.end(); return;
    }
    // Patch AY — swap in the sheet-built script before every guard runs (falls back to the main call's script).
    if (_scriptP && parsed && typeof parsed === 'object' && (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script'))) {
      const _sc = await _scriptP;
      if (_sc && applySheetScript(parsed, _sc)) { console.log('[script-writer] used', _sc.model); if (_sc.errors && _sc.errors.length) parsed.script_engine_note = 'Retried after: ' + _sc.errors.join(' | '); }
      else {
        // Patch BA — say so on the output instead of failing silently.
        parsed.script_engine = 'fallback';
        parsed.script_engine_note = (_sc && _sc.errors && _sc.errors.length) ? _sc.errors.join(' | ') : 'script writer returned nothing';
        console.warn('[script-writer] unavailable — using the playbook script:', parsed.script_engine_note);
      }
    }
    // Patch W.2 — correct near-miss spellings of the creator's own domains in every output field.
    if (parsed && typeof parsed === 'object') {
      const b = req.body || {};
      const allowed = collectAllowedDomains([b.moment, b.wizardContext, b.creatorContext, b.steer, b.brandHandle, b.brandName]);
      const g = guardUrls(parsed, allowed);
      if (g.fixes.length) console.warn('[url-guard] corrected', g.fixes.join(', '));
    }
    // Patch X.1 — fact-check the playbook (and script regens) against what the creator said.
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script'))) {
      const b = req.body || {};
      const source = [b.moment ? 'STORY: ' + b.moment : '', b.creatorContext ? 'ABOUT THE CREATOR: ' + b.creatorContext : ''].filter(Boolean).join('\n\n');
      // Patch AG — the free guide is checked alongside the script (in parallel, so no extra wait).
      const [fc, gc] = await Promise.all([
        factCheckPlaybook(apiKey, source, parsed),
        mode === 'playbook' && parsed.lead_magnet ? factCheckGuide(apiKey, source, parsed.lead_magnet) : null
      ]);
      if (mode === 'playbook' && parsed.lead_magnet) fixGuideTitle(parsed.lead_magnet);
      if (gc && gc.removed.length) { parsed.lead_magnet_check = gc; console.warn('[guide-check] removed', gc.removed.length, 'sentence(s)'); }
      if (fc) {
        parsed.fact_check = fc;
        if (fc.removed.length) console.warn('[fact-check] removed', fc.removed.length, 'unsupported sentence(s)');
      }
    }
    // Patch Z.4 — cut sentences containing numbers the creator never said (script + captions).
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script'))) {
      const b = req.body || {};
      const srcNums = numbersInText([b.moment, b.creatorContext].filter(Boolean).join(' '));
      const cut = [];
      for (const f of ['full_script', 'narration_script']) {
        if (typeof parsed[f] === 'string') { const o = guardNumbersInScript(parsed[f], srcNums); parsed[f] = o.text; cut.push(...o.removed); }
      }
      for (const p of (parsed.platform_strategies || [])) {
        if (p && typeof p.caption === 'string') {
          const o = _removeCaptionSentences(p.caption, x => [...numbersInText(x, { allowCountingTwo: true })].some(n => !_numberOk(n, srcNums)));
          p.caption = o.text; cut.push(...o.removed);
        }
      }
      if (cut.length) {
        parsed.fact_check = parsed.fact_check || { removed: [], checked: false };
        parsed.fact_check.removed = [...new Set([...(parsed.fact_check.removed || []), ...cut.map(x => x.replace(/\s+/g, ' ').trim())])];
        console.warn('[number-guard] removed', cut.length, 'sentence(s) with untraceable numbers');
      }
    }
    // Patch Z.6 — same number rule for the hook and the architecture cards.
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || mode === 'regen_section')) {
      const b = req.body || {};
      const srcText = [b.moment, b.creatorContext].filter(Boolean).join(' ');
      const srcNums = numbersInText(srcText);
      const hasBad = t => typeof t === 'string' && [...numbersInText(t, { allowCountingTwo: true })].some(n => !_numberOk(n, srcNums));
      const arch = (parsed.story_architecture && typeof parsed.story_architecture === 'object') ? parsed.story_architecture : {};
      const lines = {};
      if (hasBad(parsed.hook) || (parsed.fact_check && parsed.fact_check.hook_unsupported)) lines.hook = parsed.hook;
      const archFlagged = (parsed.fact_check && Array.isArray(parsed.fact_check.arch_unsupported)) ? parsed.fact_check.arch_unsupported : [];
      for (const k of Object.keys(arch)) if (hasBad(arch[k]) || archFlagged.includes(k)) lines['arch_' + k] = arch[k];
      if (Object.keys(lines).length) {
        const fixed = await rewriteWithoutNumbers(apiKey, srcText, lines);
        const fixedLog = [];
        for (const key of Object.keys(lines)) {
          const candidate = fixed[key];
          const target = key === 'hook' ? 'hook' : key.slice(5);
          if (candidate && !hasBad(candidate)) {
            if (key === 'hook') {
              // Patch Z.8 — swap the old hook out of the script too, so it never appears twice.
              for (const f of ['full_script', 'narration_script']) {
                if (typeof parsed[f] === 'string' && parsed[f].includes(lines.hook)) parsed[f] = parsed[f].split(lines.hook).join(candidate);
              }
              parsed.hook = candidate;
            } else arch[target] = candidate;
            fixedLog.push(lines[key]);
          } else if (key !== 'hook') {
            // last resort for cards: drop only the offending sentence(s) if anything else remains
            const parts = _splitSentences(arch[target]).filter(p => p !== '\n' && p.trim());
            const kept = parts.filter(p => !hasBad(p));
            if (kept.length) { arch[target] = kept.join(' ').replace(/\s{2,}/g, ' ').trim(); fixedLog.push(lines[key]); }
          }
        }
        if (fixedLog.length) {
          parsed.fact_check = parsed.fact_check || { removed: [], checked: false };
          parsed.fact_check.rewritten = fixedLog;
          console.warn('[number-guard] rewrote', fixedLog.length, 'hook/card line(s) with untraceable numbers');
        }
      }
    }
    // Patch AG — last resort for numbers: when a line with an untraceable small number had to stay (it was
    // a beat's only sentence, or a hook/card rewrite failed), soften the number word instead
    // ("Six words on a sticky note" → "A few words on a sticky note"). Digits are left to the guards above.
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || mode === 'regen_section')) {
      const b = req.body || {};
      const srcNums = numbersInText([b.moment, b.creatorContext].filter(Boolean).join(' '));
      const SMALL = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
      const soften = t => {
        if (typeof t !== 'string' || !t) return t;
        return t.replace(/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?=\s+[a-z])/gi, (w, _k, off, all) => {
          const n = SMALL[w.toLowerCase()];
          // Patch AH — part of a bigger number ("thirty-six", "twenty six", "6.5") is never a small number on its own
          const before = all.slice(Math.max(0, off - 12), off);
          if (/[-–.]$/.test(before) || /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\s+$/i.test(before)) return w;
          if (_numberOk(n, srcNums)) return w;
          // "two things" (a count of things SAM listed) is allowed by the guards — leave it
          if (n === 2 && !/^\s+(hundred|thousand|seconds?|minutes?|hours?|days?|nights?|weeks?|months?|years?|summers?|winters?|seasons?|times)\b/i.test(all.slice(off + w.length))) return w;
          return /^[A-Z]/.test(w) ? 'A few' : 'a few';
        });
      };
      parsed.hook = soften(parsed.hook);
      for (const f of ['full_script', 'narration_script']) parsed[f] = soften(parsed[f]);
      for (const p of (parsed.platform_strategies || [])) if (p) { p.caption = soften(p.caption); if (p.description) p.description = soften(p.description); }
      if (parsed.story_architecture && typeof parsed.story_architecture === 'object') {
        for (const k of Object.keys(parsed.story_architecture)) parsed.story_architecture[k] = soften(parsed.story_architecture[k]);
      }
    }
    // Patch AG — a beat left empty (model skipped it, or every sentence was cut) is filled from its card.
    if (parsed && typeof parsed === 'object' && parsed.story_architecture && typeof parsed.story_architecture === 'object') {
      const CARD = { opening: 'opening', setup: 'setup', risk: 'risk', 'the risk': 'risk', turn: 'turn', 'the turn': 'turn', payoff: 'payoff', 'the payoff': 'payoff', cta: 'cta' };
      for (const f of ['full_script', 'narration_script']) {
        if (typeof parsed[f] !== 'string' || !parsed[f].trim()) continue;
        const lines = parsed[f].split('\n');
        for (let i = 0; i < lines.length; i++) {
          const mk = lines[i].match(/^\s*\[BEAT:\s*([^\]]+)\]\s*$/i);
          if (!mk) continue;
          let j = i + 1; while (j < lines.length && !lines[j].trim()) j++;
          const empty = j >= lines.length || /^\s*\[BEAT:/i.test(lines[j]);
          const card = parsed.story_architecture[CARD[mk[1].trim().toLowerCase()]];
          if (empty && typeof card === 'string' && card.trim()) lines.splice(i + 1, 0, card.trim());
        }
        parsed[f] = lines.join('\n');
      }
    }
    // Patch Z.1 — detect placeholder/meta text that leaked into spoken fields (thin stories).
    if (parsed && typeof parsed === 'object') {
      const PLACEHOLDER = /\b(not found|tbd|to be determined|placeholder|needs a real moment|real moment needed|needed before|can be written|n\/a)\b|\[(insert|add|your)[^\]]*\]/i;
      const spokenFields = [parsed.hook, parsed.full_script, parsed.narration_script,
        ...((parsed.platform_strategies || []).map(p => p && p.caption))];
      parsed.is_draft = /^not found/i.test(String(parsed.five_second_moment || '')) || spokenFields.some(t => typeof t === 'string' && PLACEHOLDER.test(t));
      if (typeof parsed.hook === 'string' && PLACEHOLDER.test(parsed.hook)) parsed.hook = '';
      for (const f of ['full_script', 'narration_script']) {
        if (typeof parsed[f] === 'string') parsed[f] = parsed[f].split('\n').filter(l => !PLACEHOLDER.test(l) || /^\s*\[BEAT:/i.test(l)).join('\n');
      }
      // Patch Z.3 — clear placeholder architecture cards and captions.
      if (parsed.story_architecture && typeof parsed.story_architecture === 'object') {
        for (const k of Object.keys(parsed.story_architecture)) {
          if (typeof parsed.story_architecture[k] === 'string' && PLACEHOLDER.test(parsed.story_architecture[k])) parsed.story_architecture[k] = '';
        }
      }
      for (const p of (parsed.platform_strategies || [])) {
        if (p && typeof p.caption === 'string' && PLACEHOLDER.test(p.caption)) p.caption = '';
      }
      // Patch Z.5 — too thin to write honestly. This is decided by SAM's own judgment (no 5-second
      // moment found), not by matching placeholder wording, which varies run to run. When there is
      // no moment, nothing spoken is kept: SAM asks for the missing pieces instead.
      parsed.needs_more = /^\s*(not found|none|no moment|n\/a)\b/i.test(String(parsed.five_second_moment || ''));
      if (parsed.needs_more) {
        parsed.hook = '';
        parsed.hook_why = '';
        if (parsed.story_architecture && typeof parsed.story_architecture === 'object') {
          for (const k of Object.keys(parsed.story_architecture)) parsed.story_architecture[k] = '';
        }
        parsed.full_script = '';
        if (parsed.narration_script) parsed.narration_script = '';
        for (const p of (parsed.platform_strategies || [])) if (p) p.caption = '';
        if (parsed.fact_check) parsed.fact_check.removed = [];
      }
    }
        // Patch AF — internal story-type keys never appear in prose ("This is a moment_reflection about…").
    if (parsed && typeof parsed === 'object') {
      const TW = { mistake_lesson: 'a mistake-and-lesson story', transformation: 'a transformation story', demo_proof: 'a show-and-prove story',
        origin: 'an origin story', behind_the_scenes: 'a behind-the-scenes story', moment_reflection: 'a small moment with a big meaning' };
      const fixT = t => String(t).replace(/\b(?:an?\s+)?(mistake_lesson|demo_proof|behind_the_scenes|moment_reflection)\b/gi, (m, k) => TW[k.toLowerCase()]);
      for (const f of ['diagnosis', 'diagnosis_why', 'hook_why', 'focus_directive']) if (typeof parsed[f] === 'string') parsed[f] = fixT(parsed[f]);
    }
    // Patch AM — the creator's own anchor line is the hook when SAM's hook drifts from it.
    let _amHook = false;
    if (parsed && typeof parsed === 'object' && mode === 'playbook' && (!parsed.script_engine || parsed.script_engine === 'fallback')) _amHook = applyCreatorOpening(parsed, (req.body || {}).moment);
    // Patch AC — tidy spoken text (see tidySpoken).
    tidySpoken(parsed, req.body);
    // Patch Y.2 — the script's Opening beat must start with the hook, word for word.
    // If its first sentence is a paraphrase of the hook, swap it for the hook; otherwise put the hook first.
    if (parsed && typeof parsed === 'object' && parsed.hook) {
      for (const f of ['full_script', 'narration_script']) {
        if (typeof parsed[f] === 'string') parsed[f] = enforceHookOpening(parsed[f], parsed.hook);
      }
    }
    // Patch Z.8 — second number pass once the hook leads the Opening beat.
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script'))) {
      const b = req.body || {};
      const srcNums2 = numbersInText([b.moment, b.creatorContext].filter(Boolean).join(' '));
      const cut2 = [];
      for (const f of ['full_script', 'narration_script']) {
        if (typeof parsed[f] === 'string') { const o = guardNumbersInScript(parsed[f], srcNums2); parsed[f] = o.text; cut2.push(...o.removed); }
      }
      if (cut2.length) {
        parsed.fact_check = parsed.fact_check || { removed: [], checked: false };
        parsed.fact_check.removed = [...new Set([...(parsed.fact_check.removed || []), ...cut2.map(x => x.replace(/\s+/g, ' ').trim())])];
      }
    }
    // Patch AL — the opening must open a loop.
    const _alInfo = { loopAdded: false, loopFromCreator: false, hookFromCreator: _amHook };
    if (parsed && typeof parsed === 'object' && (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script'))) {
      const _co = creatorOpening((req.body || {}).moment) || {};
      _alInfo.loopAdded = enforceOpenLoop(parsed, ((req.body || {}).story_architecture || {}).opening, _co.loop || '');
      _alInfo.loopFromCreator = !!_co.loop;
      dedupeLoop(parsed, _co.loop || 'Let me explain.');
      // the creator's phrase was already in the opening: still credit it to them
      if (!_alInfo.loopAdded && _co.loop && _normSentence(_beatText(parsed.full_script || '', 'Opening')).includes(_normSentence(_co.loop))) _alInfo.loopAdded = _co.loop;
    }
    // Patch U.3 — the hook IS the opening beat. Enforced in code so they can never diverge.
    if (parsed && typeof parsed === 'object' && parsed.hook && parsed.story_architecture && typeof parsed.story_architecture === 'object') {
      parsed.story_architecture.opening = parsed.hook;
    }
    // v9.118.16 (Patch C) — derive structured script_beats[] from [BEAT: ...] markers.
    // Additive only; full_script preserved unchanged. Empty array when no markers found.
    if (parsed && typeof parsed === 'object') {
      parsed.script_beats = parseScriptBeats(parsed.full_script || parsed.narration_script || '', (req.body || {}).pace);
      // Patch BI — long-form: chapter times come from the real beat timings, and "need more" states the real length.
      if (Array.isArray(parsed.chapters) && parsed.chapters.length && parsed.script_beats.length) {
        const starts = parsed.script_beats.filter(b => b.key !== 'cta').map(b => String(b.timing || '').split('–')[0]);
        parsed.chapters = parsed.chapters.map(c => String(c).replace(/^\s*\d{1,2}:\d{2}\s*[-–—:]?\s*/, '').trim()).filter(Boolean)
          .slice(0, starts.length).map((title, i) => (/^\d+:\d{2}$/.test(starts[i]) ? starts[i] : (parseInt(starts[i], 10) ? '0:' + String(parseInt(starts[i], 10)).padStart(2, '0') : '0:00')) + ' ' + title);
        if (parsed.chapters[0]) parsed.chapters[0] = parsed.chapters[0].replace(/^\S+/, '0:00');
        const last = parsed.script_beats[parsed.script_beats.length - 1];
        const runs = String(last && last.timing || '').split('–')[1] || '';
        if (runs && Array.isArray(parsed.gaps)) parsed.gaps = parsed.gaps.map(g => String(g).replace(/(current material|this script|what you gave me)[^.]*?(fills|runs|covers)\s+(about\s+)?[\d–-]+\s*(minutes|min)/i, `$1 runs about ${runs}`));
      }
      // Patch AB — platform limits enforced in code (hashtag caps, caption length, YouTube title).
      enforcePlatforms(parsed, { pinTag: cleanStoryProfile((req.body || {}).storyProfile).seriesTag });
      // Patch AL — show how the formula was applied (playbook and script redo).
      if (mode === 'playbook' || (mode === 'regen_section' && (req.body || {}).section === 'script')) buildFormulaMap(parsed, req.body || {}, _alInfo);
      // Patch BC — the hook pattern leads the map; alternate hooks with numbers the creator never said are dropped.
      if (Array.isArray(parsed.formula_map) && parsed.hook_pattern) {
        parsed.formula_map.unshift({ step: 'Hook pattern', beat: 'Opening', line: parsed.hook_pattern.name, from: parsed.hook_pattern.why + (parsed.hook_pattern.general && parsed.hook_pattern.general !== parsed.hook_pattern.why ? ' ' + parsed.hook_pattern.general : ''), status: 'used', ask: '' });
      }
      if (Array.isArray(parsed.alt_hooks) && parsed.alt_hooks.length) {
        const _src = numbersInText([(req.body || {}).moment, (req.body || {}).creatorContext].filter(Boolean).join(' '));
        parsed.alt_hooks = parsed.alt_hooks.filter(a => ![...numbersInText(a.hook, { allowCountingTwo: true })].some(n => !_numberOk(n, _src)));
      }
    }
    // Patch BO — capital I everywhere SAM writes words to be said or posted.
    if (parsed && typeof parsed === 'object') {
      for (const f of ['full_script', 'narration_script', 'hook']) parsed[f] = capI(parsed[f]);
      if (parsed.story_architecture && typeof parsed.story_architecture === 'object') for (const k of Object.keys(parsed.story_architecture)) parsed.story_architecture[k] = capI(parsed.story_architecture[k]);
      if (Array.isArray(parsed.script_beats)) parsed.script_beats.forEach(x => { if (x) x.content = capI(x.content); });
      if (Array.isArray(parsed.alt_hooks)) parsed.alt_hooks.forEach(x => { if (x) x.hook = capI(x.hook); });
      if (Array.isArray(parsed.formula_map)) parsed.formula_map.forEach(x => { if (x && !x.plain) x.line = capI(x.line); });
      if (Array.isArray(parsed.platform_strategies)) parsed.platform_strategies.forEach(x => { if (x) for (const k of ['caption', 'hook', 'title', 'description']) if (typeof x[k] === 'string') x[k] = capI(x[k]); });
    }
    if (_nbBg && parsed && typeof parsed === 'object') parsed.notebook_noted = (await _nbBg).noted; // Patch AT
    if (_vBg && parsed && typeof parsed === 'object') { const _v = await _vBg; if (_v) parsed.voice_updated = _v; } // Patch AU
    // Patch BE — keep this script so "How did it do?" can tie real results to its beats later.
    if (mode === 'playbook' && _nbSession && parsed && typeof parsed === 'object' && parsed.full_script) {
      parsed.output_id = await RES.saveOutput(_nbSession, parsed, (req.body || {}).moment).catch(() => null);
    }
    res.write('data: ' + JSON.stringify({ done: true, result: parsed }) + '\n\n');
    res.end();
  };

  const errOut = (msg) => {
    if (res.headersSent) { res.write('data: ' + JSON.stringify({ error: msg }) + '\n\n'); res.end(); }
    else res.status(500).json({ error: msg });
  };

  try {

    // ── PLAYBOOK MODE ─────────────────────────────────────────────────────────
    if (mode === 'playbook') {
      // Patch AR — notebook as background (never a source of script facts).
      const wizContext = req.body.wizardContext || '';
      const delivery   = req.body.delivery || 'camera';
      const pace       = req.body.pace || 'natural';
      const imageBase64 = req.body.imageBase64 || null;
      const imageType   = req.body.imageType || 'image/jpeg';

      const scriptStyle = {
        camera:    "Write a punchy, conversational on-camera script. Direct, personal, natural rhythm.",
        narration: "Write a cinematic narration script. More visual, more descriptive. Written to be spoken over footage. Use pauses intentionally.",
        text:      "Write short punchy text blocks for on-screen text. 5-8 words max per line. No speaking required.",
        mix:       "Write a mixed script. Label ON CAMERA and NARRATION sections clearly."
      }[delivery] || '';

      const paceNote = {
        fast:    "Speaker pace: fast. Tight and punchy. Never longer than 60 seconds; shorter if the moment is short.",
        natural: "Speaker pace: natural. Let it breathe. Never longer than 90 seconds; shorter if the moment is short.",
        slow:    "Speaker pace: deliberate. Pauses are intentional. Never longer than 120 seconds; shorter if the moment is short."
      }[pace] || '';

      const playbookPrompt = `${samIdentity} ${toneContext} ${emojiLine} ${hashtagRule} ${creatorLine} ${voiceLine} ${demographicsLine} ${languageLine} ${platformContext}

${STORY_RULES}

WIZARD CONTEXT:
${wizContext}

SCRIPT STYLE: ${scriptStyle}
${paceNote}

For the full_script and narration_script fields:

- Write the script as a realization of the story_architecture beats below, in this exact order: Opening, Setup, Risk, Turn, Payoff, CTA.
- Use [BEAT: Opening], [BEAT: Setup], [BEAT: Risk], [BEAT: Turn], [BEAT: Payoff], [BEAT: CTA] labels so each beat is visibly distinct in the script.
- IMPORTANT: each [BEAT: ...] marker must appear on its own line, immediately preceding the script content for that beat. Do not put markers mid-paragraph or inline with script text.
- The [BEAT: Opening] section must begin with the hook, word for word.
- Setup is the "And", Risk is the "But", Turn is the "Therefore", Payoff is what it means.
- Make Turn happen because the Risk is real, and Payoff happen because of the Turn. Do not soften or skip the stakes in Risk → Turn → Payoff.
- The [BEAT: CTA] section is one short line, plus the creator's sign-off if they have one. Nothing else.
- When voice and structure conflict, obey the creator's voice profile first and express the structure through their voice — never generic AI or screenwriting-textbook language.

Return ONLY this JSON — be CONCISE in every field to fit within token limits:

{
  "story_type": "one of: mistake_lesson, transformation, demo_proof, origin, behind_the_scenes, moment_reflection",
  "five_second_moment": "The instant something changed, in the creator's words. 'not found' if there isn't one.",
  "story_core": {
    "want": "One sentence, from the creator's own words.",
    "obstacle": "One sentence.",
    "question": "The question the opening opens.",
    "flip": "What reverses at the turn. If nothing does, say 'no turn yet'."
  },
  "gaps": ["Concrete details the story needs that the creator did not give. Empty array if none."],
  "formula_map": [{"step": "Anchor | Open loop | Underdog | Stakes | Struggle | Payoff | Viewer turn", "line": "exact sentence from full_script, or missing", "from": "where it came from, quoting the creator"}],
  "diagnosis": "2 sentences max. What the story is really about. If there is no turn yet, say so.",
  "hook": "Under 15 words. Creates an open loop. Must be true to the moment.",
  "hook_why": "One sentence.",
  "story_architecture": {
    "opening": "Copy the hook exactly.",
    "setup": "12 words max, in the creator's first-person voice (I, my) — never he/his.",
    "risk": "12 words max, in the creator's first-person voice (I, my) — never he/his.",
    "turn": "12 words max, in the creator's first-person voice (I, my) — never he/his.",
    "payoff": "18 words max, first person (I, my). What it means — the realization the turn earns, not a restatement of the event.",
    "cta": "One line, 22 words max, first person — turns the story to the viewer (rule 11) or, if none fits honestly, a plain call to action."
  },
  "full_script": "Complete script — 200 words max. Realize all six story_architecture beats in order. Use [BEAT: Opening], [BEAT: Setup], [BEAT: Risk], [BEAT: Turn], [BEAT: Payoff], [BEAT: CTA] labels — each marker on its own line, preceding the script content for that beat.",
  "narration_script": "If narration delivery — 200 word version following the same six-beat fidelity rules as full_script: [BEAT: Opening] [BEAT: Setup] [BEAT: Risk] [BEAT: Turn] [BEAT: Payoff] [BEAT: CTA] in order, each marker on its own line, with the Risk → Turn → Payoff causal chain intact. Otherwise null.",
  "pacing_note": "One sentence.",
  "b_roll": ["shot 1", "shot 2", "shot 3"],
  "platform_strategies": [
    {
      "platform": "platform name",
      "strategy": "One sentence.",
      "caption": "ONE short, intriguing hook line for this platform (see PLATFORM POSTS) — a tease, not a summary. YouTube Shorts: hook line + hashtags together max 100 characters.",
      "description": "YouTube only, optional: a longer video description (2-4 sentences, no hashtags). Omit for other platforms.",
      "hashtags": "#tag1 #tag2 #tag3 — exactly as many as PLATFORM POSTS says (usually 3)"
    }
  ],
  "audience_profile": {
    "who": "2 sentences.",
    "pain_points": "2 sentences.",
    "secret_want": "1 sentence.",
    "where": "2 sentences.",
    "what_hooks_them": "2 sentences.",
    "what_loses_them": "1 sentence.",
    "voice": "2 sentences.",
    "why": "2 sentences."
  },
  "lead_magnet": {
    "title": "Specific, compelling title. Never promise a number of steps/beats/questions other than the 5 items below.",
    "intro": "1-2 sentences the AUDIENCE reads at the top of the guide, in the creator's own first-person voice: what this guide is and who it's for. Only what the creator actually said — never claim it saves money or time, that the creator built it, uses it, or needed it, unless they said so.",
    "why": "2 sentences FOR THE CREATOR ONLY (never shown to the audience): why this guide fits their audience. The guide must come from what the creator showed or learned in this moment — not outside expert advice or claims the creator did not make.",
    "items": [
      {"heading": "Point 1 — teach from this creator's moment in plain words; do not restate SAM's internal instructions", "body": "2 sentences max."},
      {"heading": "Point 2", "body": "2 sentences max."},
      {"heading": "Point 3", "body": "2 sentences max."},
      {"heading": "Point 4", "body": "2 sentences max."},
      {"heading": "Point 5", "body": "2 sentences max."}
    ],
    "comment_response": "Under 120 chars. Write ONE specific question the creator would genuinely ask their audience about this exact topic — not about engagement, not about resonating, not about their journey. A real question about the specific subject matter. Example: if the lead magnet is about relocating, ask something like 'where are you thinking about moving?' — not 'what part resonated with you'. Never use: glad this resonated, still figuring it out, what part are you curious about, drop a comment, DM me, save this, share this."
  },
  "focus_directive": "One sentence. The single most important thing to do today."
}

CRITICAL: Return ONLY valid JSON. Keep ALL fields concise — the JSON must be complete and valid.`;

        // ← KEY FIX: increased from 6000 to 8000 to prevent truncation
      const playbookUserContent = imageBase64
        ? [{ type: 'image', source: { type: 'base64', media_type: imageType, data: imageBase64 } }, { type: 'text', text: moment }]
        : moment;
      // Patch AY — the script itself is written by the dedicated script writer, in parallel.
      {
        const _sp = cleanStoryProfile(req.body.storyProfile);
        if (!/caption|linkedin/i.test(String(req.body.contentType || ''))) _scriptP = writeFormulaScript({
          apiKey, moment, creatorContext: req.body.creatorContext || '', format: req.body.contentType || '',
          notebook: (_nbAll || []).map(n => '- ' + n.text).join('\n'),
          voiceProfile: voiceProfile || (userProfile && userProfile.voice_profile) || '',
          seriesName: _sp.seriesTag ? _sp.seriesTag.replace(/^#/, '').replace(/([a-z])([A-Z])/g, '$1 $2') : '',
          dayN: dayNumber(_sp.startDate, tzFromReq(req)),
          bestScripts: _sp.bestScripts,
          todayLine: nowLine(req),
          lessons: _nbSession ? RES.lessonsPrompt(await RES.getList('lessons', _nbSession).catch(() => [])) : ''
        }).catch(() => null);
      }
      return await streamCall(playbookPrompt, playbookUserContent, 12000);
    }


    // ── REGEN SECTION MODE ────────────────────────────────────────────────────
    if (mode === 'regen_section') {
      const section = req.body.section || '';
      // Patch BO — a script Redo goes through the same story-sheet writer as the first build (it used the old writer,
      // which is why output 67 lost the formula, the "Next up", the capital I's and the self-check).
      if (section === 'script') {
        const _sp = cleanStoryProfile(req.body.storyProfile);
        const _steer = String(req.body.steer || '').trim();
        _scriptP = writeFormulaScript({
          apiKey, moment: String(req.body.moment || '') + (_steer ? `\n\nCREATOR DIRECTION FOR THIS REWRITE (follow it, still only the creator's facts): ${_steer}` : ''),
          creatorContext: req.body.creatorContext || '', format: req.body.contentType || '',
          notebook: (_nbAll || []).map(n => '- ' + n.text).join('\n'),
          voiceProfile: voiceProfile || (userProfile && userProfile.voice_profile) || '',
          seriesName: _sp.seriesTag ? _sp.seriesTag.replace(/^#/, '').replace(/([a-z])([A-Z])/g, '$1 $2') : '',
          dayN: dayNumber(_sp.startDate, tzFromReq(req)),
          bestScripts: _sp.bestScripts,
          todayLine: nowLine(req),
          lessons: _nbSession ? RES.lessonsPrompt(await RES.getList('lessons', _nbSession).catch(() => [])) : ''
        }).catch(() => null);
      }
      const sectionLabel = req.body.sectionLabel || section;
      const wizContext = req.body.wizardContext || '';
      const steer = req.body.steer || '';
      const delivery = req.body.delivery || 'camera';
      const pace = req.body.pace || 'natural';
      const platforms = req.body.platforms || [];
      const arch = req.body.story_architecture || {};
      const archLines = [
        arch.opening ? `Opening: ${arch.opening}` : null,
        arch.setup ? `Setup: ${arch.setup}` : null,
        arch.risk ? `Risk: ${arch.risk}` : null,
        arch.turn ? `Turn: ${arch.turn}` : null,
        arch.payoff ? `Payoff: ${arch.payoff}` : null,
        arch.cta ? `CTA: ${arch.cta}` : null,
      ].filter(Boolean).join('\n');

      const sectionPrompts = {
        diagnosis: `Rewrite ONLY the story diagnosis for this creator's moment.
Return ONLY: {"diagnosis":"2-3 sentences — what this story is really about beneath the surface","diagnosis_why":"1 sentence on why this framing will resonate"}`,

        architecture: `Rewrite ONLY the story architecture.

${STORY_RULES}

${steer ? 'CREATOR DIRECTION: ' + steer : ''}
Return ONLY: {"story_type":"mistake_lesson|transformation|demo_proof|origin|behind_the_scenes|moment_reflection","five_second_moment":"the instant something changed, or not found","hook":"under 15 words, open loop, true to the moment","hook_why":"one sentence","story_architecture":{"opening":"same as hook","setup":"12 words max, first person","risk":"12 words max, first person","turn":"12 words max, first person","payoff":"18 words max, first person — what it means, not the event","cta":"12 words max"},"gaps":["missing details, or empty array"]}`,

        hook: `Rewrite ONLY the opening hook — the single line that stops the scroll.
${steer ? 'CREATOR DIRECTION: ' + steer : ''}
Return ONLY: {"hook":"the hook line — punchy, specific, creates an open loop","hook_why":"1 sentence on why this hook works for this story and audience"}`,

        script: `Rewrite ONLY the full script for this creator's story.

You are rewriting the script for this existing six-beat story_architecture:
${archLines}

${voiceLine}

Delivery style: ${delivery}. Pace: ${pace}.
${steer ? 'CREATOR DIRECTION: ' + steer : ''}

${STORY_RULES}

Requirements:
- The Opening section must begin with this line, word for word: ${arch.opening || ''}
- Preserve all six beats and keep them in this exact order.
- The CTA section is one short line, plus the creator's sign-off if they have one. Nothing else.
- Use [BEAT: Opening], [BEAT: Setup], [BEAT: Risk], [BEAT: Turn], [BEAT: Payoff], [BEAT: CTA] labels — each marker on its own line, preceding the script content for that beat.
- Causal flow: Risk is the "But", Turn is the "Therefore", Payoff is what it means. Turn happens because the Risk is real; Payoff happens because of the Turn.
- Make the writing better while keeping the same structure, stakes, and creator's voice.

Format script lines as plain text. Use (note) for delivery notes when helpful.
Return ONLY: {"full_script":"the complete script","pacing_note":"one delivery tip","formula_map":[{"step":"Anchor | Open loop | Underdog | Stakes | Struggle | Payoff | Viewer turn","line":"exact sentence from full_script, or missing","from":"where it came from, quoting the creator"}]}`,

        platforms: `Rewrite ONLY the platform strategy — captions and hashtags for each platform.
Platforms: ${platforms.join(', ')}.
${steer ? 'CREATOR DIRECTION: ' + steer : ''}
${platformPrompt(platforms)}
Return ONLY: {"platform_strategies":[{"platform":"platform name","strategy":"1 sentence approach","caption":"one short hook line (YouTube Shorts: hook + hashtags max 100 characters together)","description":"YouTube only, optional longer description","hashtags":"3 hashtags"}]}`,

        audience: `Rewrite ONLY the audience profile — deep psychographic breakdown of the ideal viewer.
${steer ? 'CREATOR DIRECTION: ' + steer : ''}
Return ONLY: {"audience_profile":{"who":"who they are in 1-2 sentences","pain_points":"their real frustrations","secret_want":"what they actually want","where":"where they spend time online","what_hooks_them":"what stops their scroll","what_loses_them":"what makes them leave","voice":"how to talk to them","why":"why this audience for this creator"}}`,

        focus: `Rewrite ONLY the focus directive — the single next move this creator should take.
${steer ? 'CREATOR DIRECTION: ' + steer : ''}
Return ONLY: {"focus_directive":"2-4 sentences. Direct, specific, actionable. No fluff. Tell them exactly what to do next and why."}`
      };

      const sectionPrompt = sectionPrompts[section];
      if (!sectionPrompt) return res.status(400).json({ error: 'Unknown section: ' + section });

      const fullPrompt = `${base}
WIZARD CONTEXT: ${wizContext}
MOMENT: ${moment || ''}

TASK: ${sectionPrompt}

CRITICAL: Return ONLY valid JSON. No preamble, no explanation, no markdown fences.`;

      const regenMoment = req.body.moment || wizContext || '';
      return await streamCall(fullPrompt, regenMoment, 2000);
    }

    // ── PLAYBOOK ROUTING — non-moment storyTypes branch to correct tool ───────
    const storyTypeRouted = req.body.storyType || 'moment';

    if (storyTypeRouted === 'plan') {
      // "I need a content plan" → Blueprint (calendar)
      const platList = req.body.platforms && req.body.platforms.length > 0
        ? req.body.platforms
        : ['TikTok', 'Instagram Reels', 'YouTube Shorts'];
      const calPrompt = `${base}
WIZARD CONTEXT: ${req.body.wizardContext || ''}
Build a 7-day content posting plan tailored to this creator. Rotate across: ${platList.join(', ')}.
Each caption must respect that platform's exact character limit.
Return ONLY: {"days":[{"platform":"platform name","post_type":"Reel OR Short OR Post OR Video","content":"ready-to-post caption with hashtags"}]}`;
      return await streamCall(calPrompt, moment || req.body.wizardContext || '', 2400);
    }

    if (storyTypeRouted === 'idea') {
      // "I have a content idea" → Spark (ideas)
      const platList = req.body.platforms && req.body.platforms.length > 0
        ? req.body.platforms
        : ['TikTok', 'Instagram Reels', 'YouTube'];
      const ideasPrompt = `${base}
WIZARD CONTEXT: ${req.body.wizardContext || ''}
Generate exactly 5 specific, compelling content ideas this creator could actually make based on their context.
Return ONLY: {"ideas":[{"title":"specific content idea","why":"one sentence on why this resonates with their specific audience","best_platform":"single platform name"}]}`;
      return await streamCall(ideasPrompt, moment || req.body.wizardContext || '', 1200);
    }

    if (storyTypeRouted === 'concept') {
      // "I want a unique video concept" → Vision (concept)
      const conceptPlatforms = req.body.platforms && req.body.platforms.length > 0
        ? req.body.platforms
        : ['TikTok', 'YouTube Shorts'];
      const conceptPrompt = `${base}
WIZARD CONTEXT: ${req.body.wizardContext || ''}
Generate ONE bold, specific video concept for this creator to actually make.
Assign a real virality_score 60-100 based on genuine concept strength.
Return ONLY: {"title":"6-10 word concept title","format":"Reel OR Short OR YouTube video OR etc","premise":"2-3 sentences","why_it_works":"2 sentences","production_notes":["note 1","note 2","note 3"],"hook_line":"exact first sentence the creator speaks on camera","twist":"the unexpected angle that makes this memorable","virality_score":72}`;
      return await streamCall(conceptPrompt, moment || req.body.wizardContext || '', 1200);
    }

    if (storyTypeRouted === 'analyse') {
      // "I want to analyse what's working" → Lens (analytics text mode)
      const analysePrompt = `${base}
WIZARD CONTEXT: ${req.body.wizardContext || ''}
Based on this creator's context, analyse what content strategy is likely working and what to improve.
Return ONLY: {"type":"analytics","headline":"the single biggest strategic insight in one punchy sentence","whats_working":["specific observation 1","specific observation 2","specific observation 3"],"whats_not":["specific area to improve 1","specific area to improve 2"],"post_next":["specific content idea 1","specific content idea 2","specific content idea 3"],"growth_move":"one bold, specific strategic move to make this week"}`;
      return await streamCall(analysePrompt, moment || req.body.wizardContext || '', 1000);
    }

    // ── CALENDAR ─────────────────────────────────────────────────────────────
    if (mode === 'calendar') {
      const platList = platforms && platforms.length > 0 ? platforms : ['TikTok', 'Instagram Reels', 'YouTube Shorts'];
      const prompt = `${base}
Build a 7-day content posting plan. Rotate across: ${platList.join(', ')}.
Each caption must respect that platform's character limit exactly.
Return ONLY: {"days":[{"platform":"platform name","post_type":"Reel OR Short OR Post OR Video","content":"ready-to-post caption respecting character limit with hashtags"}]}`;
      return await streamCall(prompt, moment, 1600, 'claude-haiku-4-5-20251001');
    }

    // ── IDEAS ─────────────────────────────────────────────────────────────────
    if (mode === 'ideas') {
      const platList = platforms && platforms.length > 0 ? platforms : ['TikTok', 'Instagram Reels', 'YouTube'];
      const prompt = `${base}
Generate exactly 5 specific, compelling content ideas this creator could actually make.
Return ONLY: {"ideas":[{"title":"specific content idea","why":"one sentence on why this resonates with their specific audience","best_platform":"single platform name"}]}`;
      return await streamCall(prompt, moment, 900);
    }

    // ── UPLOAD ────────────────────────────────────────────────────────────────
    if (mode === 'upload') {
      const imageBase64 = req.body.imageBase64 || null;
      const imageType = req.body.imageType || 'image/jpeg';
      const forceType = req.body.forceType || null;

      if (forceType === 'photo' || (!forceType && imageBase64)) {
        const contextNote = moment && moment !== 'Analyse this image.'
          ? `The creator described this moment: "${moment}". Write headlines that reflect what THEY said, not what you see in the photo.`
          : `Use the creator context to write headlines that reflect their niche and voice.`;

        const photoSystem = `${samIdentity} ${toneContext} ${emojiLine} ${creatorLine}
${contextNote}
safe_template: pick one of: splitPanel, cinematic, newsFlash
bold_template: pick a DIFFERENT one of: giantWord, cornerBurst, diagonalSlash, stackedBoxes
Return ONLY this JSON:
{"type":"photo","what_sam_sees":"face position and composition only","face_side":"left OR right OR center","face_size":"large OR medium OR small","content_type":"transformation OR emotional OR achievement OR tutorial OR personal OR shock OR renovation","content_angle":"one sentence","safe_template":"splitPanel OR cinematic OR newsFlash","bold_template":"giantWord OR cornerBurst OR diagonalSlash OR stackedBoxes","headline_safe":"5-8 WORD HEADLINE","headline_bold":"3-6 WORD BOLD HEADLINE","subtext_safe":"3-5 word supporting line","subtext_bold":"3-5 word contrast line","thumbnail_color":"#hexcolor","platforms":[{"platform":"TikTok","title":"hook title under 60 chars","description":"caption under 150 chars","hashtags":"#tag1 #tag2 #tag3"},{"platform":"YouTube","title":"SEO title under 70 chars","description":"description under 150 chars","hashtags":"#tag1 #tag2 #tag3"},{"platform":"Instagram Reels","title":"","description":"caption under 125 chars","hashtags":"#tag1 #tag2 #tag3"}]}
CRITICAL: Return ONLY valid JSON.`;

        const userContent = imageBase64
          ? [{ type: 'image', source: { type: 'base64', media_type: imageType, data: imageBase64 } }, { type: 'text', text: moment || 'Analyse this image.' }]
          : moment;
        return await streamCall(photoSystem, userContent, 1400, 'claude-haiku-4-5-20251001');
      }

      if (forceType === 'analytics') {
        const analyticsSystem = `${samIdentity} ${toneContext} ${emojiLine} ${creatorLine}
Analyse this analytics screenshot. Give honest, specific, actionable insights.
Return ONLY this JSON:
{"type":"analytics","headline":"the single biggest insight in one punchy sentence","whats_working":["specific observation 1","specific observation 2","specific observation 3"],"whats_not":["specific area to improve 1","specific area to improve 2"],"post_next":["specific content idea 1","specific content idea 2","specific content idea 3"],"growth_move":"one bold, specific strategic move to make this week"}
CRITICAL: Return ONLY valid JSON.`;

        const userContent = imageBase64
          ? [{ type: 'image', source: { type: 'base64', media_type: imageType, data: imageBase64 } }, { type: 'text', text: moment || 'Analyse my analytics.' }]
          : moment;
        return await streamCall(analyticsSystem, userContent, 900, 'claude-haiku-4-5-20251001');
      }

      if (forceType === 'reach') {
        const reachPrompt = req.body.moment || '';
        const reachContent = imageBase64
          ? [{ type: 'image', source: { type: 'base64', media_type: imageType, data: imageBase64 } }, { type: 'text', text: reachPrompt }]
          : reachPrompt;
        const reachSystem = `You are SAM — a strategic content assistant. Generate platform-ready post content based on the photo and context provided. Write in plain text only. NO JSON, no markdown, no code blocks.

For each platform requested, use this exact format:

PLATFORM: [Platform Name]
HOOK: [attention-grabbing opening line]
CAPTION: [full caption text]
DESCRIPTION: [longer description if needed]
CTA: [call to action]
HASHTAGS: [relevant hashtags]

Make every caption feel personal, story-driven, and native to that platform. Write in the creator's voice.`;
      return await streamCall(reachSystem, reachContent, 1800, 'claude-sonnet-4-6');
      }

      const textSystem = `${base} Analyse this content idea. Return ONLY: {"type":"text_only","diagnosis":"what this idea is really about and why it has potential — 2 sentences","hook_ideas":["hook 1","hook 2","hook 3"],"content_angle":"the strongest angle to take","best_platform":"single best platform","next_action":"the one most important thing to do with this idea right now"}`;
      return await streamCall(textSystem, moment, 700, 'claude-haiku-4-5-20251001');
    }

    // ── CONCEPT ───────────────────────────────────────────────────────────────
    if (mode === 'concept') {
      const conceptStyle = req.body.contentType || '';
      const conceptPlatforms = req.body.platforms && req.body.platforms.length > 0 ? req.body.platforms : ['TikTok', 'YouTube Shorts'];
      const styleStr = conceptStyle ? `Requested style: ${conceptStyle}.` : '';
      const prompt = `${base} Target platforms: ${conceptPlatforms.join(', ')}. ${styleStr}
Generate ONE bold, specific video concept for this creator to actually make.
Assign a real virality_score 60-100 based on genuine concept strength — not always 90+.
Return ONLY: {"title":"6-10 word concept title","format":"Reel OR Short OR YouTube video OR etc","premise":"2-3 sentences","why_it_works":"2 sentences","production_notes":["practical filming note 1","practical filming note 2","practical filming note 3"],"hook_line":"exact first sentence the creator speaks on camera","twist":"the unexpected angle that makes this memorable","virality_score":72}`;
      return await streamCall(prompt, moment, 1000, 'claude-haiku-4-5-20251001');
    }

    // ── THE PULSE ─────────────────────────────────────────────────────────────
    const textPostFormats = ['LinkedIn text post', 'Instagram caption', 'Email newsletter', 'Text post', 'Blog post'];
    const scriptInstructions = {
      'Short-form video':       'Write a complete word-for-word SCRIPT for the creator to deliver on camera. 60-90 seconds spoken. Beats in [BRACKETS]. Pacing notes in (parentheses).',
      'Long-form YouTube video':'Write a complete word-for-word SCRIPT for 8-12 minutes. Label: [INTRO HOOK],[CONTEXT],[MAIN STORY],[KEY LESSONS],[OUTRO CTA].',
      'LinkedIn text post':     'Write the complete LinkedIn post text. No brackets. Strong opening line, short paragraphs, ends with a question. 3 hashtags at end.',
      'Instagram caption':      'Write the complete Instagram caption. Hook in first line under 125 chars, body copy, CTA, then 5 focused hashtags.',
      'Email newsletter':       'Write complete email: SUBJECT LINE on first line, PREVIEW TEXT on second line, then full BODY.',
      'Text post':              'Write a complete text post. No brackets. Hook first, short paragraphs, ends with CTA.',
      'Blog post':              'Write: SEO HEADLINE, META DESCRIPTION under 160 chars, then the full article body with section headers.'
    };
    const scriptInstruction = scriptInstructions[contentType] || scriptInstructions['Short-form video'];
    const allPlatList = platforms && platforms.length > 0 ? platforms : ['TikTok', 'Instagram Reels'];
    const platStratInstruction = `Write a ready-to-post caption and hashtags for EACH of these platforms, respecting their exact character limits: ${allPlatList.join(', ')}.`;

    const pulsePrompt = `${base}
${scriptInstruction}
${platStratInstruction}
Return ONLY this JSON:
{"diagnosis":"2-3 sentences on the emotional core and why it will resonate","hook":"SAM's single best opening line","visual_note":"what to show on screen in the first 3 seconds","full_script":"COMPLETE script or post text","b_roll":["shot 1","shot 2","shot 3","shot 4"],"pacing_note":"one specific delivery tip","cta":"a specific call to action","platform_strategies":[{"platform":"platform name","strategy":"one specific posting tip","caption":"ready-to-post caption respecting character limit","hashtags":"hashtags"}]}`;

    return await streamCall(pulsePrompt, moment, 2400);

  } catch (err) {
    errOut(err.message || 'Something went wrong.');
  }
};
