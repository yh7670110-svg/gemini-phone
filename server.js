// שרת שמחבר שלוחת API בימות המשיח ל-Gemini.
// המתקשר מדבר -> ימות המשיח מזהה את הדיבור -> השרת שולח ל-Gemini -> התשובה מוקראת למתקשר.
import 'dotenv/config';
import fs from 'fs';
import express from 'express';
import { YemotRouter } from 'yemot-router2';
import { GoogleGenAI } from '@google/genai';
import { gmailReady, gmailTools, runGmailTool } from './gmail.js';
import { webToolDeclarations, runWebTool } from './web.js';

const {
  GEMINI_API_KEY,
  GEMINI_MODEL = 'gemini-3.5-flash-lite',
  PORT = 3000,
  ALLOWED_CALLERS = '',
  // record = הקלטה ושליחה ל-Gemini (בלי יחידות זיהוי דיבור), stt = זיהוי דיבור של ימות המשיח
  LISTEN_MODE = 'record',
  // "מספר_מערכת:סיסמה" - נדרש במצב record כדי להוריד את ההקלטה מימות המשיח
  YEMOT_TOKEN = '',
  // gemini = קול טבעי של Google, yemot = ההקראה הרגילה של ימות המשיח
  TTS_MODE = 'gemini',
  TTS_MODEL = 'gemini-3.8-flash-tts',
  // שמות קולות לדוגמה: Charon (גבר, רגוע), Puck (גבר, עליז), Kore (אישה, יציבה), Aoede (אישה, קלילה)
  TTS_VOICE = 'Charon',
  SYSTEM_PROMPT = 'אתה עוזר אישי שמדבר בטלפון. ענה בעברית, בקצרה, בלי סימני עיצוב.',
  // קוד אישי שמקישים בתחילת כל שיחה (ספרות בלבד). חובה כשהמייל מחובר.
  CALL_PIN = '',
} = process.env;

if (CALL_PIN && !/^\d{4,10}$/.test(CALL_PIN)) {
  console.error('CALL_PIN צריך להיות בין 4 ל-10 ספרות');
  process.exit(1);
}

// ברירת מחדל: המייל מופעל רק עם קוד PIN, כדי שמי שמזייף את מספר הטלפון לא יוכל לשמוע מיילים.
// MAIL_WITHOUT_PIN=yes מפעיל את המייל גם בלי קוד (ההגנה היחידה היא בדיקת מספר המתקשר).
const MAIL_WITHOUT_PIN = process.env.MAIL_WITHOUT_PIN === 'yes';
const MAIL_ON = gmailReady() && (!!CALL_PIN || MAIL_WITHOUT_PIN);
if (gmailReady() && !CALL_PIN && !MAIL_WITHOUT_PIN) console.warn('Gmail מחובר אבל אין CALL_PIN, לכן גישת המייל כבויה');
if (MAIL_ON && !CALL_PIN && !ALLOWED_CALLERS.trim()) {
  console.error('אסור להפעיל מייל בלי PIN וגם בלי ALLOWED_CALLERS - כל מתקשר היה שומע את המיילים שלך');
  process.exit(1);
}
console.log(MAIL_ON ? 'גישת קריאה ל-Gmail פעילה' : 'גישת Gmail לא פעילה');

if (!GEMINI_API_KEY) {
  console.error('חסר GEMINI_API_KEY בקובץ .env');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// פנייה ל-Gemini עם ניסיונות חוזרים כשהחיבור נקטע (לא במקרה של מכסה שנגמרה)
async function gen(params, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await ai.models.generateContent(params);
    } catch (e) {
      const code = e.cause?.code || '';
      const network = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR/.test(code) || /fetch failed/.test(e.message || '');
      if (!network || i >= tries) throw e;
      console.warn(`Gemini: החיבור נקטע (${code || 'fetch failed'}), ניסיון ${i + 1}...`);
      await new Promise(r => setTimeout(r, 600 * i));
    }
  }
}
const allowed = ALLOWED_CALLERS.split(',').map(s => s.trim()).filter(Boolean);
const EXIT_WORDS = ['סיום', 'להתראות', 'ביי', 'תודה ולהתראות'];

// ניקוי טקסט כדי שהקראה (TTS) תעבוד טוב
function toSpeakable(text) {
  return text
    .replace(/[*_#`>|~\[\]]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAIL_PROMPT =
  ' יש לך גישת קריאה לתיבת ה-Gmail של המשתמש דרך הכלים search_emails ו-read_email. ' +
  'כשהוא שואל על מיילים, השתמש בהם. כשאתה מקריא מייל, אמור את שם השולח בלי כתובת המייל, ' +
  'וסכם את התוכן במילים שלך אלא אם ביקש שתקריא מילה במילה. אין לך אפשרות לשלוח, למחוק או לשנות מיילים.';

// מודל הטקסט מוחלף אוטומטית כש-Google מוציאה אותו משימוש:
// קודם המודל ש-Google עצמה ממליצה עליו בהודעת השגיאה, ואחר כך כינויים שתמיד מצביעים על הגרסה העדכנית.
let currentModel = GEMINI_MODEL;
const FALLBACK_MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest'];

async function genText(params) {
  const tried = new Set();
  while (true) {
    tried.add(currentModel);
    try {
      return await gen({ ...params, model: currentModel });
    } catch (e) {
      const msg = String(e.message || e);
      const retired = /no longer available|is not found|NOT_FOUND|404|deprecated/i.test(msg);
      if (!retired) throw e;
      const suggested = (msg.match(/use models\/([\w.-]+)/) || [])[1];
      const next = [suggested, ...FALLBACK_MODELS].find(m => m && !tried.has(m));
      if (!next) throw e;
      console.warn(`המודל ${currentModel} כבר לא זמין, עובר אוטומטית ל-${next}`);
      currentModel = next;
    }
  }
}

// התאריך והשעה עכשיו בישראל, כדי ש-Gemini ידע מה היום
function nowText() {
  const tz = 'Asia/Jerusalem';
  const d = new Date();
  const greg = new Intl.DateTimeFormat('he-IL', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const heb = new Intl.DateTimeFormat('he-IL-u-ca-hebrew', { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('he-IL', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
  return ` התאריך היום: ${greg}, ${heb}. השעה עכשיו בישראל: ${time}. השתמש בזה כשנשאלים על תאריכים, ימים ושעות.`;
}

async function askGemini(history) {
  const config = { systemInstruction: SYSTEM_PROMPT + nowText() + (MAIL_ON ? MAIL_PROMPT : '') };
  config.systemInstruction +=
    ' יש לך כלים לחיפוש חדשות ומידע עדכני ברשת (search_news, web_search). הידע שלך מהאימון ישן, ' +
    'לכן בכל שאלה על משהו שעשוי להשתנות - חדשות, אירועים, מי מכהן בתפקיד, מחירים, מזג אוויר - חפש קודם ואל תענה מהזיכרון. ' +
    'ציין בקצרה מאיפה המידע אם זה רלוונטי.';
  config.tools = [
    { functionDeclarations: [...webToolDeclarations, ...(MAIL_ON ? gmailTools[0].functionDeclarations : [])] },
  ];

  for (let i = 0; i < 5; i++) {
    const res = await genText({ contents: history, config });
    const calls = res.functionCalls || [];
    if (!calls.length) return res.text || '';

    history.push(res.candidates[0].content);
    const parts = [];
    for (const c of calls) {
      console.log(`  כלי: ${c.name} ${JSON.stringify(c.args || {})}`);
      const result = (await runWebTool(c.name, c.args)) ?? (await runGmailTool(c.name, c.args));
      parts.push({ functionResponse: { id: c.id, name: c.name, response: { result } } });
    }
    history.push({ role: 'user', parts });
  }
  return 'לא הצלחתי להשלים את הבקשה, נסה לשאול אחרת';
}

// בקשת קוד PIN בתחילת השיחה. מחזיר true אם הוקש קוד נכון.
async function checkPin(call) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const prompt = attempt === 1 ? 'הקש את הקוד האישי ובסיומו סולמית' : 'הקוד שגוי, נסה שוב';
    const entered = await call.read(say(prompt), 'tap', {
      max_digits: 10,
      min_digits: 1,
      sec_wait: 10,
      typing_playback_mode: 'No',
      block_asterisk_key: true,
      allow_empty: true,
      empty_val: '',
    });
    if (String(entered || '') === CALL_PIN) return true;
  }
  return false;
}

const say = text => [{ type: 'text', data: text }];
const GREETING =
  LISTEN_MODE === 'record'
    ? 'שלום, כאן ג׳מיני. דבר אחרי הצליל, ובסיום הקש סולמית. כדי לסיים את השיחה אמור סיום.'
    : 'שלום, כאן ג׳מיני. דבר אחרי הצליל. כדי לסיים את השיחה אמור סיום.';
let greetingMessages = null; // הודעת הפתיחה נוצרת פעם אחת כשהשרת עולה

if (LISTEN_MODE === 'record' && !YEMOT_TOKEN) {
  console.error('במצב record חסר YEMOT_TOKEN בקובץ .env (בפורמט מספר_מערכת:סיסמה)');
  process.exit(1);
}

// fetch עם ניסיונות חוזרים, כי החיבור לפעמים נקטע לרגע
async function fetchRetry(url, options, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      if (i >= tries) throw e;
      console.warn(`בקשה נכשלה (${e.cause?.code || e.message}), ניסיון ${i + 1}...`);
      await new Promise(r => setTimeout(r, 700 * i));
    }
  }
}

// הורדת קובץ הקלטה מימות המשיח
async function downloadRecording(filePath) {
  const p = filePath.startsWith('ivr2:') ? filePath : `ivr2:${filePath.startsWith('/') ? '' : '/'}${filePath}`;
  const url = `https://www.call2all.co.il/ym/api/DownloadFile?token=${encodeURIComponent(YEMOT_TOKEN)}&path=${encodeURIComponent(p)}`;
  let res, buf;
  try {
    res = await fetchRetry(url);
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    const err = new Error(`הורדת ההקלטה נכשלה: ${e.cause?.code || e.message}`);
    err.isDownloadError = true;
    throw err;
  }
  const type = res.headers.get('content-type') || '';
  if (!res.ok || type.includes('json') || buf.length < 500) {
    const err = new Error(`הורדת ההקלטה נכשלה (${res.status}): ${buf.toString('utf8').slice(0, 200)}`);
    err.isDownloadError = true;
    throw err;
  }
  return buf;
}

// לכל מודל קול יש מכסה יומית נפרדת בחשבון החינמי, לכן עוברים ביניהם כשאחד נגמר
const TTS_MODELS = TTS_MODEL.split(',').map(s => s.trim()).filter(Boolean);
const ttsBlockedUntil = {};

// חלק ממודלי הקול מחזירים קול גולמי (PCM) בלי כותרת WAV. ימות המשיח צריך קובץ WAV תקין.
function toWav(buf, mimeType = '') {
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF') return buf;
  const rate = Number((mimeType.match(/rate=(\d+)/) || [])[1]) || 24000;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + buf.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(buf.length, 40);
  return Buffer.concat([h, buf]);
}

async function synthesize(text) {
  for (const model of TTS_MODELS) {
    if ((ttsBlockedUntil[model] || 0) > Date.now()) continue;
    try {
      const r = await gen({
        model,
        // מודלי הקול הישנים (2.5) לפעמים מנסים לענות בטקסט, אז נותנים להם הוראת הקראה מפורשת
        contents: model.includes('2.5') ? `הקרא בקול את הטקסט הבא, מילה במילה: ${text}` : text,
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
        },
      });
      const part = r.candidates[0].content.parts[0].inlineData;
      return toWav(Buffer.from(part.data, 'base64'), part.mimeType);
    } catch (e) {
      const msg = String(e.message || e);
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
        const sec = Number((msg.match(/retryDelay":"(\d+)s/) || [])[1]) || 3600;
        ttsBlockedUntil[model] = Date.now() + sec * 1000;
        console.warn(`המכסה של ${model} נגמרה, עובר למודל הקול הבא`);
      } else {
        console.warn(`${model} נכשל: ${msg.slice(0, 150)}`);
      }
    }
  }
  console.warn('אין מודל קול זמין כרגע, משתמש בהקראה של ימות המשיח');
  return null;
}

// יוצר קול טבעי עם Gemini TTS, מעלה אותו לימות המשיח ומחזיר הודעה להשמעה.
// אם משהו נכשל - חוזר להקראה הרגילה של ימות המשיח.
async function speak(text, name) {
  if (!YEMOT_TOKEN || TTS_MODE !== 'gemini') return say(text);
  try {
    const t = Date.now();
    const wav = await synthesize(text);
    if (!wav) return say(text);
    const fd = new FormData();
    fd.append('token', YEMOT_TOKEN);
    fd.append('path', `ivr2:/gemini_tts/${name}.wav`);
    fd.append('convertAudio', '1');
    fd.append('file', new Blob([wav], { type: 'audio/wav' }), `${name}.wav`);
    const up = await (await fetchRetry('https://www.call2all.co.il/ym/api/UploadFile', { method: 'POST', body: fd })).json();
    if (up.responseStatus !== 'OK') throw new Error(JSON.stringify(up).slice(0, 200));
    console.log(`קול נוצר והועלה תוך ${Date.now() - t}ms`);
    return [{ type: 'file', data: `/gemini_tts/${name}` }];
  } catch (e) {
    console.error('יצירת קול נכשלה, עובר להקראה רגילה:', e.message);
    return say(text);
  }
}

// מקבל מהמתקשר את מה שאמר: בהקלטה (נשלחת כקול ל-Gemini) או בזיהוי דיבור (טקסט)
async function listen(call, messages, turn) {
  if (LISTEN_MODE === 'stt') {
    const text = String((await call.read(messages, 'stt', { removeInvalidChars: true })) || '').trim();
    return text && text !== 'None' ? { text } : null;
  }
  const filePath = await call.read(messages, 'record', {
    no_confirm_menu: true,
    path: '/gemini_rec',
    file_name: `rec_${turn % 2}`,
    max_length: 90,
    removeInvalidChars: true,
  });
  if (!filePath) return null;
  const audio = await downloadRecording(String(filePath));
  return { audio: audio.toString('base64') };
}

const router = YemotRouter({
  printLog: true,
  defaults: { read: { timeout: 120000, removeInvalidChars: true }, removeInvalidChars: true },
  uncaughtErrorHandler: (error, call) => {
    console.error('שגיאה:', error);
    return call.id_list_message(say('אירעה שגיאה, נסה שוב מאוחר יותר'));
  },
});

router.all('/', async call => {
  const phone = String(call.values.ApiPhone || call.phone || '');

  if (allowed.length && !allowed.some(n => phone.endsWith(n.replace(/^0/, '')))) {
    console.warn(`שיחה ממספר לא מורשה נותקה: ${phone || 'חסוי'}`);
    return call.hangup(); // ניתוק מיידי, בלי שום הודעה
  }

  if (CALL_PIN && !(await checkPin(call))) {
    console.warn(`[${phone}] קוד PIN שגוי 3 פעמים, השיחה נותקה`);
    return call.id_list_message(say('הקוד שגוי. להתראות'));
  }

  const history = [];
  let messages = greetingMessages || say(GREETING);
  let turn = 0;

  while (true) {
    turn++;
    let heard;
    try {
      heard = await listen(call, messages, turn);
    } catch (e) {
      if (!e?.isDownloadError) throw e; // ניתוק ושגיאות של ימות המשיח עוברים הלאה
      console.error('שגיאה בקבלת הדיבור:', e.message);
      messages = say('הייתה בעיה בקבלת ההקלטה, נסה שוב');
      continue;
    }

    if (!heard) {
      messages = say('לא שמעתי, אפשר לחזור על זה?');
      continue;
    }
    if (heard.text && EXIT_WORDS.some(w => heard.text.includes(w))) {
      return call.id_list_message(say('להתראות'));
    }

    console.log(`[${phone}] אמר: ${heard.text ?? '(הקלטה קולית)'}`);
    history.push({
      role: 'user',
      parts: heard.text
        ? [{ text: heard.text }]
        : [
            { inlineData: { mimeType: 'audio/wav', data: heard.audio } },
            { text: 'זו הקלטה של המתקשר. ענה על מה שהוא אמר. אם הוא ביקש לסיים את השיחה, ענה רק במילה: סיום' },
          ],
    });

    let answer;
    try {
      answer = toSpeakable(await askGemini(history));
    } catch (e) {
      console.error('Gemini נכשל:', e.message);
      history.pop();
      messages = say('הייתה בעיה בחיבור לג\'מיני, נסה לשאול שוב');
      continue;
    }

    console.log(`[${phone}] Gemini: ${answer}`);
    if (answer.replace(/[.\s]/g, '') === 'סיום') {
      return call.id_list_message(say('להתראות'));
    }
    history.push({ role: 'model', parts: [{ text: answer }] });
    messages = answer ? await speak(answer, `ans_${turn % 2}`) : say('אין לי תשובה לזה, נסה לשאול אחרת');
  }
});

const app = express();
app.use(express.urlencoded({ extended: true }));
app.get('/health', (_req, res) => res.send('ok'));
app.use('/yemot', router);

app.listen(PORT, async () => {
  console.log(`השרת פועל על פורט ${PORT}, כתובת ה-API: /yemot`);

  // ב-Render בחינם השרת נרדם אחרי 15 דקות בלי פניות. פנייה עצמית כל 10 דקות שומרת אותו ער.
  // RENDER_EXTERNAL_URL מוגדר אוטומטית על ידי Render (במחשב הוא לא קיים, ואז זה לא פועל).
  const selfUrl = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/health`, { signal: AbortSignal.timeout(20000) }).catch(e =>
        console.warn('פנייה עצמית נכשלה:', e.message)
      );
    }, 10 * 60 * 1000);
    console.log(`פנייה עצמית כל 10 דקות אל ${selfUrl}/health`);
  }

  if (TTS_MODE !== 'gemini') return;
  // הפתיחה נשמרת בימות המשיח. יוצרים אותה מחדש רק אם הטקסט או הקול השתנו (חוסך מכסה)
  const cacheFile = new URL('./greeting-cache.json', import.meta.url);
  const key = `${TTS_VOICE}|${GREETING}`;
  if (fs.existsSync(cacheFile) && JSON.parse(fs.readFileSync(cacheFile, 'utf8')).key === key) {
    greetingMessages = [{ type: 'file', data: '/gemini_tts/greeting' }];
    console.log('הודעת הפתיחה נטענה מהשמירה');
    return;
  }
  for (let i = 0; i < 3; i++) {
    const m = await speak(GREETING, 'greeting');
    if (m[0].type === 'file') {
      greetingMessages = m;
      fs.writeFileSync(cacheFile, JSON.stringify({ key }));
      console.log('הודעת הפתיחה מוכנה');
      return;
    }
    if (TTS_MODELS.every(mod => (ttsBlockedUntil[mod] || 0) > Date.now())) return;
    await new Promise(r => setTimeout(r, 15000));
  }
});
