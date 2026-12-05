// Patch BR — 5-line method + notebook salvage. Run: node tests/fivelines.test.js (no API calls)
const { selfCheck, applySheetScript } = require('../server/_scriptWriter.js');
const NB = require('../server/_notebook.js');
let fail = 0; const t = (name, ok) => { if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name); };
// 1. A cut-off extraction (the old 300-token cap) still keeps every complete note.
const cut = '{"add":[{"text":"Brother Sal is a trained architect.","cat":"people"},{"text":"Made custom concrete shower steps for the cottage.","cat":"work"},{"text":"Mom plans to ret';
const p = NB.parseNotes(cut);
t('truncated JSON keeps the complete notes', p && p.add.length === 2 && p.add[0].text === 'Brother Sal is a trained architect.' && p.add[1].cat === 'work');
t('clean JSON still parses', NB.parseNotes('{"add":[],"forget":["x"]}').forget[0] === 'x');
t('garbage gives null', NB.parseNotes('sorry, nothing') === null);
// 2. Plain words: a run-on sentence is flagged.
const beats = { opening: '10 days left. Let me explain.', setup: 'I built showers for my parents.', risk: 'I wanted steps made just for them. 10 days left.', turn: 'No store had my size. So I made them.', payoff: 'Here they are. Smooth as glass.', cta: 'You can make yours too.' };
t('short sentences pass', !selfCheck({ hook: '10 days left.', beats }, 'only 10 days left').some(x => /plain words/.test(x)));
const long = { ...beats, turn: 'No store had the size I needed so I went back to what I already knew from making concrete countertops and built a reverse mold in the opening with melamine strips and silicone.' };
t('run-on sentence flagged', selfCheck({ hook: '10 days left.', beats: long }, 'only 10 days left').some(x => /plain words/.test(x)));
// 3. five_lines carried onto the playbook.
const parsed = {};
applySheetScript(parsed, { hook: '10 days left.', beats, sheet: {}, five_lines: { setup: 'i built showers for my parents.', desire: 'I wanted them handmade.', conflict: 'No store had my size.', change: 'So I made the steps.', result: 'Now they stand on my work.' } });
t('five_lines on the playbook (capital I fixed)', parsed.five_lines && parsed.five_lines.setup === 'I built showers for my parents.' && parsed.five_lines.result);
// 4. Patch BS — a reply with the creator's straight quotes inside a string still parses.
const { parseLooseJSON } = require('../server/_scriptWriter.js');
const bad = `{"hook":"Most people hire out the drywall.","beats":{"turn":"I roll it on. "That's good enough." Done.","cta":"Keep going, "one sheet at a time"."}}`;
let pj = null; try { pj = parseLooseJSON(bad); } catch (e) { console.log(e.message); }
t('inner straight quotes repaired', pj && pj.beats && /good enough/.test(pj.beats.turn) && /one sheet/.test(pj.beats.cta));
let pc = null; try { pc = parseLooseJSON('{"hook":"x","beats":{"turn":"I said “wow” and left.",}}'); } catch (_) {}
t('curly quotes left alone', pc && pc.beats.turn === 'I said “wow” and left.');
// 5. Patch BT — the Ep 5 close stays in order.
const { orderCTA } = require('../server/_scriptWriter.js');
const ep5 = "The next time Mom walks through that door, it won't be studs. It'll be a house. So whatever you're building.. little flaws and all, keep pushing forward. Next up: primer goes on.";
const o5 = orderCTA(ep5);
t('Ep 5 close keeps "It\'ll be a house." next to the door line', /it won't be studs\. It'll be a house\. So whatever you're building\.\. little flaws and all, keep pushing forward\. Next up: primer goes on\.$/.test(o5));
t('a real tagline still moves after the viewer line', orderCTA("Keep showing up. I can do mine, you can do yours. Next up: bathrooms.") === "I can do mine, you can do yours. Keep showing up. Next up: bathrooms.");
// 6. Patch BU — invented dates.
const st = 'June 24th the walls are open. August 20–25 the mud keeps going. August 23 yellow jackets.';
const bd = { ...beats, turn: 'August 22nd. Still mudding. August 23rd. Yellow jackets.' };
t('invented date flagged', selfCheck({ hook: '10 days left.', beats: bd }, st + ' only 10 days left').some(x => /not a date in the story/.test(x)));
const gd = { ...beats, turn: 'August 20th. Still mudding. August 23rd. Yellow jackets. June 24th. Open walls.' };
t('real dates pass', !selfCheck({ hook: '10 days left.', beats: gd }, st + ' only 10 days left').some(x => /not a date/.test(x)));
console.log(fail ? '\n' + fail + ' FAILED' : '\nALL PASS'); process.exit(fail ? 1 : 0);
