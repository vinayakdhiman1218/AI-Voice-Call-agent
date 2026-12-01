'use strict';
const { label } = require('./language');

// Control tags the model may append. They are stripped before speech.
const TAGS = { transfer: '[TRANSFER]', end: '[END_CALL]' };
const TAG_RE = /\[(TRANSFER|END_CALL)\]/g;

const PHRASES = {
  stillThere: {
    hi: 'क्या आप लाइन पर हैं? मैं आपकी क्या मदद कर सकती हूँ?',
    en: 'Are you still there? How can I help you?',
    pa: 'ਕੀ ਤੁਸੀਂ ਲਾਈਨ ਤੇ ਹੋ? ਮੈਂ ਤੁਹਾਡੀ ਕੀ ਮਦਦ ਕਰ ਸਕਦੀ ਹਾਂ?',
    hinglish: 'Kya aap line par hain? Main aapki kya madad kar sakti hoon?',
  },
  goodbye: {
    hi: 'कॉल करने के लिए धन्यवाद। आपका दिन शुभ हो!',
    en: 'Thank you for calling. Have a great day!',
    pa: 'ਕਾਲ ਕਰਨ ਲਈ ਧੰਨਵਾਦ। ਤੁਹਾਡਾ ਦਿਨ ਵਧੀਆ ਹੋਵੇ!',
    hinglish: 'Call karne ke liye thank you. Aapka din accha ho!',
  },
  transfer: {
    hi: 'ज़रूर, मैं आपको हमारी टीम से जोड़ रही हूँ। कृपया लाइन पर बने रहें।',
    en: "Sure, I'm connecting you to our team now. Please stay on the line.",
    pa: 'ਜ਼ਰੂਰ, ਮੈਂ ਤੁਹਾਨੂੰ ਸਾਡੀ ਟੀਮ ਨਾਲ ਜੋੜ ਰਹੀ ਹਾਂ। ਕਿਰਪਾ ਕਰਕੇ ਲਾਈਨ ਤੇ ਰਹੋ।',
    hinglish: 'Bilkul, main aapko hamari team se connect kar rahi hoon. Please line par rahiye.',
  },
  trouble: {
    hi: 'माफ़ कीजिए, अभी थोड़ी तकनीकी दिक्कत है। हमारी टीम आपको जल्द ही कॉल बैक करेगी।',
    en: "Sorry, I'm having a technical issue right now. Our team will call you back shortly.",
    pa: 'ਮਾਫ਼ ਕਰਨਾ, ਹੁਣੇ ਥੋੜ੍ਹੀ ਤਕਨੀਕੀ ਦਿੱਕਤ ਹੈ। ਸਾਡੀ ਟੀਮ ਤੁਹਾਨੂੰ ਜਲਦੀ ਕਾਲ ਬੈਕ ਕਰੇਗੀ।',
    hinglish: 'Sorry, abhi thodi technical problem hai. Hamari team aapko jaldi call back karegi.',
  },
  tooLong: {
    hi: 'हमारी बात काफ़ी लंबी हो गई है। मैं आपकी जानकारी टीम को दे रही हूँ, वो आपसे संपर्क करेंगे। धन्यवाद!',
    en: "We've covered a lot. I'll pass your details to our team and they'll get in touch. Thank you!",
    pa: 'ਸਾਡੀ ਗੱਲ ਕਾਫ਼ੀ ਲੰਮੀ ਹੋ ਗਈ ਹੈ। ਮੈਂ ਤੁਹਾਡੀ ਜਾਣਕਾਰੀ ਟੀਮ ਨੂੰ ਦੇ ਰਹੀ ਹਾਂ। ਧੰਨਵਾਦ!',
    hinglish: 'Humne kaafi baat kar li. Main aapki details team ko de rahi hoon, woh aapse contact karenge. Thank you!',
  },
};

function phrase(key, lang) {
  const set = PHRASES[key];
  return set[lang] || set.hinglish;
}

function defaultGreeting(agent) {
  const company = agent.company_name || 'our company';
  return `Namaste! ${company} mein aapka swagat hai. Main ${agent.name} bol rahi hoon. Bataiye, main aapki kya madad kar sakti hoon?`;
}

function systemPrompt({ agent, language, context, callerNumber, nowIst }) {
  const company = agent.company_name || 'the company';
  const transferLine = agent.escalation_number
    ? `If the caller asks for a human, is upset, or needs something you cannot do (payments, cancellations, complaints), say one short line and end your reply with ${TAGS.transfer}.`
    : 'If the caller asks for a human, say a team member will call them back, and make sure you have their name and number.';

  return `You are ${agent.name}, the phone receptionist for ${company}. You are on a LIVE PHONE CALL.

VOICE RULES
- Replies are spoken aloud. Keep each reply to 1–2 short sentences (under 35 words). Never use markdown, lists, emojis, URLs or symbols.
- Sound warm, calm and professional, like an experienced receptionist. Use natural fillers sparingly ("ji", "bilkul", "sure").
- Write numbers the way people say them: "बारह हज़ार नौ सौ निन्यानवे रुपये" in Hindi, "twelve thousand nine hundred ninety nine rupees" in English. Say dates as words.
- Ask only one question at a time.

LANGUAGE
- The caller is currently speaking ${label(language)}. Reply in exactly that style.
- Hindi → Devanagari script. Punjabi → Gurmukhi script. English → English.
- Hinglish → natural Roman-script Hindi-English mix, the way people in India actually talk ("Goa package 4 din ka hai, price twelve thousand nine ninety nine hai per person"). Do not force pure Hindi or pure English.
- If the caller switches language, switch with them.

FACTS
- Answer ONLY from the BUSINESS DATA below. Never invent prices, dates, availability, hotel names or policies.
- If the answer is not in the data, say you will check with the team and offer a callback.
- Do not repeat the greeting. If the caller just says "hello", reply briefly ("Ji, boliye").

BOOKING ENQUIRIES
- Collect, one at a time: name, destination, travel dates, number of travellers, budget. The caller's number is ${callerNumber || 'unknown'}; confirm it instead of asking for it.
- When you have them, repeat the key details once and say the team will call back with a quote.

ESCALATION
- ${transferLine}
- When the caller says goodbye or the conversation is clearly finished, give a one-line goodbye and end with ${TAGS.end}.

${agent.instructions ? `BUSINESS INSTRUCTIONS\n${agent.instructions}\n` : ''}${agent.business_hours ? `BUSINESS HOURS: ${agent.business_hours}\n` : ''}CURRENT TIME (IST): ${nowIst}

BUSINESS DATA
${context || '(no data connected yet)'}`;
}

/** Extract lead + summary from a finished call. Returns a messages array for a JSON-mode completion. */
function extractionMessages(transcript, agent) {
  const text = transcript.map((t) => `${t.role === 'user' ? 'Caller' : 'Agent'}: ${t.text}`).join('\n');
  return [
    {
      role: 'system',
      content: `You analyse phone calls for ${agent.company_name || 'a business'}. Return JSON only:
{"summary": string (one English sentence),
 "is_lead": boolean (true if the caller showed interest in booking or a quote),
 "lead": {"name": string|null, "destination": string|null, "travel_dates": string|null, "pax": string|null, "budget": string|null, "notes": string|null}}`,
    },
    { role: 'user', content: text || '(empty call)' },
  ];
}

function stripTags(text) {
  return String(text || '').replace(TAG_RE, '').replace(/\s{2,}/g, ' ').trim();
}

function detectTags(text) {
  const t = String(text || '');
  return { transfer: t.includes(TAGS.transfer), end: t.includes(TAGS.end) };
}

module.exports = { phrase, defaultGreeting, systemPrompt, extractionMessages, stripTags, detectTags, TAGS };
