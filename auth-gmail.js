// מריצים פעם אחת: node auth-gmail.js
// פותח דפדפן לאישור גישת קריאה ל-Gmail, ושומר את ההרשאה בקובץ token.json.
import fs from 'fs';
import http from 'http';
import { exec } from 'child_process';
import { makeClient, CREDENTIALS_FILE, TOKEN_FILE, SCOPES } from './gmail.js';

if (!fs.existsSync(CREDENTIALS_FILE)) {
  console.error('חסר הקובץ credentials.json בתיקיית הפרויקט. ראה הוראות.md');
  process.exit(1);
}

const client = makeClient();
const url = client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });

const server = http.createServer(async (req, res) => {
  const code = new URL(req.url, 'http://localhost:5555').searchParams.get('code');
  if (!code) {
    res.end('');
    return;
  }
  try {
    const { tokens } = await client.getToken(code);
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2 dir="rtl">החיבור ל-Gmail הצליח. אפשר לסגור את החלון.</h2>');
    console.log('ההרשאה נשמרה ב-token.json');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2 dir="rtl">החיבור נכשל. ראה את החלון השחור.</h2>');
    console.error('שגיאה:', e.message);
  }
  server.close();
});

server.listen(5555, () => {
  console.log('נפתח דפדפן לאישור. אם הוא לא נפתח, העתק את הכתובת הזו לדפדפן:\n' + url);
  exec(`start "" "${url}"`);
});
