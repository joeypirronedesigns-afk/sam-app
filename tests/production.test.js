// Patch BP — production mode (FOOTAGE PACK / SLOT MAP) is routed to its own prompt; normal chat is unchanged.
// Mocked, no API calls. Run: node tests/production.test.js
const Module = require('module'); const ol = Module._load;
Module._load = function (r, ...a) { try { return ol.call(this, r, ...a); } catch (e) { return new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : (() => Promise.resolve(null))), apply: () => Promise.resolve(null) }); } };
process.env.ANTHROPIC_API_KEY = 'test';
let calls = [];
global.fetch = async (url, opt) => { const b = JSON.parse(opt.body || '{}'); calls.push(b); return { ok: true, json: async () => ({ content: [{ text: 'STORY PLAN\n1. ARC — test' }] }), text: async () => '' }; };
const handler = require('../server/sam.js');
async function run(messages, extra) {
  calls = []; const out = [];
  const res = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(j) { out.push(JSON.stringify({ result: j })); return this; }, write(s) { out.push(s); }, end() {}, flushHeaders() {} };
  const req = { method: 'POST', headers: { cookie: '' }, body: Object.assign({ mode: 'chat', messages, userId: 'dev-test', systemPrompt: 'You are SAM, editorial director.' }, extra || {}) };
  await handler(req, res).catch(e => console.log('threw', e.message));
  const last = out.map(s => { try { return JSON.parse(String(s).replace(/^data: /, '')); } catch (_) { return null; } }).filter(x => x && (x.result || x.error)).pop() || {};
  return { result: last.result || {}, calls: calls.slice() };
}
let fail = 0; const check = (n, ok) => { if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n); };
(async () => {
  const fp = await run([{ role: 'user', content: 'FOOTAGE PACK — Episode 8\nK1: "When I say we, I mean me."\nS50: shower drain close-up' }]);
  const pc = fp.calls.find(c => /PRODUCTION MODE/.test(c.system || ''));
  check('FOOTAGE PACK uses the production prompt', !!pc);
  check('…on Sonnet with room for a full plan', pc && pc.model === 'claude-sonnet-4-6' && pc.max_tokens >= 4000);
  check('…and not the editorial-director prompt', pc && !/editorial director/.test(pc.system));
  check('…with the self-check (word budget + keeper overlap)', pc && /SELF-CHECK/.test(pc.system) && /Word budget/.test(pc.system) && /Keeper overlap/.test(pc.system));
  check('…with no notebook extraction call', !fp.calls.some(c => /keep a notebook/.test(c.system || '')));
  check('…and returns the plan as the reply', /STORY PLAN/.test(fp.result.reply || '') && fp.result.production === 'FOOTAGE PACK');
  const sm = await run([{ role: 'user', content: 'FOOTAGE PACK x' }, { role: 'assistant', content: 'STORY PLAN\nVO 1 (target 22 s): old words' }, { role: 'user', content: 'slot map\nVO 1: 20 s' }]);
  const sc = sm.calls.find(c => /PRODUCTION MODE/.test(c.system || ''));
  check('SLOT MAP (any case) uses the production prompt', !!sc);
  check('…and carries the previous STORY PLAN', sc && /PREVIOUS STORY PLAN:[\s\S]*old words[\s\S]*slot map/.test(sc.messages[0].content));
  const ch = await run([{ role: 'user', content: 'hey SAM, what should I film tomorrow?' }]);
  const cc = ch.calls.find(c => /editorial director/.test(c.system || ''));
  check('normal chat still uses the editorial-director prompt on Haiku', cc && cc.model === 'claude-haiku-4-5-20251001');
  check('normal chat never sees the production prompt', !ch.calls.some(c => /PRODUCTION MODE/.test(c.system || '')));
  const mid = await run([{ role: 'user', content: 'Can you explain what a FOOTAGE PACK is?' }]);
  check('"FOOTAGE PACK" mid-sentence does not trigger production mode', !mid.calls.some(c => /PRODUCTION MODE/.test(c.system || '')));
  console.log(fail ? `\n${fail} FAILED` : '\nALL PASS'); process.exit(fail ? 1 : 0);
})();
