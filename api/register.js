const { STRAPI_URL, setSharedCookie, parseBody, friendlyName, avatarUrl, strapiErrorBrief } = require('./_shared');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ה-Strapi מחזיר "Email or Username are already taken" גם כשרק השם תפוס ("יוסי כהן" -
// שם נפוץ) וגם כשהאימייל רשום, ו-400 ValidationError על סיסמה/שם קצרים. פעם הכול הפך
// ל-'taken' ("כבר קיים חשבון עם המייל הזה") - הודעה שגויה לרוב הנכשלים. כאן כל סיבה
// מקבלת קוד משלה, והלקוח מציג הסבר ופעולה (ראו handleRegister ב-js/main.js).
function classify(r) {
	if (r.networkError) return 'server';
	if (r.status === 429) return 'rate';
	if (r.status >= 500) return 'server';
	const e = r.json?.error;
	const msg = String(e?.message || '').toLowerCase();
	const paths = Array.isArray(e?.details?.errors) ? e.details.errors.map(x => (x.path || []).join('.')) : [];
	if (/already taken/.test(msg)) return 'taken';
	if (paths.includes('password') || /password/.test(msg)) return /at most|too long|72/.test(msg) ? 'long_password' : 'weak_password';
	if (paths.includes('email') || /email/.test(msg)) return 'bad_email';
	if (paths.includes('username') || /username/.test(msg)) return 'bad_name';
	return 'rejected';
}
const STATUS_OF = { taken: 409, weak_password: 400, long_password: 400, bad_email: 400, bad_name: 400, rate: 429, server: 503, rejected: 400 };
const CODE_OF = { taken: 'email_taken' };

// ב-Strapi שם המשתמש הוא לפחות 3 תווים וייחודי; "דן" לא עובר. משלימים מהאימייל.
function baseUsername(name, email) {
	const local = email.split('@')[0];
	let n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
	if (n.length < 3) n = `${n} ${local}`.trim();
	if (n.length < 3) n = `${n}_user`;
	return n;
}

// הרשמה מול ה-Strapi המשותף; מצליח → שותל את העוגייה המשותפת ומחזיר את המשתמש.
module.exports = async (req, res) => {
	if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
	const body = parseBody(req);
	const email = String(body.email || '').trim().toLowerCase();
	const password = String(body.password || '');
	if (!email || !password) return res.status(400).json({ error: 'missing' });
	if (!EMAIL_RE.test(email) || email.length < 6) return res.status(400).json({ error: 'bad_email' });
	if (password.length < 6) return res.status(400).json({ error: 'weak_password' });
	// Strapi (bcrypt) דוחה סיסמה מעל 72 בתים - ובעברית כל אות היא 2 בתים
	if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'long_password' });

	const attempt = async username => {
		try {
			const r = await fetch(STRAPI_URL + '/api/auth/local/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username, email, password }),
				signal: AbortSignal.timeout(15_000)
			});
			let json = null;
			try { json = await r.json(); } catch { /* גוף ריק */ }
			return { ok: r.ok, status: r.status, json };
		} catch (e) {
			return { ok: false, status: 504, json: null, networkError: String(e?.name || e?.message || e).slice(0, 80) };
		}
	};

	const base = baseUsername(body.name, email);
	let username = base;
	let r = await attempt(username);
	let retried = false;
	let suffixed = false;
	for (let i = 0; i < 3 && !r.ok; i++) {
		const why = classify(r);
		// תקלת שרת רגעית (5xx): ניסיון חוזר אחד. timeout לא - ייתכן שהחשבון כבר נוצר.
		if (why === 'server' && !r.networkError && !retried) {
			retried = true;
			console.warn('[auth-log] register 5xx, retrying once:', JSON.stringify(strapiErrorBrief(r)));
			await sleep(1500);
			r = await attempt(username);
			continue;
		}
		// "תפוס": אולי רק השם. ניסיון שני עם סיומת - ואם גם הוא תפוס, האימייל רשום.
		if (why === 'taken' && !suffixed) {
			suffixed = true;
			username = `${base} ${Math.floor(1000 + Math.random() * 9000)}`;
			r = await attempt(username);
			continue;
		}
		break;
	}

	if (!r.ok) {
		const why = classify(r);
		// בלי אימייל וסיסמה ביומן - רק הסיבה ומה Strapi ענה
		console.warn('[auth-log] register failed:', JSON.stringify({ reason: why, suffixed, nameLen: String(body.name || '').trim().length, error: r.networkError ? { network: r.networkError } : strapiErrorBrief(r) }));
		return res.status(STATUS_OF[why] || 400).json({ error: CODE_OF[why] || why });
	}
	const data = r.json;
	if (!data?.jwt || !data?.user) {
		// החשבון נוצר אבל אין טוקן (למשל נדרש אישור במייל) - לא שותלים עוגייה ריקה
		console.error('[auth-log] register ok but no jwt in response');
		return res.status(503).json({ error: 'no_session' });
	}
	setSharedCookie(res, data.jwt);
	return res.status(200).json({ user: { name: friendlyName(data.user), email: data.user.email, avatar: avatarUrl(data.user) } });
};
