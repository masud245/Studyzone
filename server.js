/* Study Zone – server
   প্রতিদিন (ঢাকা সময়) প্রতি ক্লাসের কুইজ একবার তৈরি হয়ে ক্যাশ হয়।
   Env: GEMINI_API_KEY (প্রয়োজনীয়), GEMINI_MODEL, QUESTIONS_PER_QUIZ (ডিফল্ট ৩০, সর্বোচ্চ ৬০) */
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const COUNT = Math.min(Math.max(parseInt(process.env.QUESTIONS_PER_QUIZ || '30', 10), 5), 60);
const MODELS = [...new Set([process.env.GEMINI_MODEL, 'gemini-2.5-flash', 'gemini-flash-latest'].filter(Boolean))];
const CACHE_DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, '.cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const memory = new Map();
const pending = new Map();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date());

// API key না থাকলে শুধু পরীক্ষার জন্য
const FALLBACK = [
  ['বাংলাদেশের রাজধানী কোনটি?', ['ঢাকা', 'চট্টগ্রাম', 'খুলনা', 'সিলেট'], 0, 'বাংলাদেশের রাজধানী ঢাকা।', 'সাধারণ জ্ঞান'],
  ['১২ × ৮ = কত?', ['৮৬', '৯৬', '১০৬', '৮৮'], 1, '১২ × ৮ = ৯৬।', 'গণিত'],
  ['পানির রাসায়নিক সংকেত কোনটি?', ['CO₂', 'O₂', 'H₂O', 'NaCl'], 2, 'দুটি হাইড্রোজেন ও একটি অক্সিজেন পরমাণু মিলে H₂O।', 'বিজ্ঞান'],
  ['বাংলাদেশের জাতীয় ফুল কোনটি?', ['গোলাপ', 'শাপলা', 'জবা', 'কদম'], 1, 'শাপলা বাংলাদেশের জাতীয় ফুল।', 'সাধারণ জ্ঞান']
].map(([q, options, answer, explanation, subject]) => ({ q, options, answer, explanation, subject }));

function prompt(cls, date, n, subjects) {
  return `তুমি বাংলাদেশের NCTB পাঠ্যক্রম অনুযায়ী একজন অভিজ্ঞ শিক্ষক। শ্রেণি ${cls}-এর শিক্ষার্থীদের জন্য ঠিক ${n}টি MCQ প্রশ্ন বানাও (তারিখ: ${date}, প্রতিদিন নতুন ও ভিন্ন প্রশ্ন)।
বিষয় (সবগুলো থেকে সমান ভাগে): ${subjects.join(', ')}।
নিয়ম:
- ইংরেজি বিষয়ের প্রশ্ন ইংরেজিতে, বাকি সব বাংলায়। ক্লাসের মান অনুযায়ী কঠিনতা রাখো।
- প্রতিটির ঠিক ৪টি অপশন; সঠিক উত্তরের অবস্থান (০–৩) এলোমেলো রাখো।
- explanation বাংলায়, ১–২ বাক্যে, কেন উত্তরটি সঠিক তা বুঝিয়ে।
- তথ্য অবশ্যই নির্ভুল হতে হবে।
শুধু JSON অ্যারে দাও: [{"subject":"","q":"","options":["","","",""],"answer":0,"explanation":""}]`;
}

const valid = (x) => x && typeof x.q === 'string' && Array.isArray(x.options) && x.options.length === 4 &&
  Number.isInteger(x.answer) && x.answer >= 0 && x.answer <= 3 && typeof x.explanation === 'string';

async function callGemini(model, text, thinkingOff) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.9, ...(thinkingOff ? { thinkingConfig: { thinkingBudget: 0 } } : {}) }
    })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`${model} → ${r.status} ${(data.error && data.error.message) || ''}`.slice(0, 220));
    e.status = r.status; throw e;
  }
  return JSON.parse(data.candidates[0].content.parts[0].text);
}

async function batch(cls, date, n, subjects) {
  const text = prompt(cls, date, n, subjects);
  let last;
  for (const model of MODELS) for (const off of [true, false]) {
    try {
      const list = (await callGemini(model, text, off)).filter(valid).slice(0, n);
      if (list.length) return list;
    } catch (e) { last = e; if (e.status === 401 || e.status === 403) throw e; }
  }
  throw last || new Error('empty_response');
}

async function generate(cls, date) {
  if (!process.env.GEMINI_API_KEY) return FALLBACK;
  const subjects = ['বাংলা', 'ইংরেজি', 'গণিত', 'বিজ্ঞান', 'বাংলাদেশ ও বিশ্বপরিচয় / সাধারণ জ্ঞান', ...(cls >= 9 ? ['তথ্য ও যোগাযোগ প্রযুক্তি'] : [])];
  const batches = Math.ceil(COUNT / 10), per = Math.ceil(COUNT / batches);
  // সমান্তরালে অনেকগুলো ছোট অনুরোধ, তাই দ্রুত হয়
  const res = await Promise.allSettled(Array.from({ length: batches }, (_, i) => {
    const sub = subjects.filter((_, j) => j % batches === i);
    return batch(cls, date, per, sub.length ? sub : subjects);
  }));
  const seen = new Set(), all = [];
  res.filter((x) => x.status === 'fulfilled').flatMap((x) => x.value).forEach((x) => { if (!seen.has(x.q)) { seen.add(x.q); all.push(x); } });
  if (all.length < Math.ceil(COUNT * 0.5)) throw (res.find((x) => x.status === 'rejected') || {}).reason || new Error('too_few_questions');
  return all.sort(() => Math.random() - 0.5).slice(0, COUNT);
}

async function getQuiz(cls) {
  const date = today(), id = `${date}_${cls}`;
  if (memory.has(id)) return memory.get(id);
  const file = path.join(CACHE_DIR, `${id}.json`);
  if (fs.existsSync(file)) { const s = JSON.parse(fs.readFileSync(file, 'utf8')); memory.set(id, s); return s; }
  if (!pending.has(id)) {
    pending.set(id, generate(cls, date).then((questions) => {
      const quiz = { date, class: cls, questions };
      memory.set(id, quiz);
      try { fs.writeFileSync(file, JSON.stringify(quiz)); } catch (_) {}
      return quiz;
    }).finally(() => pending.delete(id)));
  }
  return pending.get(id);
}

app.get('/api/quiz', async (req, res) => {
  const cls = parseInt(req.query.class, 10);
  if (!(cls >= 5 && cls <= 10)) return res.status(400).json({ error: 'bad_class', detail: 'ক্লাস ৫–১০ এর মধ্যে হতে হবে' });
  try {
    res.set('Cache-Control', 'no-store').json(await getQuiz(cls));
  } catch (e) {
    console.error(e.message);
    res.status(503).json({ error: 'quiz_unavailable', detail: e.message });
  }
});

app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

if (require.main === module) app.listen(PORT, () => console.log(`Study Zone running on :${PORT}`));
module.exports = app;
