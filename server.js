/* Study Zone – server
   প্রতিদিন (ঢাকা সময়) প্রতিটি ক্লাসের জন্য একবার কুইজ তৈরি হয়ে ক্যাশ হয়।
   Env: GEMINI_API_KEY (প্রয়োজনীয়), GEMINI_MODEL, QUESTIONS_PER_QUIZ, PORT */
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const COUNT = Math.min(Math.max(parseInt(process.env.QUESTIONS_PER_QUIZ || '10', 10), 5), 30);
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const CACHE_DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, '.cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const memory = new Map();
const pending = new Map();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date());

// API key না থাকলে শুধু পরীক্ষামূলক ব্যবহারের জন্য
const FALLBACK = [
  ['বাংলাদেশের রাজধানী কোনটি?', ['ঢাকা', 'চট্টগ্রাম', 'খুলনা', 'সিলেট'], 0, 'বাংলাদেশের রাজধানী ঢাকা।', 'সাধারণ জ্ঞান'],
  ['১২ × ৮ = কত?', ['৮৬', '৯৬', '১০৬', '৮৮'], 1, '১২ × ৮ = ৯৬।', 'গণিত'],
  ['পানির রাসায়নিক সংকেত কোনটি?', ['CO₂', 'O₂', 'H₂O', 'NaCl'], 2, 'দুটি হাইড্রোজেন ও একটি অক্সিজেন পরমাণু মিলে H₂O।', 'বিজ্ঞান'],
  ['"Book" শব্দের বহুবচন কোনটি?', ['Bookes', 'Books', 'Bookies', 'Book'], 1, 'বেশির ভাগ বিশেষ্যের শেষে s যোগ করে বহুবচন হয়।', 'ইংরেজি'],
  ['বাংলাদেশের জাতীয় ফুল কোনটি?', ['গোলাপ', 'শাপলা', 'জবা', 'কদম'], 1, 'শাপলা বাংলাদেশের জাতীয় ফুল।', 'সাধারণ জ্ঞান'],
  ['সূর্য থেকে পৃথিবীতে কীভাবে তাপ আসে?', ['পরিবহন', 'পরিচলন', 'বিকিরণ', 'অভিস্রবণ'], 2, 'শূন্য মাধ্যমে তাপ আসে বিকিরণ পদ্ধতিতে।', 'বিজ্ঞান'],
  ['একটি ত্রিভুজের তিন কোণের সমষ্টি কত?', ['৯০°', '১৮০°', '২৭০°', '৩৬০°'], 1, 'যেকোনো ত্রিভুজের তিন কোণের সমষ্টি ১৮০°।', 'গণিত'],
  ['"আমার সোনার বাংলা" গানের রচয়িতা কে?', ['নজরুল ইসলাম', 'রবীন্দ্রনাথ ঠাকুর', 'জসীমউদ্দীন', 'দ্বিজেন্দ্রলাল রায়'], 1, 'গানটি রবীন্দ্রনাথ ঠাকুরের লেখা।', 'বাংলা']
].map(([q, options, answer, explanation, subject]) => ({ q, options, answer, explanation, subject }));

function prompt(cls, date) {
  return `তুমি বাংলাদেশের NCTB পাঠ্যক্রম অনুযায়ী একজন অভিজ্ঞ শিক্ষক। শ্রেণি ${cls}-এর শিক্ষার্থীদের জন্য ঠিক ${COUNT}টি MCQ প্রশ্ন বানাও (তারিখ: ${date}, প্রতিদিন নতুন ও ভিন্ন প্রশ্ন)।
নিয়ম:
- বিষয় মিশিয়ে দাও: বাংলা, ইংরেজি, গণিত, বিজ্ঞান, বাংলাদেশ ও বিশ্বপরিচয়/সাধারণ জ্ঞান${cls >= 9 ? ', তথ্য ও যোগাযোগ প্রযুক্তি' : ''}।
- ইংরেজি বিষয়ের প্রশ্ন ইংরেজিতে, বাকি সব বাংলায়। ক্লাসের মান অনুযায়ী কঠিনতা রাখো।
- প্রতিটির ঠিক ৪টি অপশন, সঠিক উত্তর ০–৩ এর মধ্যে এলোমেলো জায়গায় রাখো।
- explanation হবে বাংলায়, ১–২ বাক্যে, কেন উত্তরটি সঠিক তা বুঝিয়ে।
- তথ্য অবশ্যই নির্ভুল হতে হবে; নিশ্চিত না হলে প্রশ্ন বদলে দাও।
শুধু JSON অ্যারে দাও: [{"subject":"","q":"","options":["","","",""],"answer":0,"explanation":""}]`;
}

const valid = (x) => x && typeof x.q === 'string' && Array.isArray(x.options) && x.options.length === 4 &&
  Number.isInteger(x.answer) && x.answer >= 0 && x.answer <= 3 && typeof x.explanation === 'string';

async function generate(cls, date) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    const start = (cls + Number(date.replace(/-/g, ''))) % FALLBACK.length;
    return FALLBACK.map((_, i) => FALLBACK[(start + i) % FALLBACK.length]).slice(0, COUNT);
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt(cls, date) }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.9 }
      })
    });
    if (!r.ok) continue;
    try {
      const data = await r.json();
      const list = JSON.parse(data.candidates[0].content.parts[0].text).filter(valid).slice(0, COUNT);
      if (list.length >= Math.min(5, COUNT)) return list;
    } catch (_) { /* আবার চেষ্টা */ }
  }
  throw new Error('generation_failed');
}

async function getQuiz(cls) {
  const date = today();
  const id = `${date}_${cls}`;
  if (memory.has(id)) return memory.get(id);
  const file = path.join(CACHE_DIR, `${id}.json`);
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    memory.set(id, saved);
    return saved;
  }
  if (!pending.has(id)) {
    pending.set(id, generate(cls, date).then((questions) => {
      const quiz = { date, class: cls, questions };
      memory.set(id, quiz);
      fs.writeFileSync(file, JSON.stringify(quiz));
      return quiz;
    }).finally(() => pending.delete(id)));
  }
  return pending.get(id);
}

app.get('/api/quiz', async (req, res) => {
  const cls = parseInt(req.query.class, 10);
  if (!(cls >= 5 && cls <= 10)) return res.status(400).json({ error: 'class must be 5-10' });
  try {
    res.set('Cache-Control', 'no-store').json(await getQuiz(cls));
  } catch (e) {
    console.error(e.message);
    res.status(503).json({ error: 'quiz_unavailable' });
  }
});

app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

if (require.main === module) app.listen(PORT, () => console.log(`Study Zone running on :${PORT}`));
module.exports = app;
