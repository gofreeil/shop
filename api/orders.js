const { STRAPI_URL, parseBody, authHeaders, isShopAdmin, strapiFetch, strapiWrite, hebrewOr, summarize, jwtUserId } = require('./_shared');

// הזמנות החנות - פרוקסי ל-shop-orders ב-Strapi המשותף
// (community-backend/src/api/shop-order). ההתראות על כל רכישה (מנהלים: תיבה +
// SMS + מייל; מוכרים: מייל אספקה; לקוח: אישור) נשלחות שם ב-afterCreate.
//
//   POST /api/orders           יצירת הזמנה מהצ'קאאוט (ציבורי)
//   GET  /api/orders?mine=1    ההזמנות של המשתמש המחובר (דף החשבון)
//   GET  /api/orders?seller=1  ההזמנות שכוללות מוצר של המשתמש המחובר (לוח המכוונים של המוכר)
//   GET  /api/orders?all=1     כל ההזמנות לפאנל (מנהל חנות בלבד)
//   PUT  /api/orders           עדכון סטטוס / הערה (מנהל חנות בלבד)
//   PUT  /api/orders?cancel=1  הלקוח מבטל הזמנה שלו כל עוד היא חדשה
//   PUT  /api/orders?seller=1  המוכר מסמן אספקה (אושרה/נשלחה/נמסרה) + מספר מעקב לפריטים שלו
const ENDPOINT = STRAPI_URL + '/api/shop-orders';

module.exports = async (req, res) => {
	try {
		if (req.method === 'POST') {
			const b = parseBody(req);
			const items = Array.isArray(b.items) ? b.items.slice(0, 50).map(it => ({
				id: Number(it.id) || 0,
				name: String(it.name || '').slice(0, 120),
				price: Number(it.price) || 0,
				qty: Number(it.qty) || 1,
				emoji: String(it.emoji || '').slice(0, 8),
				seller_document_id: it.seller_document_id ? String(it.seller_document_id).slice(0, 60) : null,
			})) : [];
			const data = {
				customer_name: b.customer_name, customer_email: b.customer_email, customer_phone: b.customer_phone,
				customer_address: b.customer_address, customer_city: b.customer_city, customer_zip: b.customer_zip,
				note: b.note, payment_method: b.payment_method, items,
			};
			const r = await strapiWrite(ENDPOINT, { method: 'POST', headers: authHeaders(req), body: JSON.stringify({ data }) }, { where: 'orders POST', summary: summarize(data), user: jwtUserId(req) });
			if (!r.ok) {
				// הודעות Strapi באנגלית ("Internal Server Error") לא מוצגות ללקוח
				const msg = hebrewOr(r.json?.error?.message, r.status >= 500 ? 'שליחת ההזמנה נכשלה בשרת. העגלה והפרטים שמורים - נסו שוב בעוד רגע.' : 'ההזמנה נכשלה');
				return res.status(r.status >= 500 ? 502 : r.status).json({ error: msg });
			}
			return res.status(200).json({ order: r.json?.data ?? null });
		}

		if (req.method === 'GET') {
			// המלצות "רכשו גם" - ציבורי, מזהי מוצרים וספירות בלבד, ממוטמן
			if (req.query?.related) {
				const ids = String(req.query.related).split(',').map(s => parseInt(s, 10)).filter(n => n > 0).slice(0, 20).join(',');
				const r = await strapiFetch(`${ENDPOINT}/related?ids=${encodeURIComponent(ids)}`, { headers: { 'Content-Type': 'application/json' } });
				res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
				return res.status(200).json({ related: r.ok ? (r.json?.data ?? {}) : {} });
			}
			// היסטוריית ההזמנות של המשתמש המחובר (לפי המשתמש או האימייל; ה-controller מסנן)
			if (req.query?.mine) {
				const r = await strapiFetch(ENDPOINT + '/mine', { headers: authHeaders(req) });
				if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 401 : 502).json({ error: r.status === 401 || r.status === 403 ? 'נדרשת התחברות' : 'failed' });
				return res.status(200).json({ items: r.json?.data ?? [] });
			}
			// ההזמנות שכוללות מוצר של המוכר המחובר (לוח המכוונים שלו) - הפריטים שלא שלו כבר סוננו בשרת
			if (req.query?.seller) {
				const r = await strapiFetch(ENDPOINT + '/mine-seller', { headers: authHeaders(req) });
				if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 401 : 502).json({ error: r.status === 401 || r.status === 403 ? 'נדרשת התחברות' : 'failed' });
				return res.status(200).json({ items: r.json?.data ?? [] });
			}
			if (!req.query?.all) return res.status(400).json({ error: 'bad request' });
			if (!(await isShopAdmin(req))) return res.status(403).json({ error: 'forbidden' });
			const r = await strapiFetch(ENDPOINT + '?sort=createdAt:desc&pagination[pageSize]=200', { headers: authHeaders(req) });
			if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 403 : 502).json({ error: 'forbidden' });
			return res.status(200).json({ items: r.json?.data ?? [] });
		}

		if (req.method === 'PUT') {
			const b = parseBody(req);
			const documentId = String(b.documentId || '').trim();
			if (!documentId) return res.status(400).json({ error: 'missing id' });
			// הלקוח מבטל הזמנה שלו (Strapi אוכף בעלות ושההזמנה עוד חדשה). הענף הזה ישב בטעות בתוך
			// ה-GET (ופנה ל-documentId שלא הוגדר שם), ולכן "ביטול ההזמנה" בחשבון נפל תמיד.
			if (req.query?.cancel) {
				const r = await strapiWrite(`${ENDPOINT}/mine/${encodeURIComponent(documentId)}/cancel`, { method: 'PUT', headers: authHeaders(req), body: JSON.stringify({}) }, { where: 'orders cancel', summary: { documentId: documentId.length }, user: jwtUserId(req) });
				if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 403 : r.status === 400 ? 400 : 502).json({ error: hebrewOr(r.json?.error?.message, 'failed') });
				return res.status(200).json({ order: r.json?.data ?? null });
			}
			if (req.query?.seller) {
				const data = {};
				if (['new', 'confirmed', 'shipped', 'completed'].includes(b.status)) data.status = b.status;
				if (typeof b.tracking === 'string') data.tracking = b.tracking.slice(0, 120);
				const r = await strapiWrite(`${ENDPOINT}/mine-seller/${encodeURIComponent(documentId)}`, { method: 'PUT', headers: authHeaders(req), body: JSON.stringify({ data }) }, { where: 'orders PUT seller', summary: summarize(data), user: jwtUserId(req) });
				if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 403 : r.status === 400 ? 400 : 502).json({ error: hebrewOr(r.json?.error?.message, 'failed') });
				return res.status(200).json({ order: r.json?.data ?? null });
			}
			const data = {};
			if (['new', 'confirmed', 'shipped', 'completed', 'cancelled'].includes(b.status)) data.status = b.status;
			if (typeof b.admin_note === 'string') data.admin_note = b.admin_note.slice(0, 2000);
			const r = await strapiWrite(`${ENDPOINT}/${encodeURIComponent(documentId)}`, { method: 'PUT', headers: authHeaders(req), body: JSON.stringify({ data }) }, { where: 'orders PUT', summary: summarize(data), user: jwtUserId(req) });
			if (!r.ok) return res.status(r.status === 401 || r.status === 403 ? 403 : 502).json({ error: hebrewOr(r.json?.error?.message, 'failed') });
			return res.status(200).json({ order: r.json?.data ?? null });
		}

		return res.status(405).json({ error: 'method' });
	} catch (e) {
		console.error('[orders] unexpected:', req.method, String(e?.stack || e).slice(0, 600));
		return res.status(500).json({ error: 'server' });
	}
};
