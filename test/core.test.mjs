import fs from 'fs';
import zlib from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// scratch dir for written outputs (works on Windows, Linux, macOS); removed when the test exits
const tmp = fs.mkdtempSync(join(tmpdir(), 'bottobook-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const core = html.split('/*CORE-START*/')[1].split('/*CORE-END*/')[0];
const CORE = new Function(core + '; return CORE;')();
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };

// 1. official-style export: array, no roles, all chats mixed
const sample = JSON.parse(html.split('<script id="sample" type="application/json">')[1].split('</script>')[0]);
let p = CORE.parseExport([{ name: 'message.json', text: JSON.stringify(sample) }]);
assert(p.chats.length === 2, '2 chats from sample');
assert(p.chats[0].messages.length === 7 && p.chats[0].offset === 0, 'lighthouse 7 msgs, offset 0');
assert(CORE.roleAt(p.chats[0], 0) === 'char' && CORE.roleAt(p.chats[0], 1) === 'user', 'alternation');
// shuffled order sorted by time
const sh = [...sample].reverse();
p = CORE.parseExport([{ name: 'message.json', text: JSON.stringify(sh) }]);
assert(p.chats[0].messages[0].text.startsWith('*The lamp room'), 'sorted by time');
// JSON lines
p = CORE.parseExport([{ name: 'message.jsonl', text: sample.map(x => JSON.stringify(x)).join('\n') }]);
assert(p.chats.length === 2, 'jsonl');
// wrapped in object
p = CORE.parseExport([{ name: 'message.json', text: JSON.stringify({ messages: sample }) }, { name: 'user.json', text: JSON.stringify({ first_name: 'Alex', email: 'a@b.c', date_joined: '2023-01-01' }) }, { name: 'character.json', text: JSON.stringify([{ name: 'Wren', greeting: 'Hi', definition: 'x', external_id: 'abc' }]) }]);
assert(p.userName === 'Alex' && p.characters.includes('Wren'), 'user + characters');
// offset guess when first message is the user's (user wrote first; character replies fast)
const t0 = Date.parse('2026-01-01T10:00:00Z');
const msgs = []; let t = t0;
for (let i = 0; i < 20; i++) { t += (i % 2 === 0 ? 60000 + i * 1000 : 4000); msgs.push({ chat_id: 'x', raw_content: 'm' + i, create_time: new Date(t).toISOString().replace('T', ' ').replace('Z', '000+00:00') }); }
p = CORE.parseExport([{ name: 'm.json', text: JSON.stringify(msgs) }]);
assert(p.chats[0].offset === 1, 'guess offset 1 when user speaks first');
// timeOf formats
assert(CORE.timeOf('2026-11-01 09:00:00.123456+00:00') === Date.parse('2026-11-01T09:00:00.123Z'), 'microsecond time');
assert(CORE.timeOf('2026-11-01 09:00:00') === Date.parse('2026-11-01T09:00:00Z'), 'no-zone time as UTC');
assert(CORE.timeOf(1730451600) === 1730451600000, 'unix seconds');
// SillyTavern / CAI Tools Tavern JSONL with roles
const st = [{ user_name: 'Me', character_name: 'Nova', create_date: '2024-1-1' }, { name: 'Nova', is_user: false, mes: 'Hello traveller', send_date: '2024-1-1 @10h 00m 00s 000ms' }, { name: 'Me', is_user: true, mes: 'Hi!', send_date: '2024-1-1 @10h 01m 00s 000ms' }];
p = CORE.parseExport([{ name: 'nova.jsonl', text: st.map(x => JSON.stringify(x)).join('\n') }]);
assert(p.chats.length === 1 && p.chats[0].known && p.chats[0].charName === 'Nova' && p.chats[0].userName === 'Me', 'sillytavern roles + names');
assert(CORE.roleAt(p.chats[0], 1) === 'user', 'known role used');
// conversations shape
p = CORE.parseExport([{ name: 'c.json', text: JSON.stringify({ conversations: [{ id: 'a', character_name: 'Quill', messages: [{ author: { name: 'Quill', is_human: false }, text: 'Morning', created_at: '2026-10-20T08:00:00Z' }, { author: { name: 'Sam', is_human: true }, text: 'Hi', created_at: '2026-10-20T08:01:00Z' }] }] }) }]);
assert(p.chats.length === 1 && p.chats[0].charName === 'Quill' && p.chats[0].known, 'conversations shape');
// markdown
const md = CORE.mdParas('*waves* hello **there** <b>x</b>\nline2\n\npara 2 2*3*4');
assert(md[0] === '<em>waves</em> hello <strong>there</strong> &lt;b&gt;x&lt;/b&gt;<br/>line2' && md[1] === 'para 2 2*3*4', 'markdown ' + JSON.stringify(md));
// EPUB
p = CORE.parseExport([{ name: 'message.json', text: JSON.stringify(sample) }]);
p.chats[0].charName = 'Wren';
const big = { ...p.chats[1], messages: Array.from({ length: 800 }, (_, i) => ({ text: 'Message ' + i + ' 😀 中文 <&>', role: '', name: '', at: t0 + i * 3600e3 })) };
const epub = CORE.buildEpub({ title: 'Test & Book', author: 'Sam', lang: 'en', cover: null, chats: [p.chats[0], big], opt: { times: true, days: true, lang: 'en', defUser: 'Sam' } });
fs.writeFileSync(join(tmp, 'test.epub'), epub);
assert(epub.length > 1000, 'epub built ' + epub.length);
const pr = CORE.printHtml({ title: 'T', chats: p.chats, opt: { days: true, defUser: 'Sam' }, size: 'paperback' });
fs.writeFileSync(join(tmp, 'print.html'), pr);
fs.writeFileSync(join(tmp, 'read.html'), CORE.readHtml({ title: 'T', chats: p.chats, opt: { days: true, defUser: 'Sam' } }));
assert(pr.includes('Conversations with Character') || pr.includes('Conversations with'), 'print html');
console.log(CORE.txtOf(p.chats[0], 'Sam').slice(0, 300));

// SillyTavern native .jsonl: header line + one message per line, roles follow the swap/offset, names from the chat
{
  const p2 = CORE.parseExport([{ name: 'message.json', text: JSON.stringify(sample) }]);
  const c = { ...p2.chats[0], charName: 'Wren', userName: 'Sam' };
  const out = CORE.stOf(c, '');
  const L = out.trim().split('\n').map(l => JSON.parse(l));
  assert(!out.startsWith('﻿') && out.endsWith('\n'), 'st: no BOM, trailing newline');
  assert(L[0].chat_metadata && L[0].user_name === 'unused' && L[0].character_name === 'unused' && !('mes' in L[0]), 'st: header line');
  assert(L.length === c.messages.length + 1, 'st: one line per message');
  assert(L[1].name === 'Wren' && L[1].is_user === false && L[2].name === 'Sam' && L[2].is_user === true, 'st: names and is_user');
  assert(L.slice(1).every(m => m.is_system === false && typeof m.mes === 'string' && m.extra && /^\d{4}-\d\d-\d\dT.*Z$/.test(m.send_date)), 'st: fields + ISO dates');
  assert(L[1].send_date === '2026-10-03T19:02:11.204Z', 'st: keeps original time');
  const sw = { ...c, offset: (c.offset + 1) % 2 };
  const L2 = CORE.stOf(sw, '').trim().split('\n').map(l => JSON.parse(l));
  assert(L2[1].is_user === true && L2[1].name === 'Sam', 'st: swap flips sides');
  // round trip through our own importer
  const back = CORE.parseExport([{ name: 'x.jsonl', text: out }]);
  assert(back.chats.length === 1 && back.chats[0].messages.length === c.messages.length && back.chats[0].messages[0].text === c.messages[0].text, 'st: round trip');
  assert(back.chats[0].charName !== 'unused' && back.chats[0].userName !== 'unused', 'st: header "unused" is not a name');
  assert(CORE.stName(c, '') === 'Wren - Oct 3, 2026 – Oct 4, 2026', 'st: file name = character + dates');
  const z = CORE.zip([{ name: 'a.jsonl', data: out }, { name: 'b.jsonl', data: out }]);
  assert(z[0] === 0x50 && z[1] === 0x4b, 'st: zip bytes');
}

// Character cards: character.json -> Character Card V2 (.json), and PNG cards (tEXt chunk "chara" = the card JSON, UTF-8, as base64)
{
  const NOTE = 'Exported from a Character.AI data export with BotToBook';
  const KEYS = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'alternate_greetings', 'tags', 'creator', 'character_version', 'extensions'];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const def = '{{char}} is patient and dry.\n{{user}}: Why does the light still turn?\n{{char}}: Because somebody might come. 灯塔 😀 "quoted" \\ <b>';
  const chars = [
    // every field we read, plus fields we don't know (ignored, no error)
    { external_id: 'c1', name: 'Wren', title: 'Lighthouse keeper', greeting: '*The lamp room hums.* You made it, {{user}}.', description: 'Keeper of the north light.', definition: def, visibility: 'PRIVATE', num_interactions: 42, nested: { a: [1, 2] } },
    { name: 'Professor Bramble', greeting: 'Good morning!' },                                            // greeting only
    { title: 'Nova', tagline: 'A star guide', definition: 'Only a definition.' },                        // no name: the title is the name
    { participant__name: 'Echo', description: 'Just a description.', greeting: 42, definition: null },   // wrong types read as empty
    { name: 'No card fields', external_id: 'c5' },                                                       // not a character: skipped
  ];
  const files = [{ name: 'message.json', text: JSON.stringify(sample) }, { name: 'character.json', text: JSON.stringify(chars) },
    { name: 'user.json', text: JSON.stringify({ name: 'Alex', description: 'my bio', first_name: 'Alex', email: 'a@b.c' }) }];
  const pc = CORE.parseExport(files);
  const cards = pc.cards;
  assert(pc.chats.length === 2 && pc.userName === 'Alex', 'card: chats and user are read as before');
  assert(Array.isArray(cards) && same(cards.map(c => c.data.name), ['Wren', 'Professor Bramble', 'Nova', 'Echo']), 'card: one per character, user profile and nameless entries skipped ' + JSON.stringify((cards || []).map(c => c.data.name)));
  assert(cards.every(c => c.spec === 'chara_card_v2' && c.spec_version === '2.0' && same(Object.keys(c), ['spec', 'spec_version', 'data']) && same(Object.keys(c.data), KEYS)), 'card: V2 shape and field list');
  assert(cards.every(c => KEYS.every(k => k === 'alternate_greetings' || k === 'tags' ? Array.isArray(c.data[k]) : k === 'extensions' ? same(c.data[k], {}) : typeof c.data[k] === 'string')), 'card: field types');
  assert(cards.every(c => same(c.data.tags, ['Character.AI']) && same(c.data.alternate_greetings, []) && c.data.personality === '' && c.data.mes_example === '' && c.data.system_prompt === ''), 'card: tags, empty fields');
  const [wren, bramble, nova, echo] = cards;
  assert(wren.data.first_mes === '*The lamp room hums.* You made it, {{user}}.', 'card: first_mes = greeting, {{user}} kept');
  assert(wren.data.description === 'Keeper of the north light.\n\n' + def, 'card: description, blank line, definition; {{char}} kept');
  assert(wren.data.creator_notes === 'Lighthouse keeper\n\n' + NOTE, 'card: creator_notes = title + source line');
  assert(bramble.data.first_mes === 'Good morning!' && bramble.data.description === '' && bramble.data.creator_notes === NOTE, 'card: missing fields stay empty');
  assert(nova.data.name === 'Nova' && nova.data.description === 'Only a definition.' && nova.data.first_mes === '' && nova.data.creator_notes === 'A star guide\n\n' + NOTE, 'card: title used as name is not repeated in the notes; tagline is');
  assert(echo.data.name === 'Echo' && echo.data.description === 'Just a description.' && echo.data.first_mes === '', 'card: wrong field types read as empty');
  assert(same(CORE.cardOf({ name: 'Twin', description: 'Same text', definition: 'Same text' }).data.description, 'Same text'), 'card: identical description and definition appear once');
  assert(same(CORE.parseExport([{ name: 'message.json', text: JSON.stringify(sample) }]).cards, []), 'card: no character.json -> no cards');
  assert(CORE.parseExport([...files, files[1]]).cards.length === 4, 'card: the same character twice gives one card');
  const only = CORE.parseExport([{ name: 'character.json', text: JSON.stringify({ characters: chars }) }]);
  assert(only.chats.length === 0 && only.cards.length === 4, 'card: character.json alone (wrapped in an object) still gives cards');
  // .json card
  const jtxt = CORE.cardJson(wren);
  assert(same(JSON.parse(jtxt), wren) && !jtxt.startsWith('﻿'), 'card: .json parses back to the same card');

  // CRC-32 against known vectors
  const enc = s => new TextEncoder().encode(s);
  assert(CORE.crc32(enc('IEND')) === 0xAE426082, 'png: CRC32("IEND") = AE426082');
  assert(CORE.crc32(enc('123456789')) === 0xCBF43926, 'png: CRC32("123456789") = CBF43926');
  assert(Buffer.from(CORE.pngChunk('IEND', new Uint8Array(0))).toString('hex') === '0000000049454e44ae426082', 'png: IEND chunk bytes');
  // base64
  assert(CORE.b64(enc('')) === '' && CORE.b64(enc('f')) === 'Zg==' && CORE.b64(enc('fo')) === 'Zm8=' && CORE.b64(enc('foobar')) === 'Zm9vYmFy', 'png: base64 vectors');
  const rnd = Uint8Array.from({ length: 1001 }, (_, i) => (i * 7919 + 13) % 256);
  assert(CORE.b64(rnd) === Buffer.from(rnd).toString('base64') && same([...CORE.unb64(CORE.b64(rnd))], [...rnd]), 'png: base64 matches Node and decodes back');

  // A small real PNG, built here with an independent bitwise CRC (no table) so CORE's own CRC isn't checking itself.
  const crcRef = b => { let c = 0xFFFFFFFF; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; } return (c ^ 0xFFFFFFFF) >>> 0; };
  const mk = (type, data) => { const o = Buffer.alloc(12 + data.length); o.writeUInt32BE(data.length, 0); o.write(type, 4, 'latin1'); Buffer.from(data).copy(o, 8); o.writeUInt32BE(crcRef(o.subarray(4, 8 + data.length)), 8 + data.length); return o; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const pixels = Buffer.from([0, 59, 35, 80, 242, 179, 61, 0, 242, 179, 61, 59, 35, 80]);
  const base = new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), mk('IHDR', ihdr), mk('IDAT', zlib.deflateSync(pixels)), mk('IEND', Buffer.alloc(0))]));
  const walk = b => { const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), out = []; let q = 8; while (q + 12 <= b.length) { const len = dv.getUint32(q); out.push({ type: Buffer.from(b.subarray(q + 4, q + 8)).toString('latin1'), data: b.subarray(q + 8, q + 8 + len), crcOk: dv.getUint32(q + 8 + len) === crcRef(b.subarray(q + 4, q + 8 + len)), end: q + 12 + len }); q += 12 + len; } return out; };
  const checkPng = (src, card, label) => {
    const json = JSON.stringify(card), out = CORE.cardPng(src, card), before = walk(src), after = walk(out);
    assert(out instanceof Uint8Array && same([...out.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]), label + ': still a PNG');
    assert(after.length === before.length + 1 && after[after.length - 1].end === out.length && after.every(c => c.crcOk), label + ': one more chunk, every CRC correct, nothing after IEND');
    assert(same(after.map(c => c.type), [...before.slice(0, -1).map(c => c.type), 'tEXt', 'IEND']), label + ': tEXt sits right before IEND ' + after.map(c => c.type).join(','));
    assert(before.slice(0, -1).every((c, i) => Buffer.from(c.data).equals(Buffer.from(after[i].data))), label + ': image chunks untouched');
    const t = after[after.length - 2].data, z = t.indexOf(0);
    assert(Buffer.from(t.subarray(0, z)).toString('latin1') === 'chara', label + ': keyword is chara');
    assert(Buffer.from(Buffer.from(t.subarray(z + 1)).toString('latin1'), 'base64').toString('utf8') === json, label + ': chunk text is base64 of the UTF-8 JSON (decoded with Node)');
    assert(CORE.pngCard(out) === json && same(JSON.parse(CORE.pngCard(out)), JSON.parse(CORE.cardJson(card))), label + ': our reader gets the identical JSON back');
    assert(out.length === src.length + 12 + 6 + CORE.b64(enc(json)).length, label + ': size = image + chunk');
    return out;
  };
  for (const c of cards) checkPng(base, c, 'png card ' + c.data.name);
  const once = CORE.cardPng(base, wren);
  const twice = CORE.cardPng(once, bramble);
  assert(walk(twice).filter(c => c.type === 'tEXt').length === 1 && same(JSON.parse(CORE.pngCard(twice)), bramble), 'png: writing a card again replaces the old one');
  const other = CORE.pngAddText(base, 'Software', 'BotToBook');
  assert(CORE.pngText(other, 'Software') === 'BotToBook' && CORE.pngText(other, 'chara') === null && CORE.pngCard(base) === null, 'png: other text chunks are read by keyword; no chara -> null');
  assert(CORE.pngCard(CORE.cardPng(other, wren)) === JSON.stringify(wren) && CORE.pngText(CORE.cardPng(other, wren), 'Software') === 'BotToBook', 'png: other text chunks are kept');
  let threw = false; try { CORE.cardPng(enc('this is not a png file at all'), wren); } catch (e) { threw = true; }
  assert(threw, 'png: not a PNG -> throws');
  // a PNG from a real encoder (the site icon), with whatever chunks it has
  const icon = new Uint8Array(fs.readFileSync(new URL('../public/icon-512.png', import.meta.url)));
  assert(walk(icon).every(c => c.crcOk), 'png: site icon CRCs verify with the reference CRC');
  checkPng(icon, wren, 'png card on site icon');
  // Pro ZIP of cards
  const cz = CORE.zip(cards.map(c => ({ name: c.data.name + '.png', data: CORE.cardPng(base, c) })));
  assert(cz[0] === 0x50 && cz[1] === 0x4b && cz.length > cards.length * base.length, 'card: zip of PNG cards');
  // the sample characters on the page
  const sc = CORE.parseExport([{ name: 'sample/character.json', text: html.split('<script id="sampleChars" type="application/json">')[1].split('</script>')[0] }]).cards;
  assert(same(sc.map(c => c.data.name), ['Wren', 'Professor Bramble']) && sc[0].data.first_mes === sample[0].raw_content && sc[1].data.first_mes === sample[7].raw_content, 'card: sample characters match the sample chats');
}

// The page's interface code can't run in Node, but the whole script must at least parse, and the card controls must be wired up.
{
  const js = '{' + html.slice(html.indexOf('/*CORE-START*/'), html.lastIndexOf('</script>'));
  let err = ''; try { new Function(js); } catch (e) { err = String(e); }
  assert(!err, 'page script parses ' + err);
  assert(['id="mkCard"', 'id="cardPick"', 'id="cardRow"', '$("mkCard").addEventListener'].every(s => html.includes(s)), 'page: character card button, list and click handler exist');
}
