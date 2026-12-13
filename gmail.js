// גישת קריאה בלבד ל-Gmail, בשביל הכלים ש-Gemini יכול להפעיל בשיחה.
import fs from 'fs';
import { OAuth2Client } from 'google-auth-library';

export const CREDENTIALS_FILE = new URL('./credentials.json', import.meta.url);
export const TOKEN_FILE = new URL('./token.json', import.meta.url);
export const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];
export const REDIRECT_URI = 'http://localhost:5555';

// בשרת בענן אין קבצים פרטיים, לכן אפשר לתת את התוכן שלהם במשתני סביבה:
// GMAIL_CREDENTIALS_JSON (התוכן של credentials.json) ו-GMAIL_TOKEN_JSON (התוכן של token.json)
const readJson = (envName, file) =>
  process.env[envName] ? JSON.parse(process.env[envName]) : fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;

export function makeClient() {
  const raw = readJson('GMAIL_CREDENTIALS_JSON', CREDENTIALS_FILE);
  const c = raw.installed || raw.web;
  return new OAuth2Client(c.client_id, c.client_secret, REDIRECT_URI);
}

let client = null;
export function gmailReady() {
  if (client) return true;
  const creds = readJson('GMAIL_CREDENTIALS_JSON', CREDENTIALS_FILE);
  const token = readJson('GMAIL_TOKEN_JSON', TOKEN_FILE);
  if (!creds || !token) return false;
  client = makeClient();
  client.setCredentials(token);
  return true;
}

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const get = async url => (await client.request({ url })).data;

const header = (msg, name) =>
  msg.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '';

function decode(data) {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function bodyText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
  for (const p of part.parts || []) {
    const t = bodyText(p);
    if (t) return t;
  }
  if (part.mimeType === 'text/html' && part.body?.data) {
    return decode(part.body.data).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
  }
  return '';
}

async function searchEmails({ query = 'in:inbox', max_results = 5 }) {
  const n = Math.min(Math.max(Number(max_results) || 5, 1), 10);
  const list = await get(`${API}/messages?maxResults=${n}&q=${encodeURIComponent(query)}`);
  const ids = (list.messages || []).map(m => m.id);
  const out = [];
  for (const id of ids) {
    const m = await get(`${API}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
    out.push({
      id,
      from: header(m, 'From'),
      subject: header(m, 'Subject'),
      date: header(m, 'Date'),
      unread: (m.labelIds || []).includes('UNREAD'),
      snippet: m.snippet,
    });
  }
  return out.length ? out : 'לא נמצאו מיילים';
}

async function readEmail({ id }) {
  const m = await get(`${API}/messages/${encodeURIComponent(id)}?format=full`);
  const text = bodyText(m.payload).replace(/\s+/g, ' ').trim();
  return {
    from: header(m, 'From'),
    subject: header(m, 'Subject'),
    date: header(m, 'Date'),
    body: text.slice(0, 4000) + (text.length > 4000 ? ' ...(המשך המייל קוצר)' : ''),
  };
}

export const gmailTools = [
  {
    functionDeclarations: [
      {
        name: 'search_emails',
        description:
          'מחפש מיילים בתיבת ה-Gmail של המשתמש ומחזיר רשימה קצרה (שולח, נושא, תאריך, תקציר, מזהה). ' +
          'משתמש בתחביר החיפוש של Gmail, למשל: "in:inbox", "is:unread", "from:דוד", "newer_than:2d", "subject:חשבונית".',
        parameters: {
          type: 'OBJECT',
          properties: {
            query: { type: 'STRING', description: 'שאילתת חיפוש בתחביר Gmail. ברירת מחדל: in:inbox' },
            max_results: { type: 'INTEGER', description: 'כמה מיילים להחזיר, 1 עד 10. ברירת מחדל 5' },
          },
        },
      },
      {
        name: 'read_email',
        description: 'קורא את התוכן המלא של מייל אחד לפי המזהה שהתקבל מ-search_emails.',
        parameters: {
          type: 'OBJECT',
          properties: { id: { type: 'STRING', description: 'מזהה המייל' } },
          required: ['id'],
        },
      },
    ],
  },
];

export async function runGmailTool(name, args) {
  try {
    if (name === 'search_emails') return await searchEmails(args || {});
    if (name === 'read_email') return await readEmail(args || {});
    return `כלי לא מוכר: ${name}`;
  } catch (e) {
    console.error(`כלי ${name} נכשל:`, e.message);
    return `שגיאה בגישה למייל: ${e.message}`;
  }
}
