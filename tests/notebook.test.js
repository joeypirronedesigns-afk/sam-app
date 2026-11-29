// Patch BP — notebook near-duplicates, word-boundary trimming, and category guesses. Run: node tests/notebook.test.js
const NB = require('../server/_notebook.js');
let fail = 0; const check = (name, ok) => { if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name); };
const n = (text, src = 'story') => ({ id: Math.random().toString(36).slice(2), text, src, cat: 'other' });
// Real entries from Joey's notebook (Nov 27–28 2026)
const notes = [
  n("Parents' primary residence is in Florida."),
  n("Creator's parents' primary residence is in Florida."),
  n("Creator is working on 'from Studs to Sanctuary' series—renovating a cottage into a sanctuary for his parents as a promised project started 450 days ago.", 'you'),
  n("Creator is working on 'Stud Sanctuary' series—renovating a cottage into a sanctuary for his parents as a promised project started 450 days ago."),
  n("Planning to relocate to Florida with Amanda and Penny before Christmas 2026 to be with family."),
  n("Creator plans to relocate to Florida with Amanda and Penny before Christmas 2026 to be with family."),
  n("Creator is creating custom microcrete shower walls for the cottage sanctuary renovation."),
  n("Creator has completed the custom microcrete shower walls for the cottage sanctuary."),
  n("My wifes name is Amanda", 'you'),
  n("My dog's name is Penny (8 year old Goldendoodle)", 'you'),
  n("I have a twin brother", 'you'),
  n("Creator's plumber is named Jason."),
];
const out = NB.dedupeNotes(notes);
check('Florida residence collapses to one', out.filter(x => /primary residence/.test(x.text)).length === 1);
check('series line collapses to one, keeping the creator\'s own ("from Studs to Sanctuary")', out.filter(x => /series/.test(x.text)).length === 1 && out.find(x => /series/.test(x.text)).src === 'you');
check('relocation collapses to one', out.filter(x => /relocate/.test(x.text)).length === 1);
check('"creating" vs "completed" microcrete stays two (a real status change)', out.filter(x => /microcrete/.test(x.text)).length === 2);
check('unrelated facts untouched (wife, dog, twin, plumber)', ['Amanda', 'Penny', 'twin', 'Jason'].every(w => out.some(x => x.text.includes(w))));
check('9 notes left from 12 (3 duplicates removed)', out.length === 9);
check('furniture-for-parents line sorts to work, not people', NB.guessCat('The cottage sanctuary still needs furniture, microwaves, TVs, couches, beds, and decorative items to feel like a complete home for his parents.') === 'work');
check('wife line still sorts to people', NB.guessCat("My wifes name is Amanda") === 'people');
check('dog line still sorts to pets', NB.guessCat("My dog's name is Penny") === 'pets');
const long = 'Remaining tasks before Christmas delivery: finish all bathrooms, complete lighting/switches/outlets throughout house, cut/paint/install downstairs baseboards, have Jason install sinks/toilets/shower fixtures, run the gas line to the stove, then furniture, beds, couches and TVs so it feels like a home for them.';
check('a 300-char note is kept whole', NB.cleanText(long) === long);
const huge = long + ' ' + long;
const t = NB.cleanText(huge);
const body = t.slice(0, -1);
check('an over-long note ends at a whole word with an ellipsis', t.length <= 320 && t.endsWith('…') && huge.startsWith(body) && /[\s,;:—-]/.test(huge.charAt(body.length)));
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS'); process.exit(fail ? 1 : 0);
