// כלים לחיפוש מידע עדכני דרך Bing (חדשות וחיפוש כללי), בלי מפתח ובלי תשלום.

function decodeXml(s = '') {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRss(xml, max) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = t => decodeXml((m[1].match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1]);
    items.push({ title: tag('title'), date: tag('pubDate'), summary: tag('description').slice(0, 300) });
    if (items.length >= max) break;
  }
  return items;
}

async function bingRss(path, query, max) {
  const url = `https://www.bing.com/${path}?format=rss&setlang=he&cc=IL&q=${encodeURIComponent(query)}`;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      const items = parseRss(await res.text(), max);
      return items.length ? items : 'לא נמצאו תוצאות';
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw lastErr;
}

export const webToolDeclarations = [
  {
    name: 'search_news',
    description:
      'מחפש חדשות עדכניות (כותרות, תאריך ותקציר). השתמש בזה בכל שאלה על אירועים אחרונים, חדשות, ' +
      'מה קרה היום או לאחרונה, תוצאות, מינויים, מחירים עדכניים וכל דבר שאולי השתנה מאז האימון שלך.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'נושא החיפוש, למשל "ישראל", "מזג אוויר", "בחירות"' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_search',
    description: 'חיפוש כללי ברשת. השתמש בזה לעובדות עדכניות שאינן חדשות, כמו שעות פתיחה, פרטים על אנשים, מקומות ומוצרים.',
    parameters: {
      type: 'OBJECT',
      properties: { query: { type: 'STRING', description: 'מה לחפש' } },
      required: ['query'],
    },
  },
];

export async function runWebTool(name, args = {}) {
  try {
    if (name === 'search_news') return await bingRss('news/search', args.query || 'ישראל', 8);
    if (name === 'web_search') return await bingRss('search', args.query || '', 6);
    return null;
  } catch (e) {
    console.error(`כלי ${name} נכשל:`, e.message);
    return `החיפוש נכשל: ${e.cause?.code || e.message}`;
  }
}
