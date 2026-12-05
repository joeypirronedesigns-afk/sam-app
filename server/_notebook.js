// Patch AR — SAM's notebook: short facts the creator told SAM (people, pets, places, plans,
// preferences). Stored per account in KV (`notebook:<email>`), visible and deletable in the app.
// Filled two ways: the creator types a note, or SAM notes a fact they stated in chat.
const MAX_NOTES = 120, MAX_LEN = 320; // Patch BP — was 200, which clipped long notes mid-word
// Patch AT — every note has a kind, so the notebook can be shown grouped.
const CATS = ['people', 'pets', 'home', 'work', 'background', 'goals', 'preferences', 'other'];
const cleanCat = c => (CATS.includes(String(c || '').toLowerCase()) ? String(c).toLowerCase() : 'other');

async function getKV() {
  try { const { kv } = require('@vercel/kv'); return kv; } catch (_) { return null; }
}
// Notes saved before kinds existed get one from their wording.
function guessCat(t) {
  t = String(t || '').toLowerCase();
  if (/\b(dog|dogs|cat|cats|puppy|pet|pets|doodle|goldendoodle|bernadoodle)\b/.test(t)) return 'pets';
  if (/\b(entrepreneur|founder|creator of|business owner|my job|i work)\b/.test(t)) return 'work';
  if (/\b(birthday|born|sicilian|italian|heritage|grew up|years old|self-taught|industry|raised|love working|hobby|hobbies)\b/.test(t)) return 'background';
  // Patch BP — a project line that mentions family ("the cottage ... for his parents") is work, not people.
  if (/\b(renovat\w*|cottage|sanctuary|project|series|install\w*|shower|bathroom|kitchen|microcrete|microcement|drywall|tile|furniture)\b/.test(t)) return 'work';
  if (/\b(wife|husband|partner|brother|sister|mom|mother|dad|father|parents|son|daughter|kids?|friend|family|name is)\b/.test(t)) return 'people';
  if (/\b(live|lives|living|moving|move|moved|relocat\w*|home|house|property|acre\w*|town|city|florida|maryland)\b/.test(t)) return 'home';
  if (/\b(grew up|self-taught|years old|age|born|background|used to|previously)\b/.test(t)) return 'background';
  if (/\b(plan|plans|planning|goal|goals|wants? to|hoping|next year)\b/.test(t)) return 'goals';
  if (/\b(prefers?|likes? (?:it|when)|don'?t|always|never)\b/.test(t)) return 'preferences';
  if (/\b(build\w*|renovat\w*|project|business|channel|app|content|series|work\w*|creator)\b/.test(t)) return 'work';
  return 'other';
}
const keyFor = email => 'notebook:' + String(email || '').trim().toLowerCase();
// Patch BP — trim long notes at a word boundary with an ellipsis instead of cutting mid-word.
const cleanText = t => {
  const x = String(t || '').replace(/\s+/g, ' ').trim();
  if (x.length <= MAX_LEN) return x;
  const cut = x.slice(0, MAX_LEN - 1), sp = cut.lastIndexOf(' ');
  return (sp > MAX_LEN * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:—-]+$/, '') + '…';
};
// Patch BP — near-duplicate check. "Parents' primary residence is in Florida." and "Creator's parents'
// primary residence is in Florida." are the same fact; exact matching let both in.
const STOP = new Set(('a an the and or but of to in on at for with from by as is are was were be been being it its this that ' +
  'he his him she her they their them i my me we our you your creator creators s has have had will would ' +
  'who which into about').split(' '));
const stem = w => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w);
const tokens = t => new Set(String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w && !STOP.has(w)).map(stem));
function sameFact(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return false;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter) >= 0.75;
}
// Collapse near-duplicates. Keeps the creator's own note over one SAM extracted; otherwise the first,
// upgraded to the longer wording when the later one says more.
function dedupeNotes(notes) {
  const out = [];
  for (const n of notes) {
    const i = out.findIndex(m => sameFact(m.text, n.text));
    if (i === -1) { out.push(n); continue; }
    const m = out[i];
    if (n.src === 'you' && m.src !== 'you') out[i] = n;
    else if (m.src !== 'you' && n.text.length > m.text.length) out[i] = Object.assign({}, m, { text: n.text });
  }
  return out;
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function getNotes(email) {
  if (!email) return [];
  const kv = await getKV(); if (!kv) return [];
  let v = await kv.get(keyFor(email)).catch(() => null);
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { v = null; } }
  if (!Array.isArray(v)) return [];
  const all = v.filter(n => n && n.id && n.text);
  const kept = dedupeNotes(all); // Patch BP — clears duplicates saved before the near-match check existed
  if (kept.length !== all.length) await kv.set(keyFor(email), JSON.stringify(kept.slice(-MAX_NOTES))).catch(() => {});
  return kept.map(n => ((n.cat && n.cat !== 'other') ? n : Object.assign({}, n, { cat: guessCat(n.text) })));
}
async function saveNotes(email, notes) {
  const kv = await getKV(); if (!kv || !email) return false;
  await kv.set(keyFor(email), JSON.stringify(notes.slice(-MAX_NOTES)));
  return true;
}
async function addNote(email, text, src, cat) {
  const t = cleanText(text); if (!t) return null;
  const notes = await getNotes(email);
  const norm = x => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (notes.some(n => norm(n.text) === norm(t) || sameFact(n.text, t))) return null;
  const note = { id: newId(), text: t, cat: cleanCat(cat), src: ['chat', 'story'].includes(src) ? src : 'you', at: new Date().toISOString() };
  notes.push(note); await saveNotes(email, notes);
  return note;
}
async function deleteNote(email, id) {
  const notes = await getNotes(email);
  const kept = notes.filter(n => n.id !== id);
  if (kept.length !== notes.length) await saveNotes(email, kept);
  return notes.length - kept.length;
}

// What SAM reads. For the Story Engine it is background only.
function notebookPrompt(notes, forScripts) {
  if (!notes || !notes.length) return '';
  const list = notes.map(n => '- ' + n.text).join('\n');
  return forScripts
    ? `\n\nCREATOR NOTEBOOK (background only — so you understand who this creator is. Never put these facts in the script, hook, captions or guide unless the story itself mentions them):\n${list}`
    : `\n\nSAM'S NOTEBOOK — facts this creator told you (they can see and edit this list in the app):\n${list}`;
}

// Patch BR — read the extractor's JSON, and if it was cut off, keep every complete note it got to.
function parseNotes(raw) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (m) { try { const j = JSON.parse(m[0]); if (j && typeof j === 'object') return j; } catch (_) {} }
  const add = [], re = /\{\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*"cat"\s*:\s*"([a-z]+)"\s*)?\}/g;
  let x; while ((x = re.exec(String(raw || '')))) { try { add.push({ text: JSON.parse('"' + x[1] + '"'), cat: x[2] || 'other' }); } catch (_) {} }
  return add.length ? { add, forget: [] } : null;
}

// One cheap pass over the creator's latest chat message: what did they state that's worth keeping,
// and did they ask SAM to forget something already in the notebook?
async function extractNotes(apiKey, userText, notes, kind) {
  const story = kind === 'story';
  const text = String(userText || '').trim().slice(0, 8000);
  if (!apiKey || text.length < 8) return { add: [], forget: [] };
  const existing = (notes || []).map(n => `${n.id}: ${n.text}`).join('\n') || '(empty)';
  const system = `You keep a notebook of durable facts a content creator states about themselves and their life, so their AI content strategist knows them over time.
Return ONLY JSON: {"add":[{"text":"fact","cat":"people|pets|home|work|background|goals|preferences|other"}, ...],"forget":["id", ...]}
${story ? 'This is a STORY the creator wrote for a video (plus any answers they gave). Do NOT note what happens in the story itself (today\'s task, a scene, a feeling) — only lasting facts about the creator\'s life it reveals (who their people are, where they live, what they\'re building, when a project started, their background, their plans).\n' : ''}ADD only facts the creator plainly STATED in this ${story ? 'story' : 'message'} that will still be true in a month: people and their names/relationships, pets, where they live or are moving, their projects, background, goals, preferences for how they want help. Write each as one short third-person line ("Wife's name is Amanda."), under 160 characters — split a long list into separate lines. Don't add a line that says the same thing as a notebook line in different words; if the creator corrected or updated a fact, put the old line's id in "forget" and add the new line.
CATEGORIES: people = family, friends, people they work with. pets = animals. home = where they live, places, moves. work = their projects, business, channel, series, renovation details and progress. background = their history, upbringing, skills, beliefs, sayings that guide them. goals = plans, deadlines, what they want to happen. preferences = ONLY how they want SAM to help them (tone, length, format, what to avoid). Lessons from a project are work; beliefs are background. Skip anything already in the notebook, questions, guesses, opinions about the AI, one-off tasks, and anything sensitive (health, money amounts, passwords, account numbers). If they say "remember X", add X.
FORGET: ids of notebook lines the creator says are wrong, outdated, or asks to forget.
Most messages have nothing to add: return {"add":[],"forget":[]}.
NOTEBOOK:
${existing}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1500, system, messages: [{ role: 'user', content: text }] })
    });
    // Patch BR — this used to fail silently. A story full of facts ran past the old 300-token cap, the JSON
    // came back cut off, JSON.parse threw, and NOTHING was saved — so the notebook stopped growing.
    if (!r.ok) { console.error('[notebook] extract API', r.status, (await r.text().catch(() => '')).slice(0, 200)); return { add: [], forget: [] }; }
    const d = await r.json();
    const raw = (d && d.content && d.content[0] && d.content[0].text) || '';
    const j = parseNotes(raw);
    if (!j) { console.error('[notebook] unreadable extraction', d && d.stop_reason, raw.slice(0, 200)); return { add: [], forget: [] }; }
    const ids = new Set((notes || []).map(n => n.id));
    return {
      add: (Array.isArray(j.add) ? j.add : []).map(a => (typeof a === 'string' ? { text: cleanText(a), cat: 'other' } : { text: cleanText(a && a.text), cat: cleanCat(a && a.cat) }))
        .filter(a => a.text).slice(0, story ? 8 : 5),
      forget: story ? [] : (Array.isArray(j.forget) ? j.forget : []).map(String).filter(id => ids.has(id))
    };
  } catch (e) { console.error('[notebook] extract failed', e && e.message); return { add: [], forget: [] }; }
}

// Apply an extraction; returns what changed so the chat can say "Noted: …".
async function applyExtraction(email, ex, src) {
  const out = { noted: [], forgot: [] };
  if (!email || !ex) return out;
  let notes = await getNotes(email);
  if (ex.forget.length) {
    out.forgot = notes.filter(n => ex.forget.includes(n.id)).map(n => n.text);
    notes = notes.filter(n => !ex.forget.includes(n.id));
  }
  const norm = x => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const a of ex.add) {
    const t = typeof a === 'string' ? a : a.text, cat = typeof a === 'string' ? 'other' : a.cat;
    if (!t || notes.some(n => norm(n.text) === norm(t) || sameFact(n.text, t))) continue;
    notes.push({ id: newId(), text: t, cat: cleanCat(cat), src: src === 'story' ? 'story' : 'chat', at: new Date().toISOString() });
    out.noted.push(t);
  }
  if (out.noted.length || out.forgot.length) await saveNotes(email, notes);
  return out;
}

module.exports = { CATS, getNotes, addNote, deleteNote, notebookPrompt, extractNotes, applyExtraction, sameFact, dedupeNotes, guessCat, cleanText, parseNotes }; // Patch BP — last four exported for tests
