// עוזרים משותפים לפונקציות ה-serverless של החנות מול ה-Strapi המשותף של יוצאים לחירות.
const STRAPI_URL = 'https://api.gofreeil.com';

function readCookie(cookieHeader, name) {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(';')) {
		const idx = part.indexOf('=');
		if (idx === -1) continue;
		if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
	}
	return null;
}

// שותל את העוגייה המשותפת gofreeil-auth על .gofreeil.com — כך המשתמש מזוהה בכל האתרים.
function setSharedCookie(res, jwt) {
	res.setHeader('Set-Cookie', [
		`gofreeil-auth=${jwt}`,
		'Path=/',
		'Domain=.gofreeil.com',
		'HttpOnly',
		'Secure',
		'SameSite=Lax',
		`Max-Age=${60 * 60 * 24 * 365}`
	].join('; '));
}

function clearSharedCookie(res) {
	const attrs = 'Path=/; Domain=.gofreeil.com; HttpOnly; Secure; SameSite=Lax';
	res.setHeader('Set-Cookie', [
		`gofreeil-auth=; ${attrs}; Max-Age=0`,
		// התנתקות מפורשת — רק היא מנתקת את שאר אתרי הרשת
		`gofreeil-signout=${Date.now()}; ${attrs}; Max-Age=${60 * 60 * 24 * 365}`
	]);
}

function parseBody(req) {
	let body = req.body;
	if (typeof body === 'string') {
		try { body = JSON.parse(body); } catch { body = {}; }
	}
	return body || {};
}

// כותרות לקריאה ל-Strapi בשם המשתמש (JWT מהעוגייה המשותפת, אם יש)
function authHeaders(req) {
	const jwt = readCookie(req.headers.cookie, 'gofreeil-auth');
	const h = { 'Content-Type': 'application/json' };
	if (jwt) h.Authorization = `Bearer ${jwt}`;
	return h;
}

// אותם כללי אמון כמו ב-controllers בשרת: super_admin / shop_admin לפי app_role.
const SHOP_ADMIN_ROLES = new Set(['super_admin', 'shop_admin']);
async function isShopAdmin(req) {
	const jwt = readCookie(req.headers.cookie, 'gofreeil-auth');
	if (!jwt) return false;
	try {
		const r = await fetch(STRAPI_URL + '/api/users/me', { headers: { Authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(10_000) });
		if (!r.ok) return false;
		const u = await r.json();
		return SHOP_ADMIN_ROLES.has(u?.app_role) || String(u?.email || '').toLowerCase() === 'yahavanter@gmail.com';
	} catch {
		return false;
	}
}

// סופר-אדמין (עורך את תוכן האתר מתוך הדפים) - אותו כלל כמו ב-controller של
// shop-site-override ב-Strapi: app_role של super_admin או האימייל הקבוע.
function isSuperAdminUser(u) {
	return u?.app_role === 'super_admin' || String(u?.email || '').toLowerCase() === 'yahavanter@gmail.com';
}

// משתמשי OAuth נשמרים ב-Strapi המשותף עם username בצורת "google_1164…" - מזהה-מכונה,
// לא שם. אותו כלל כמו בשאר האתרים (קהילה בשכונה, קבוצות רכישה): לעולם לא להציג אותו.
function isMachineUsername(name) {
	return /^(google|facebook|apple|community|local)[_-]/i.test(String(name || '').trim()) || /^[a-z][a-z0-9]*[_-]d{5,}$/i.test(String(name || '').trim());
}

// שם תצוגה: שם אמיתי אם קיים על הרשומה ← username אנושי ← החלק שלפני ה-@ באימייל ← "משתמש"
function friendlyName(u) {
	const full = [u?.firstname, u?.lastname].filter(Boolean).join(' ').trim();
	const real = String(u?.name || u?.displayName || u?.display_name || full || u?.username || '').trim();
	if (real && !real.includes('@') && !isMachineUsername(real)) return real;
	const local = String(u?.email || '').split('@')[0].trim();
	if (!local) return 'משתמש';
	return local.split(/[._-]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// תמונת פרופיל: השדה ששמור ב-Strapi המשותף (מגוגל / העלאה בקהילה), ואם אין - Gravatar
// אמיתי בלבד. d=404: למי שאין Gravatar התמונה נכשלת וההדר מציג את האות הראשונה, כמו בשאר
// האתרים (identicon היה מציג תבנית אקראית במקום האות).
function avatarUrl(u) {
	const stored = u?.avatar_url || u?.picture || u?.avatar || u?.image || '';
	if (typeof stored === 'string' && stored.startsWith('http') && stored.indexOf('://') > 0) return stored;
	const email = String(u?.email || '').trim().toLowerCase();
	if (!email) return null;
	const hash = require('crypto').createHash('md5').update(email).digest('hex');
	return `https://www.gravatar.com/avatar/${hash}?s=160&d=404`;
}

// קריאה ל-Strapi עם timeout; מחזיר {ok, status, json}
async function strapiFetch(url, init) {
	const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
	let json = null;
	try { json = await r.json(); } catch { /* גוף ריק */ }
	return { ok: r.ok, status: r.status, json };
}

// ---- טפסים סלחניים: התאמה לעמודות המאגר, ניסיון חוזר ויומן כשל ----
// ב-Strapi עמודת string היא 255 תווים (text - בלי הגבלה). ערך ארוך יותר לא נדחה
// בהודעה מסודרת: מסד הנתונים נכשל, Strapi מחזיר 500 גנרי, והרשומה כולה לא נשמרת
// בגלל שדה אחד. ה-controllers ב-Strapi חותכים חלק מהשדות ל-300 (store_website, link,
// neighborhoods) - מעל העמודה - ולכן החיתוך האמיתי נעשה כאן, לפני השליחה.
const STRING_MAX = 255;

// מחלץ כתובת URL מטקסט מודבק (הודעה שלמה, "הנה הקישור: https://..."), משלים
// https:// לדומיין חשוף, ואם עדיין ארוכה מדי - בלי פרמטרי השאילתה. ריק = אין מה לשמור.
function fitUrl(raw, max = STRING_MAX) {
	const v = String(raw ?? '').trim();
	if (!v) return '';
	let url = v.match(/https?:\/\/[^\s"'<>]+/i)?.[0] || '';
	if (!url) {
		const bare = v.match(/(?:^|\s)((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s"'<>]*)?)(?=\s|$)/i)?.[1];
		if (bare) url = 'https://' + bare;
	}
	url = url.replace(/[)\].,;:!?]+$/, '');
	if (url.length > max) url = url.split(/[?#]/)[0];
	return url && url.length <= max ? url : '';
}

// מתאים את `data` במקום: קישורים (חילוץ URL) וטקסט (חיתוך ל-255).
// מחזיר רשימת שדות שהותאמו או הושמטו, כדי שהמגיש (והיומן) ידעו.
function fitLengths(data, { urls = [], texts = [] } = {}) {
	const changed = [];
	for (const k of urls) {
		if (typeof data[k] !== 'string' || !data[k].trim()) continue;
		const before = data[k];
		const after = fitUrl(before);
		data[k] = after;
		if (after !== before.trim()) changed.push(after ? `${k} (הותאם)` : `${k} (לא נשמר)`);
	}
	for (const k of texts) {
		if (typeof data[k] !== 'string' || data[k].length <= STRING_MAX) continue;
		data[k] = data[k].slice(0, STRING_MAX);
		changed.push(`${k} (נחתך)`);
	}
	return changed;
}

// הודעה שאפשר להציג למשתמש: רק מה שכבר כתוב בעברית. הודעות Strapi באנגלית
// ("Internal Server Error") לא אומרות כלום למוכר - מוחלפות בהסבר ובמה לעשות.
function hebrewOr(msg, fallback) {
	return /[\u0590-\u05FF]/.test(String(msg || '')) ? String(msg) : fallback;
}

// מזהה המשתמש מתוך ה-JWT (בלי אימות חתימה) - לצורך יומן בלבד, בלי אימייל.
function jwtUserId(req) {
	try {
		const jwt = readCookie(req.headers.cookie, 'gofreeil-auth');
		if (!jwt) return null;
		const payload = JSON.parse(Buffer.from(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
		return payload.id ?? null;
	} catch {
		return null;
	}
}

// סיכום מה נשלח, בלי תוכן אישי: אורכי השדות, מספר ואורך התמונות, מפתחות של אובייקטים.
function summarize(data) {
	const out = {};
	for (const [k, v] of Object.entries(data || {})) {
		if (v == null) out[k] = null;
		else if (typeof v === 'string') out[k] = v.length;
		else if (Array.isArray(v)) out[k] = v.map(x => (typeof x === 'string' ? x.length : x && typeof x === 'object' ? `{${Object.keys(x).length}}` : typeof x));
		else if (typeof v === 'object') out[k] = `{${Object.keys(v).join(',')}}`;
		else out[k] = typeof v;
	}
	return out;
}

// מה Strapi ענה, בקצרה: שם שגיאה, הודעה והשדות שנפסלו (בלי הערכים).
function strapiErrorBrief(r) {
	const e = r?.json?.error;
	if (!e) return { status: r?.status };
	return {
		status: r.status,
		name: e.name,
		message: String(e.message || '').slice(0, 200),
		fields: Array.isArray(e.details?.errors) ? e.details.errors.slice(0, 5).map(x => `${(x.path || []).join('.')}: ${String(x.message || '').slice(0, 100)}`) : undefined
	};
}

// כתיבה ל-Strapi: ניסיון חוזר אחד אחרי 1.5 שניות על 500/502/503 (תקלה רגעית), 4xx לא
// מנסים שוב. כל כשל נרשם ביומן עם סיכום מה נשלח - אחרת "500 גנרי" בלי דרך לדעת למה.
// timeout / רשת לא מנסים שוב (ייתכן שהכתיבה הצליחה וההזמנה/המוצר היו נוצרים פעמיים) ומוחזרים
// כ-504. מחזיר {ok, status, json, networkError?}.
async function strapiWrite(url, init, { where = 'write', summary = null, user = null, retry = true } = {}) {
	const once = async () => {
		try {
			return await strapiFetch(url, init);
		} catch (e) {
			return { ok: false, status: 504, json: null, networkError: String(e?.name || e?.message || e).slice(0, 80) };
		}
	};
	let r = await once();
	if (!r.ok && retry && [500, 502, 503].includes(r.status)) {
		console.warn(`[${where}] strapi ${r.status}, retrying once:`, JSON.stringify(strapiErrorBrief(r)));
		await new Promise(res => setTimeout(res, 1500));
		r = await once();
	}
	if (!r.ok) {
		console.error(`[${where}] write failed:`, JSON.stringify({
			method: init?.method || 'GET',
			error: r.networkError ? { status: r.status, network: r.networkError } : strapiErrorBrief(r),
			sent: summary,
			user
		}).slice(0, 1800));
	}
	return r;
}

module.exports = { STRAPI_URL, STRING_MAX, readCookie, setSharedCookie, clearSharedCookie, parseBody, authHeaders, isShopAdmin, isSuperAdminUser, isMachineUsername, friendlyName, avatarUrl, strapiFetch, fitUrl, fitLengths, hebrewOr, jwtUserId, summarize, strapiErrorBrief, strapiWrite };
