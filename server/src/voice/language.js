'use strict';

// Internal language keys: 'hi' | 'en' | 'pa' | 'hinglish'
const LANGS = ['hi', 'en', 'pa', 'hinglish'];

const DEVANAGARI = /[\u0900-\u097F]/g;
const GURMUKHI = /[\u0A00-\u0A7F]/g;
const LATIN = /[a-z]/gi;

// Common romanised Hindi/Punjabi words. Two or more hits in Latin text → Hinglish.
const ROMAN_HINDI = new Set([
  'hai', 'hain', 'hoon', 'hu', 'ho', 'tha', 'thi', 'kya', 'kyu', 'kyun', 'kaise', 'kaisa', 'kitna',
  'kitne', 'kitni', 'kahan', 'kab', 'kaun', 'nahi', 'nahin', 'haan', 'ji', 'acha', 'accha', 'theek',
  'thik', 'karna', 'karo', 'kar', 'karke', 'karenge', 'chahiye', 'bata', 'batao', 'bataiye', 'bolo',
  'boliye', 'mujhe', 'mera', 'meri', 'mere', 'aap', 'aapka', 'aapki', 'hum', 'humko', 'humein', 'tum',
  'woh', 'wo', 'yeh', 'ye', 'toh', 'bhi', 'aur', 'lekin', 'par', 'se', 'ko', 'ka', 'ki', 'ke', 'mein',
  'wala', 'wali', 'wale', 'raha', 'rahi', 'rahe', 'gaya', 'gayi', 'jana', 'jaana', 'chalo', 'bhai',
  'yaar', 'matlab', 'sahi', 'abhi', 'kal', 'parso', 'din', 'raat', 'paise', 'rupay', 'rupaye', 'lakh',
  'hazaar', 'saath', 'liye', 'wahan', 'yahan', 'koi', 'kuch', 'sab', 'bahut', 'thoda', 'zyada',
  // Punjabi (romanised)
  'tusi', 'tuhada', 'sanu', 'kidda', 'ki', 'haige', 'karde', 'ditta', 'jaana', 'chalo', 'veere',
]);

function count(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

/** Detect language from a transcript. Returns one of LANGS. */
function detectFromText(text) {
  const t = String(text || '');
  if (!t.trim()) return null;
  const gur = count(t, GURMUKHI);
  const dev = count(t, DEVANAGARI);
  const lat = count(t, LATIN);
  if (gur > 0 && gur >= dev) return 'pa';
  if (dev > 0) return lat > dev * 0.4 ? 'hinglish' : 'hi';
  const words = t.toLowerCase().match(/[a-z]+/g) || [];
  const hits = words.filter((w) => ROMAN_HINDI.has(w)).length;
  if (hits >= 2 || (words.length <= 3 && hits >= 1)) return 'hinglish';
  return 'en';
}

/** Map a Sarvam STT language tag (e.g. "hi-IN") plus transcript to an internal key. */
function resolve(sttLanguage, text) {
  const fromText = detectFromText(text);
  const tag = String(sttLanguage || '').toLowerCase();
  if (tag.startsWith('pa')) return 'pa';
  if (tag.startsWith('hi')) return fromText === 'hinglish' ? 'hinglish' : 'hi';
  if (tag.startsWith('en')) return fromText === 'hinglish' ? 'hinglish' : 'en';
  return fromText || 'hi';
}

/** Sarvam TTS language_code for an internal key. */
function ttsLanguageCode(lang) {
  switch (lang) {
    case 'en': return 'en-IN';
    case 'pa': return 'pa-IN';
    case 'hinglish': return 'hi-IN';
    default: return 'hi-IN';
  }
}

/** Pick the configured voice for a language from an agent row. */
function voiceFor(agent, lang) {
  switch (lang) {
    case 'en': return agent.voice_en;
    case 'pa': return agent.voice_pa;
    case 'hinglish': return agent.voice_hinglish;
    default: return agent.voice_hi;
  }
}

/** Language the caller should be greeted in, before they speak. */
function initialLanguage(agent) {
  return LANGS.includes(agent.language_mode) ? agent.language_mode : 'hinglish';
}

const LABEL = { hi: 'Hindi', en: 'English', pa: 'Punjabi', hinglish: 'Hinglish' };
const label = (lang) => LABEL[lang] || lang;

module.exports = { LANGS, detectFromText, resolve, ttsLanguageCode, voiceFor, initialLanguage, label };
