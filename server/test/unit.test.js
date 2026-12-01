'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { toE164, isValidE164, pretty } = require('../src/utils/phone');
const lang = require('../src/voice/language');
const SentenceChunker = require('../src/voice/chunker');
const AudioPacer = require('../src/voice/pacer');
const prompts = require('../src/voice/prompts');
const { stripWavHeader } = require('../src/voice/tts');
const { tokenize } = require('../src/voice/knowledge');

test('phone numbers normalise to E.164', () => {
  assert.equal(toE164('09876543210'), '+919876543210');
  assert.equal(toE164('9876543210'), '+919876543210');
  assert.equal(toE164('+91 98765 43210'), '+919876543210');
  assert.equal(toE164('0804 712 3456'), '+918047123456');
  assert.equal(toE164(''), '');
  assert.ok(isValidE164('+919876543210'));
  assert.ok(!isValidE164('98765'));
  assert.equal(pretty('+919876543210'), '+91 98765 43210');
});

test('language detection covers hi, en, pa and hinglish', () => {
  assert.equal(lang.detectFromText('मुझे गोवा का पैकेज चाहिए'), 'hi');
  assert.equal(lang.detectFromText('I want a package for Goa next month'), 'en');
  assert.equal(lang.detectFromText('ਮੈਨੂੰ ਗੋਆ ਦਾ ਪੈਕੇਜ ਚਾਹੀਦਾ ਹੈ'), 'pa');
  assert.equal(lang.detectFromText('mujhe Goa ka package chahiye kitne ka hai'), 'hinglish');
  assert.equal(lang.detectFromText('Goa package ka price kya hai ji'), 'hinglish');
  assert.equal(lang.detectFromText(''), null);
});

test('stt language tag plus text resolves the reply language', () => {
  assert.equal(lang.resolve('hi-IN', 'मुझे जानकारी चाहिए'), 'hi');
  assert.equal(lang.resolve('hi-IN', 'package kitne ka hai bhai'), 'hinglish');
  assert.equal(lang.resolve('en-IN', 'what is the price'), 'en');
  assert.equal(lang.resolve('pa-IN', 'ਕੀਮਤ ਕੀ ਹੈ'), 'pa');
  assert.equal(lang.resolve(null, 'tell me about Kerala'), 'en');
});

test('voice selection follows the agent configuration', () => {
  const agent = {
    voice_hi: 'ritu_hi_customer',
    voice_en: 'simran_en_customer',
    voice_pa: 'anand_pa_customer',
    voice_hinglish: 'simran_enhi_customer',
    language_mode: 'auto',
  };
  assert.equal(lang.voiceFor(agent, 'pa'), 'anand_pa_customer');
  assert.equal(lang.voiceFor(agent, 'hinglish'), 'simran_enhi_customer');
  assert.equal(lang.ttsLanguageCode('hinglish'), 'hi-IN');
  assert.equal(lang.initialLanguage(agent), 'hinglish');
  assert.equal(lang.initialLanguage({ ...agent, language_mode: 'pa' }), 'pa');
});

test('chunker emits speakable segments and hides control tags', () => {
  const out = [];
  const c = new SentenceChunker((s) => out.push(s));
  for (const t of ['Goa package ', 'four din ka hai. ', 'Price twelve thousand ', 'nine ninety nine hai. ', '[END_CALL]']) {
    c.push(t);
  }
  c.flush();
  assert.equal(out.length, 2);
  assert.equal(out[0], 'Goa package four din ka hai.');
  assert.ok(!out.join(' ').includes('END_CALL'));
});

test('chunker keeps decimals intact and breaks very long clauses', () => {
  const out = [];
  const c = new SentenceChunker((s) => out.push(s));
  c.push('The total is 12.5 thousand rupees per person including hotel and breakfast');
  c.flush();
  assert.ok(out.join(' ').includes('12.5'));

  const long = [];
  const c2 = new SentenceChunker((s) => long.push(s));
  c2.push('hum aapko Goa Manali Shimla Kerala aur Rajasthan sab packages bata sakte hain, ');
  c2.push('aur hotel transport sab included hai');
  c2.flush();
  assert.ok(long.length >= 2);
});

test('prompt tags are detected and stripped', () => {
  assert.deepEqual(prompts.detectTags('Sure, connecting you. [TRANSFER]'), { transfer: true, end: false });
  assert.deepEqual(prompts.detectTags('Bye! [END_CALL]'), { transfer: false, end: true });
  assert.equal(prompts.stripTags('Bye! [END_CALL]'), 'Bye!');
});

test('system prompt carries language, data and caller number', () => {
  const agent = {
    name: 'Swan Assistant', company_name: 'Swan Travels', escalation_number: '+919876543210',
    instructions: 'Never give discounts.', business_hours: '10am-7pm', knowledge: '',
  };
  const p = prompts.systemPrompt({
    agent, language: 'hinglish', context: 'CATALOG: Goa 12999',
    callerNumber: '+919812345678', nowIst: '1/12/2026, 1:00:00 pm',
  });
  assert.ok(p.includes('Hinglish'));
  assert.ok(p.includes('Goa 12999'));
  assert.ok(p.includes('+919812345678'));
  assert.ok(p.includes('[TRANSFER]'));
  assert.ok(p.includes('Never give discounts.'));
});

test('fixed phrases exist for every language', () => {
  for (const key of ['stillThere', 'goodbye', 'transfer', 'trouble', 'tooLong']) {
    for (const l of lang.LANGS) {
      assert.ok(prompts.phrase(key, l), `${key}/${l} missing`);
    }
  }
});

test('knowledge tokeniser maps spoken words to catalog terms', () => {
  const t = tokenize('गोवा का कितने का package hai');
  assert.ok(t.includes('goa'));
  assert.ok(t.includes('price'));
  assert.ok(t.includes('package'));
  assert.ok(!t.includes('ka'));
});

test('wav header is stripped from pcm audio', () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.write('WAVE', 8, 'ascii');
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  assert.deepEqual(stripWavHeader(Buffer.concat([header, pcm])), pcm);
  assert.deepEqual(stripWavHeader(pcm), pcm);
});

test('pacer sends 320-byte aligned frames and clears on barge-in', async () => {
  const sent = [];
  const pacer = new AudioPacer({ sampleRate: 8000, send: (f) => sent.push(f) });
  pacer.write(Buffer.alloc(3205)); // 3200 usable + 5 byte remainder
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 3200);
  assert.ok(pacer.speaking);

  pacer.write(Buffer.alloc(6400));
  const before = sent.length;
  assert.ok(pacer.clear());
  pacer.write(Buffer.alloc(3200));
  assert.ok(sent.length >= before);
  for (const frame of sent) assert.equal(frame.length % 320, 0);
  pacer.stop();
});

test('pacer paces audio rather than bursting it', () => {
  const sent = [];
  const pacer = new AudioPacer({ sampleRate: 8000, send: (f) => sent.push(f) });
  pacer.write(Buffer.alloc(16000 * 2)); // 2 seconds of audio at 8 kHz
  // Only the lead window should go out immediately, not all 10 frames.
  assert.ok(sent.length <= 3, `sent ${sent.length} frames immediately`);
  pacer.stop();
});
