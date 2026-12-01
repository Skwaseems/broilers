import { listDocuments, addDocument, getDocument, setDocument, deleteDocument, commitWrites, queryDocuments } from "./firestore.js";
import { verifyFirebaseIdToken } from "./verifyIdToken.js";
import { staffRoute, requireStaff, isManager } from "./staff.js";
import { isEmailAdmin, emailStatus, sendCatalogueEmails, emailUnsubscribe } from "./email.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const MAX_CARDS_PER_CAROUSEL = 10; // Meta's hard limit for carousel templates
const MAX_CATALOGUE_ITEMS = 15;
const MAX_CARD_TEXT = 160; // Meta's limit for a carousel card body
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const SEND_BATCH_MAX = 10; // keeps each request under Cloudflare's free-plan subrequest cap

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function isAllowedEmail(env, email) {
  const allowed = (env.ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return !!email && allowed.includes(email.toLowerCase());
}

async function requireAuthorizedUser(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  const idToken = authHeader.replace(/^Bearer\s+/i, "");
  if (!idToken) throw new Error("Missing Authorization header");
  const payload = await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID);
  // Admin ID + password sessions (staff.js): allowed while the account is on. Logs such as
  // sentBy / decidedBy show them as "Name (id)".
  if (payload.sb_user) {
    const staff = await requireStaff(env, payload);
    return { ...payload, staff, email: staff.name ? `${staff.name} (${staff.id})` : staff.id, email_verified: false };
  }
  if (!payload.email_verified || !isAllowedEmail(env, payload.email)) {
    throw new Error("Email not authorized");
  }
  return payload;
}

async function graph(env, path, init = {}) {
  const res = await fetch(`${GRAPH}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, ...(init.headers || {}) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error((data.error && (data.error.error_user_msg || data.error.message)) || JSON.stringify(data));
  return data;
}

// ---- WhatsApp usage (Admin → Send): delivered messages and Meta's approximate charges, without
// GST. Today and this month in Indian time. Meta has no API for the balance or for adding funds.
const IST_SECONDS = 5.5 * 3600;
async function whatsappUsage(env, now = Date.now()) {
  const nowS = Math.floor(now / 1000);
  const ist = new Date((nowS + IST_SECONDS) * 1000);
  const today = Math.floor((nowS + IST_SECONDS) / 86400) * 86400 - IST_SECONDS;
  const month = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) / 1000 - IST_SECONDS;
  const fields = `pricing_analytics.start(${month}).end(${nowS}).granularity(DAILY).metric_types(COST,VOLUME).dimensions(PRICING_CATEGORY,PRICING_TYPE)`;
  const data = await graph(env, `${env.META_WABA_ID}?fields=${encodeURIComponent(fields)}`);
  const blocks = (data.pricing_analytics && data.pricing_analytics.data) || [];
  const points = blocks.flatMap((b) => b.data_points || []).filter((p) => p.start >= month);
  const total = (list) => ({
    messages: list.filter((p) => p.cost > 0).reduce((sum, p) => sum + (p.volume || 0), 0), // free ones aren't charged
    cost: Math.round(list.reduce((sum, p) => sum + (p.cost || 0), 0) * 100) / 100,
  });
  return { today: total(points.filter((p) => p.start >= today)), month: total(points) };
}

// ---- WhatsApp balance (Admin -> Send). Meta has no API for it, so an admin types the figure from
// Billing (settings/whatsapp_balance) and this subtracts what Meta has charged since, plus 18% GST.
// Meta deducts a day's charges the next day, so the typed figure doesn't include that day's sends yet:
// counting starts at the beginning of the day (Indian time) it was typed.
const WHATSAPP_GST = 1.18;
async function whatsappCostSince(env, since, nowS) {
  const fields = `pricing_analytics.start(${since}).end(${nowS}).granularity(DAILY).metric_types(COST,VOLUME).dimensions(PRICING_CATEGORY,PRICING_TYPE)`;
  const data = await graph(env, `${env.META_WABA_ID}?fields=${encodeURIComponent(fields)}`);
  const blocks = (data.pricing_analytics && data.pricing_analytics.data) || [];
  return blocks.flatMap((b) => b.data_points || []).filter((p) => p.start >= since).reduce((sum, p) => sum + (p.cost || 0), 0);
}
async function whatsappBalance(env, now = Date.now()) {
  const saved = await getDocument(env, "settings", "whatsapp_balance");
  if (!saved || typeof saved.amount !== "number") return { known: false };
  const spent = (await whatsappCostSince(env, saved.since, Math.floor(now / 1000))) * WHATSAPP_GST;
  return { known: true, at: saved.at, left: Math.max(0, Math.round((saved.amount - spent) * 100) / 100) };
}
async function setWhatsappBalance(env, amount, now = Date.now()) {
  const nowS = Math.floor(now / 1000);
  const since = Math.floor((nowS + IST_SECONDS) / 86400) * 86400 - IST_SECONDS;
  await setDocument(env, "settings", "whatsapp_balance", { amount, since, at: new Date(now).toISOString() });
  return whatsappBalance(env, now);
}

// ---- Removing a number from every record (Admin → Users, main admin only) ----
// hidden_numbers holds only a hash of each removed number and has no client access (no rule in
// firestore.rules). The webhook then ignores that number, so it doesn't come back into the Inbox,
// the delivery records or the customer list. Numbers never go in this public repo.
const PURGE_FIELDS = { whatsapp_customers: "phone", whatsapp_inbox: "from", whatsapp_status_log: "recipient", whatsapp_send_log: "to", whatsapp_pending: "to", whatsapp_autoreply: "id", form_customers: "mobile" };
const lastTen = (v) => String(v || "").replace(/\D/g, "").slice(-10);
async function numberKey(phone) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(lastTen(phone)));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
let hiddenCache = { at: 0, ids: new Set() };
async function isHiddenNumber(env, phone) {
  if (Date.now() - hiddenCache.at > 60000) {
    const docs = await listDocuments(env, "hidden_numbers").catch(() => null);
    if (docs) hiddenCache = { at: Date.now(), ids: new Set(docs.map((d) => d.id)) };
  }
  return hiddenCache.ids.size > 0 && hiddenCache.ids.has(await numberKey(phone));
}

// Without confirm it only counts; with confirm it deletes, permanently.
async function purgeNumber(env, mobile, confirm) {
  const writes = [], found = {}, mediaIds = [];
  for (const [collection, field] of Object.entries(PURGE_FIELDS)) {
    const matches = (await listDocuments(env, collection)).filter((d) => lastTen(d[field]) === mobile);
    found[collection] = matches.length;
    matches.forEach((d) => writes.push({ delete: [collection, d.id] }));
    if (collection === "whatsapp_inbox") matches.forEach((d) => { if (d.media && d.media.id) mediaIds.push(String(d.media.id)); });
  }
  const application = await getDocument(env, "credit_applications", mobile).catch(() => null);
  found.credit_applications = application ? 1 : 0;
  if (application) writes.push({ delete: ["credit_applications", mobile] });

  // Website visits (Admin → Visitors) that carry this number: the visit goes too.
  const visits = await queryDocuments(env, "site_visits", "mobile", mobile).catch(() => []);
  found.site_visits = visits.length;
  visits.forEach((d) => writes.push({ delete: ["site_visits", d.id] }));

  const rates = await getDocument(env, "customer_rates", mobile).catch(() => null);
  found.customer_rates = rates ? 1 : 0;
  if (rates) writes.push({ delete: ["customer_rates", mobile] });

  const credit = await getDocument(env, "settings", "credit").catch(() => null);
  const customers = credit && Array.isArray(credit.customers) ? credit.customers : [];
  const kept = customers.filter((c) => lastTen(c && c.mobile) !== mobile);
  found.credit_list = customers.length - kept.length;
  if (found.credit_list) writes.push({ update: ["settings", "credit", { customers: kept }] });

  // Activity entries keep what was done; only the number goes.
  const pattern = new RegExp("(?<!\\d)(?:\\+?91[\\s-]?)?" + mobile.split("").join("[\\s-]?") + "(?!\\d)", "g");
  const clean = (t) => String(t).replace(pattern, "(removed)");
  found.activity_log = 0;
  for (const d of await listDocuments(env, "activity_log")) {
    const changes = Array.isArray(d.changes) ? d.changes : [];
    const action = clean(d.action || "");
    const cleaned = changes.map(clean);
    if (action === (d.action || "") && cleaned.every((c, i) => c === String(changes[i]))) continue;
    found.activity_log++;
    writes.push({ update: ["activity_log", d.id, { action, changes: cleaned }] });
  }

  const total = Object.values(found).reduce((sum, n) => sum + n, 0);
  if (!confirm) return { found, total, removed: false };
  writes.push({ set: ["hidden_numbers", await numberKey(mobile), { at: new Date().toISOString() }] });
  await commitWrites(env, writes);
  for (const slot of KYC_SLOTS) await env.CATALOGUE_IMAGES.delete(kycKey(mobile, slot));
  for (const id of mediaIds) await env.CATALOGUE_IMAGES.delete(mediaKey(id)); // their photos / voice notes
  hiddenCache = { at: 0, ids: new Set() };
  return { found, total, removed: true };
}

// ---- Customers who sent the order form, for Admin → Customer rates. Separate from
// whatsapp_customers: sending the form isn't agreeing to receive the catalogue. ----
const FORM_CUSTOMERS_MAX = 3000; // stops a flood of fake numbers filling the free database
// The form's Rate Selection values (English option values) -> Admin -> Rates -> Rate type.
const FORM_RATE_TYPES = { "Daily Market Published Rate": "daily", "Weekly Fixed Rate": "weekly", "Monthly Fixed Rate": "monthly", "Annually Fixed Rate": "annual" };
// ---- Daily market rate pricing (customers whose rate type is "daily") ----
// rate_settings/today = { paper, lifting, day }; rate_settings/formulas = { lines: [{ name, product, base, mult[3], add[3] }] }.
// price = base rate x mult + add (base: paper | lifting), or add alone (base: fixed). Each customer has a level 1-3;
// an empty level uses the one before it. Rounded to the rupee. The first line linked to a product wins.
function dailyPick(arr, level) {
  for (let i = level - 1; i >= 0; i--) {
    const v = Array.isArray(arr) ? arr[i] : null;
    if (v !== null && v !== undefined && v !== "" && !isNaN(Number(v))) return Number(v);
  }
  return null;
}
export function dailyPrice(line, level, paper, lifting) {
  if (!line) return null;
  const add = dailyPick(line.add, level);
  if (line.base === "fixed") return add > 0 ? Math.round(add) : null;
  const base = line.base === "lifting" ? Number(lifting) : Number(paper);
  if (!(base > 0)) return null;
  const mult = dailyPick(line.mult, level);
  const v = base * (mult === null ? 1 : mult) + (add || 0);
  return v > 0 ? Math.round(v) : null;
}
// The owner's rate sheet lives in the Worker secret RATE_SHEET ({ lines: [...] }), never in the public repo.
// Firestore rate_settings/formulas (saved from Admin) takes over once it has lines.
function rateSheetDefault(env) {
  try { const v = JSON.parse(env.RATE_SHEET || "{}"); return Array.isArray(v.lines) ? v.lines : []; } catch (e) { return []; }
}
async function rateFormulas(env) {
  const doc = await getDocument(env, "rate_settings", "formulas").catch(() => null);
  return doc && Array.isArray(doc.lines) && doc.lines.length ? doc : { lines: rateSheetDefault(env) };
}
// Same people as canSetRates() in firestore.rules.
function canSetRatesUser(user) {
  return user.sb_role === "main" || ["admin", "hanif"].includes(String(user.sb_user || "").toLowerCase())
    || (!user.sb_user && ["sharhanbroilerplant@gmail.com", "waseemshaikh597@gmail.com", "bagbanhanif@gmail.com"].includes(String(user.email || "").toLowerCase()));
}

// User rights (Admin → Users → Rights): same as hasRight() in firestore.rules. admin_rights/{admin ID or
// Google email} = {rights: [...]}; the main admin and the owner have all; no entry = the access from before.
const RIGHTS_DEFAULT = ["send", "inbox", "credit", "products", "whatsapp", "orders", "website"];
const RIGHTS_ALL = [...RIGHTS_DEFAULT, "rates", "visitors"];
async function rightsOf(env, user) {
  if (isManager(env, user)) return RIGHTS_ALL;
  const who = user.sb_user ? String(user.sb_user) : String(user.email || "");
  const doc = who ? await getDocument(env, "admin_rights", who).catch(() => null) : null;
  if (doc && Array.isArray(doc.rights)) return doc.rights.filter((r) => RIGHTS_ALL.includes(r));
  return canSetRatesUser(user) ? RIGHTS_ALL : RIGHTS_DEFAULT;
}
// Which right each admin route needs (any one of them).
const ROUTE_RIGHTS = {
  "/usage": ["send"], "/balance": ["send"], "/balance-set": ["send"], "/send-catalogue": ["send"],
  "/inbox": ["inbox", "send"], "/chat-send": ["inbox"], "/kyc-delete": ["credit"], "/rate-sheet": ["rates"],
  "/rates-send": ["rates"], "/rates-template": ["rates"],
  "/catalogue-submit": ["send", "whatsapp"], "/products-submit": ["send", "whatsapp"], "/text-submit": ["send", "whatsapp"],
  "/photo-submit": ["send", "whatsapp"], "/pick-submit": ["send", "whatsapp"], "/commerce-sync": ["products", "send", "whatsapp"],
};
function routeRights(path) {
  if (ROUTE_RIGHTS[path]) return ROUTE_RIGHTS[path];
  if (path.startsWith("/kyc/")) return ["credit"];
  if (path.startsWith("/media/")) return ["inbox", "send"];
  if (path.startsWith("/catalogue-image/")) return ["products", "send", "website", "credit"];
  return null;
}
export function dailyRates(formulas, today, level) {
  const out = {};
  for (const line of (formulas && formulas.lines) || []) {
    if (!line || !line.product || out[line.product]) continue;
    const p = dailyPrice(line, level, today && today.paper, today && today.lifting);
    if (p) out[line.product] = { fresh: p, frozen: p };
  }
  return out;
}

async function noteFormCustomer(env, request) {
  const body = await request.json().catch(() => ({}));
  const mobile = String(body.mobile || "").replace(/\D/g, "").slice(-10);
  const name = String(body.name || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 100);
  if (!/^[6-9][0-9]{9}$/.test(mobile) || !name) return json({ error: "details" }, 400);
  if (await isHiddenNumber(env, mobile)) return json({ ok: true });
  const prev = await getDocument(env, "form_customers", mobile).catch(() => null);
  if (!prev && (await listDocuments(env, "form_customers")).length >= FORM_CUSTOMERS_MAX) return json({ error: "busy" }, 429);
  const at = new Date().toISOString();
  const rateType = FORM_RATE_TYPES[String(body.rate || "")] || (prev && prev.rateType) || "";
  await setDocument(env, "form_customers", mobile, { mobile, name, rateType, firstAt: (prev && prev.firstAt) || at, lastAt: at });
  return json({ ok: true });
}

// ---- Website visits (Admin → Visitors), from assets/track.js. One document per visit (site_visits/{sid}),
// rewritten with the visit so far each time, so no reads. City and network come from Cloudflare; the IP isn't kept.
// A name and mobile come only from a phone that has sent the order form. ----
const TRACK_BOTS = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|whatsapp\//i;
const trackHits = new Map(); // ip -> { n, at }: a light per-isolate limit against floods
function deviceOf(ua) {
  const device = /iPad/.test(ua) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet")
    : /Windows/.test(ua) ? "Windows PC" : /Macintosh/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux PC" : "Other";
  const browser = /Instagram/.test(ua) ? "Instagram app" : /FBAN|FBAV|FB_IAB/.test(ua) ? "Facebook app" : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /EdgA?\/|Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome"
    : /Safari/.test(ua) ? "Safari" : "";
  return { device, browser };
}
async function trackVisit(env, request) {
  const ua = request.headers.get("User-Agent") || "";
  if (TRACK_BOTS.test(ua)) return json({ ok: true });
  const raw = await request.text();
  if (raw.length > 16000) return json({ error: "too big" }, 413);
  let b;
  try { b = JSON.parse(raw); } catch (e) { return json({ error: "bad" }, 400); }
  const ID = /^[a-z0-9]{10,24}$/;
  if (!b || !ID.test(b.sid) || !ID.test(b.vid)) return json({ error: "bad" }, 400);

  const ip = request.headers.get("CF-Connecting-IP") || "";
  const now = Date.now();
  const hit = trackHits.get(ip);
  if (hit && now - hit.at < 600000) { if (++hit.n > 60) return json({ error: "busy" }, 429); }
  else { if (trackHits.size > 5000) trackHits.clear(); trackHits.set(ip, { n: 1, at: now }); }

  const txt = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
  const start = Math.min(now, Math.max(now - 12 * 3600000, Number(b.start) || now));
  const ev = (Array.isArray(b.ev) ? b.ev : []).slice(-60)
    .map((x) => ({ t: Math.max(0, Math.min(43200, Math.round(Number(x && x.t) || 0))), e: txt(x && x.e, 12), d: txt(x && x.d, 80) }))
    .filter((x) => /^[a-z]{2,12}$/.test(x.e));
  let name = "", mobile = "";
  if (b.who && typeof b.who === "object") {
    const m = lastTen(b.who.mobile);
    if (/^[6-9][0-9]{9}$/.test(m) && !(await isHiddenNumber(env, m))) { mobile = m; name = txt(b.who.name, 80); }
  }
  const cf = request.cf || {};
  const { device, browser } = deviceOf(ua);
  await setDocument(env, "site_visits", b.sid, {
    sid: b.sid, vid: b.vid, n: Math.max(1, Math.min(9999, Math.round(Number(b.n) || 1))),
    day: new Date(start + 330 * 60000).toISOString().slice(0, 10), // India date
    start: new Date(start).toISOString(), last: new Date(now).toISOString(), secs: Math.round((now - start) / 1000),
    src: txt(b.src, 40), ev, name, mobile, device, browser, w: Math.max(0, Math.min(9999, Math.round(Number(b.w) || 0))), lang: txt(b.lang, 4),
    city: txt(cf.city, 60), region: txt(cf.region, 60), country: txt(cf.country, 4), isp: txt(cf.asOrganization, 60),
  });
  return json({ ok: true });
}

// ---- Credit approval (Admin → Payments & credit, stored in settings/credit) ----

// Cached per isolate for a minute, so repeated checks don't each cost a Firestore read.
let creditCache = { at: 0, set: new Map() }; // mobile -> credit days the admin entered
async function creditMobiles(env) {
  if (Date.now() - creditCache.at < 60000) return creditCache.set;
  const doc = await getDocument(env, "settings", "credit").catch(() => null);
  const list = doc && Array.isArray(doc.customers) ? doc.customers : [];
  const set = new Map(list.map((c) => [String((c && c.mobile) || "").replace(/\D/g, "").slice(-10), String((c && c.days) || "")]).filter(([m]) => m.length === 10));
  creditCache = { at: Date.now(), set };
  return set;
}

// ---- Credit applications (eKYC): from the order form the customer fills the KYC form, uploads
// document photos, takes a selfie and signs; an admin checks them in Admin → Payments & credit
// and approves or rejects. Photos live in KV under kyc:<mobile>:<slot> and are only ever served
// to admins. "business" is only on applications made before Udyam and the cheque were asked for.
const KYC_SLOTS = ["aadhaar_front", "aadhaar_back", "pan", "udyam", "cheque", "selfie", "signature", "business"];
const KYC_REQUIRED = ["aadhaar_front", "pan", "udyam", "cheque", "selfie", "signature"];
// eKYC is switched off (no EKYC="on" in wrangler.toml, SB_EKYC in index.html): the simple photo form.
const KYC_BASIC_SLOTS = ["aadhaar_front", "aadhaar_back", "pan", "business"];
const KYC_BASIC_REQUIRED = ["aadhaar_front", "pan", "business"];
// The wording the customer agreed to is kept on the application. Same text as the order form.
const KYC_DECLARATION = "I hereby declare that the details furnished above are true and correct to the best of my knowledge and belief and I undertake to inform SHARHAN BROILERS of any changes therein, immediately. In case any of the above information is found to be false or untrue or misleading or misrepresenting, I am aware that I may be held liable for it.";
const KYC_TERMS = "We may deposit the check that was obtained from you with the same outstanding amount in the bank if the client fails to make the payment within the time line or due to any other reason.";
const KYC_MAX_BYTES = 1024 * 1024; // the form shrinks photos to ~300 KB before upload
const KYC_MAX_PENDING = 100; // stops a flood of fake applications filling the free KV store
const kycKey = (mobile, slot) => `kyc:${mobile}:${slot}`;

async function creditApply(env, request) {
  const form = await request.formData().catch(() => null);
  if (!form) return json({ error: "Invalid form" }, 400);
  const text = (k, max) => String(form.get(k) || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, max);
  const mobile = String(form.get("mobile") || "").replace(/\D/g, "").slice(-10);
  const ekyc = env.EKYC === "on";
  const app = {
    mobile,
    name: text("name", 100),
    owner: text("owner", 100),
    contact: text("contact", 100),
    location: text("location", 200),
    lang: text("lang", 5),
    ...(ekyc ? {
      applicant: text("applicant", 100),
      pan: text("panNo", 10).toUpperCase(),
      aadhaarLast4: text("aadhaarLast4", 4),
      email: text("email", 120),
      selfieStamp: text("selfieStamp", 40),
      selfieMode: form.get("selfieMode") === "live" ? "live" : "file",
    } : {}),
  };
  if (mobile.length !== 10 || !/^[6-9]/.test(mobile)) return json({ error: "mobile" }, 400);
  if (!app.name) return json({ error: "name" }, 400);
  if (ekyc && !app.applicant) return json({ error: "applicant" }, 400);
  if (ekyc && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(app.pan)) return json({ error: "pan" }, 400);
  if (ekyc && !/^[0-9]{4}$/.test(app.aadhaarLast4)) return json({ error: "aadhaar" }, 400);
  if (ekyc && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(app.email)) return json({ error: "email" }, 400);
  if (form.get("consent") !== "yes" || (ekyc && form.get("terms") !== "yes")) return json({ error: "consent" }, 400);
  if ((await creditMobiles(env)).has(mobile)) return json({ status: "approved" });

  const files = {};
  for (const slot of ekyc ? KYC_SLOTS : KYC_BASIC_SLOTS) {
    const f = form.get(slot);
    if (!f || typeof f === "string" || !f.size) continue;
    const bytes = await f.arrayBuffer();
    const head = new Uint8Array(bytes.slice(0, 3));
    if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) return json({ error: "type", slot }, 400);
    if (bytes.byteLength > KYC_MAX_BYTES) return json({ error: "size", slot }, 400);
    files[slot] = bytes;
  }
  const missing = (ekyc ? KYC_REQUIRED : KYC_BASIC_REQUIRED).filter((s) => !files[s]);
  if (missing.length) return json({ error: "missing", slots: missing }, 400);

  const prev = await getDocument(env, "credit_applications", mobile).catch(() => null);
  if (!prev || prev.status !== "pending") {
    const pending = (await listDocuments(env, "credit_applications")).filter((a) => a.status === "pending").length;
    if (pending >= KYC_MAX_PENDING) return json({ error: "busy" }, 429);
  }
  for (const slot of KYC_SLOTS) {
    if (files[slot]) await env.CATALOGUE_IMAGES.put(kycKey(mobile, slot), files[slot]);
    else await env.CATALOGUE_IMAGES.delete(kycKey(mobile, slot)); // a re-application replaces the old set
  }
  const at = new Date().toISOString();
  await setDocument(env, "credit_applications", mobile, {
    ...app, docs: Object.keys(files), status: "pending", submittedAt: at, consentAt: at,
    ...(ekyc ? {
      declaration: KYC_DECLARATION, terms: KYC_TERMS, signedAt: at,
      signedIp: String(request.headers.get("CF-Connecting-IP") || "").slice(0, 45),
      signedDevice: String(request.headers.get("User-Agent") || "").slice(0, 200),
    } : {}),
    reapplied: !!prev, previousStatus: prev ? prev.status || "" : "",
  });
  return json({ status: "pending" });
}

async function creditStatus(env, mobile) {
  const approved = await creditMobiles(env);
  if (approved.has(mobile)) return { approved: true, application: "approved", days: approved.get(mobile) };
  const app = await getDocument(env, "credit_applications", mobile).catch(() => null);
  return { approved: false, application: app ? app.status || "" : "" };
}

// ---- WhatsApp webhook (Meta -> us) ----

// "🛒 Order: 2 × curry-cut (₹350/kg), 1 × drumstick (₹320/kg)" + any note the customer typed.
function orderText(order) {
  if (!order || !Array.isArray(order.product_items)) return null;
  const lines = order.product_items.map((p) => `${p.quantity} × ${p.product_retailer_id}` + (p.item_price ? ` (₹${p.item_price}/kg)` : ""));
  return "🛒 Order: " + lines.join(", ") + (order.text ? ` — “${order.text}”` : "");
}

// ---- Customers' photos, voice notes, videos and documents (Admin → Inbox chats, 30 Nov 2026) ----
// Meta gives a media id; the file is fetched with our token and kept in KV (media:<id>, 180 days) so it still opens
// after Meta's copy is gone. Served only to admins with the Inbox or Send right (/media/<id>).
const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const MEDIA_TTL = 180 * 24 * 3600;
const mediaKey = (id) => "media:" + id;
async function mediaFile(env, id) {
  const kept = await env.CATALOGUE_IMAGES.getWithMetadata(mediaKey(id), "arrayBuffer");
  if (kept && kept.value) return { bytes: kept.value, mime: (kept.metadata && kept.metadata.mime) || "application/octet-stream" };
  const info = await graph(env, id);
  if (!info.url) throw new Error("WhatsApp no longer has this file.");
  if (info.file_size > MEDIA_MAX_BYTES) throw new Error("The file is larger than 20 MB.");
  const res = await fetch(info.url, { headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}` } });
  if (!res.ok) throw new Error("Couldn't download the file from WhatsApp (" + res.status + ").");
  const bytes = await res.arrayBuffer();
  const mime = String(info.mime_type || res.headers.get("Content-Type") || "application/octet-stream").split(";")[0];
  if (bytes.byteLength <= MEDIA_MAX_BYTES) await env.CATALOGUE_IMAGES.put(mediaKey(id), bytes, { expirationTtl: MEDIA_TTL, metadata: { mime } });
  return { bytes, mime };
}

function extractIncomingMessages(payload) {
  const out = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const msg of value.messages || []) {
        const contact = (value.contacts || [])[0];
        // Photo, voice note, document...: Meta sends an id to fetch it with; kept for the Inbox chat view.
        const m = ["image", "audio", "video", "document", "sticker"].includes(msg.type) ? msg[msg.type] || {} : null;
        out.push({
          from: msg.from,
          name: contact?.profile?.name || null,
          type: msg.type,
          text: msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || orderText(msg.order) || (m && m.caption) || null,
          media: m && m.id ? { id: m.id, mime: m.mime_type || "", filename: m.filename || "", voice: !!m.voice } : null,
          payload: msg.button?.payload || null, // e.g. the item id behind a catalogue card's "Enquire Now"
          order: msg.order || null, // cart sent from a product card's View screen
          waMessageId: msg.id,
          timestamp: new Date(parseInt(msg.timestamp, 10) * 1000).toISOString(),
          receivedAt: new Date().toISOString(),
        });
      }
    }
  }
  return out;
}

function extractStatuses(payload) {
  const out = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const st of value.statuses || []) {
        out.push({
          waMessageId: st.id,
          recipient: st.recipient_id,
          status: st.status,
          errors: st.errors || null,
          timestamp: new Date(parseInt(st.timestamp, 10) * 1000).toISOString(),
          receivedAt: new Date().toISOString(),
        });
      }
    }
  }
  return out;
}

// ---- Catalogue ----

function imageKey(slug) {
  return "img:" + slug;
}

function isValidSlug(slug) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 60;
}

// Carousels need 2–10 cards, so 15 items go out as 10 + 5 (and 11 as 9 + 2).
function splitIntoCarousels(items) {
  const n = items.length;
  if (n <= MAX_CARDS_PER_CAROUSEL) return [items];
  const first = n - MAX_CARDS_PER_CAROUSEL < 2 ? n - 2 : MAX_CARDS_PER_CAROUSEL;
  return [items.slice(0, first), items.slice(first)];
}

async function sortedCatalogue(env) {
  const items = await listDocuments(env, "catalogue");
  return items.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// Meta's template API wants an "upload handle" for each example header image,
// obtained through its resumable upload API.
async function uploadExampleImage(env, bytes) {
  const session = await graph(
    env,
    `${env.META_APP_ID}/uploads?file_length=${bytes.byteLength}&file_type=image/jpeg`,
    { method: "POST" }
  );
  const res = await fetch(`${GRAPH}/${session.id}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${env.META_ACCESS_TOKEN}`, file_offset: "0" },
    body: bytes,
  });
  const data = await res.json();
  if (!res.ok || !data.h) throw new Error("Image upload to Meta failed: " + JSON.stringify(data));
  return data.h;
}

const CAROUSEL_BODY = [
  "Fresh from the Sharhan Broilers floor. Tap any item below for details and to send us your requirement.",
  "More from Sharhan Broilers. Tap any item below for details and to send us your requirement.",
];

async function submitCatalogue(env, user, origin) {
  const items = await sortedCatalogue(env);
  if (items.length < 2) throw new Error("Add at least 2 items before submitting.");
  if (items.length > MAX_CATALOGUE_ITEMS) throw new Error(`The catalogue can have at most ${MAX_CATALOGUE_ITEMS} items.`);
  for (const it of items) {
    if (!it.name) throw new Error(`"${it.id}" needs a name.`);
    if ((it.spec || "").length > MAX_CARD_TEXT) throw new Error(`"${it.name}" card text is over ${MAX_CARD_TEXT} characters.`);
  }

  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const version = (meta.version || 1) + 1;
  const templates = [];
  const parts = splitIntoCarousels(items);

  for (let p = 0; p < parts.length; p++) {
    const cards = [];
    for (const it of parts[p]) {
      const bytes = await env.CATALOGUE_IMAGES.get(imageKey(it.id), "arrayBuffer");
      if (!bytes) throw new Error(`"${it.name}" has no photo yet.`);
      const handle = await uploadExampleImage(env, bytes);
      cards.push({
        components: [
          { type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } },
          // Card text is optional in Admin; WhatsApp needs text on every card, so fall back to the name.
          { type: "BODY", text: (it.spec || "").trim() || it.name },
          {
            type: "BUTTONS",
            // Via the Worker's /go/ redirect, so a change of website address never
            // needs a re-approval (the v2 templates still link straight to Surge).
            buttons: [{ type: "URL", text: "Shop now", url: `${origin}/go/${it.id}` }],
          },
        ],
      });
    }
    const name = `sharhan_catalogue_v${version}_${"ab"[p]}`;
    const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        language: env.TEMPLATE_LANGUAGE,
        category: "MARKETING",
        components: [
          { type: "BODY", text: CAROUSEL_BODY[p] || CAROUSEL_BODY[0] },
          { type: "CAROUSEL", cards },
        ],
      }),
    });
    templates.push({ name, id: created.id, status: created.status || "PENDING", slugs: parts[p].map((it) => it.id) });
  }

  const pending = { version, templates, submittedAt: new Date().toISOString(), submittedBy: user.email };
  await setDocument(env, "catalogue_meta", "whatsapp", { ...meta, version, pending });
  return pending;
}

// ---- Pick-any catalogue ----
// One approved template per card count (2–10) whose card text, photo and link are
// all send-time parameters, so any 2–10 ticked items can go out without a new
// approval — and editing names or text never needs one either.
const PICK_MIN = 2;
const PICK_CARD_PREFIX = "Sharhan Broilers · ";
const PICK_CARD_SUFFIX = "\nTap Shop now to send your requirement.";
const PICK_MAX_TEXT = MAX_CARD_TEXT - PICK_CARD_PREFIX.length - PICK_CARD_SUFFIX.length;
const PICK_BODY = "Fresh from the Sharhan Broilers floor. Tap any item below for details and to send us your requirement.";

const pickKey = (size) => "s" + size;

// The card's {{1}}: catalogue text without the WhatsApp call to action (the template
// adds its own), on one line (parameters can't contain newlines) and within length.
function pickCardText(it) {
  const t = String(it.spec || "")
    .replace(/\s*Tap to send us your requirement\.?/i, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim() || it.name || "";
  return t.length > PICK_MAX_TEXT ? t.slice(0, PICK_MAX_TEXT - 1).trimEnd() + "…" : t;
}

async function submitPickTemplate(env, size, origin) {
  if (!(size >= PICK_MIN && size <= MAX_CARDS_PER_CAROUSEL)) throw new Error("Size must be 2–10.");
  const items = (await sortedCatalogue(env)).filter((it) => it.image);
  if (items.length < size) throw new Error(`Need at least ${size} items with photos.`);
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const pick = meta.pick || { templates: {} };
  const prev = pick.templates[pickKey(size)];
  if (prev && (prev.status === "APPROVED" || prev.status === "PENDING")) return pick;

  // Meta blocks reusing a rejected template's name for a while, so retries get a new one.
  const attempt = prev ? (prev.attempt || 1) + 1 : 1;
  const name = `sharhan_pick_${size}` + (attempt > 1 ? `_r${attempt}` : "");
  const cards = [];
  for (const it of items.slice(0, size)) {
    const bytes = await env.CATALOGUE_IMAGES.get(imageKey(it.id), "arrayBuffer");
    if (!bytes) throw new Error(`"${it.name}" has no photo yet.`);
    const handle = await uploadExampleImage(env, bytes);
    cards.push({
      components: [
        { type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } },
        { type: "BODY", text: PICK_CARD_PREFIX + "{{1}}" + PICK_CARD_SUFFIX, example: { body_text: [[pickCardText(it)]] } },
        {
          type: "BUTTONS",
          buttons: [{ type: "URL", text: "Shop now", url: `${origin}/go/{{1}}`, example: [`${origin}/go/${it.id}`] }],
        },
      ],
    });
  }
  const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      language: env.TEMPLATE_LANGUAGE,
      category: "MARKETING",
      components: [{ type: "BODY", text: PICK_BODY }, { type: "CAROUSEL", cards }],
    }),
  });
  pick.templates[pickKey(size)] = { name, id: created.id, status: created.status || "PENDING", attempt, size, submittedAt: new Date().toISOString() };
  await setDocument(env, "catalogue_meta", "whatsapp", { ...meta, pick });
  return pick;
}

async function refreshStatus(env) {
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  if (meta.photo && meta.photo.templates) {
    let changed = false;
    const check = async (t) => {
      const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${t.name}&fields=name,status,rejected_reason`);
      const found = (data.data || []).find((d) => d.name === t.name);
      t.status = found ? found.status : "NOT_FOUND";
      t.rejectedReason = found && found.rejected_reason && found.rejected_reason !== "NONE" ? found.rejected_reason : null;
      changed = true;
    };
    for (const t of Object.values(meta.photo.templates)) if (t.status !== "APPROVED") await check(t);
    if (meta.text && meta.text.templates) {
      for (const t of Object.values(meta.text.templates)) if (t.status !== "APPROVED") await check(t);
    }
    // A newer version that's been approved replaces the live one for that size.
    for (const [key, t] of Object.entries(meta.photo.next || {})) {
      if (t.status !== "APPROVED") await check(t);
      if (t.status === "APPROVED") { meta.photo.templates[key] = t; delete meta.photo.next[key]; changed = true; }
    }
    if (meta.text) {
      meta.text.templates = meta.text.templates || {};
      for (const [key, t] of Object.entries(meta.text.next || {})) {
        if (t.status !== "APPROVED") await check(t);
        if (t.status === "APPROVED") { meta.text.templates[key] = t; delete meta.text.next[key]; changed = true; }
      }
    }
    if (changed && !meta.pending) await setDocument(env, "catalogue_meta", "whatsapp", meta);
  }
  if (meta.products && meta.products.status !== "APPROVED") {
    const t = meta.products;
    const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${t.name}&fields=name,status,rejected_reason`);
    const found = (data.data || []).find((d) => d.name === t.name);
    t.status = found ? found.status : "NOT_FOUND";
    t.rejectedReason = found && found.rejected_reason && found.rejected_reason !== "NONE" ? found.rejected_reason : null;
    if (!meta.pending) await setDocument(env, "catalogue_meta", "whatsapp", meta);
  }
  if (meta.pick && meta.pick.templates) {
    let changed = false;
    for (const t of Object.values(meta.pick.templates)) {
      if (t.status === "APPROVED") continue;
      const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${t.name}&fields=name,status,rejected_reason`);
      const found = (data.data || []).find((d) => d.name === t.name);
      t.status = found ? found.status : "NOT_FOUND";
      t.rejectedReason = found && found.rejected_reason && found.rejected_reason !== "NONE" ? found.rejected_reason : null;
      changed = true;
    }
    if (changed && !meta.pending) await setDocument(env, "catalogue_meta", "whatsapp", meta);
  }
  if (!meta.pending) return meta;
  let allApproved = true;
  for (const t of meta.pending.templates) {
    const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${t.name}&fields=name,status,rejected_reason`);
    const found = (data.data || []).find((d) => d.name === t.name);
    t.status = found ? found.status : "NOT_FOUND";
    t.rejectedReason = found && found.rejected_reason && found.rejected_reason !== "NONE" ? found.rejected_reason : null;
    if (t.status !== "APPROVED") allApproved = false;
  }
  if (allApproved) {
    meta.live = { version: meta.pending.version, templates: meta.pending.templates, approvedAt: new Date().toISOString() };
    meta.pending = null;
  }
  await setDocument(env, "catalogue_meta", "whatsapp", meta);
  return meta;
}

function carouselMessage(env, template, imageBySlug) {
  return {
    name: template.name,
    language: { code: template.language || env.TEMPLATE_LANGUAGE },
    components: [
      {
        type: "carousel",
        cards: template.slugs.map((slug, i) => ({
          card_index: i,
          components: [{ type: "header", parameters: [{ type: "image", image: { link: imageBySlug[slug] } }] }],
        })),
      },
    ],
  };
}

// ---- Product catalogue (Zodiac-style product cards) ----
// Items with a price are mirrored into the Meta Commerce catalogue (META_CATALOG_ID).
// One "product card carousel" template, approved once with 2 cards, can then send any
// 2–10 of them: WhatsApp draws each card from the catalogue (big square photo, name,
// price) and its View button opens WhatsApp's own full-page product view.
const PRODUCTS_TEMPLATE = "sharhan_products";
const PRODUCTS_BODY = "Fresh from Sharhan Broilers today. Tap View on any item for details and the price per kg, or to send us your order.";

const hasPrice = (it) => typeof it.price === "number" && it.price > 0;

function productDescription(it) {
  const details = pickCardText(it).replace(/\s*Packs?\s*:.*$/i, "");
  const packs = (it.packs || []).length ? ` Packs: ${it.packs.join(" / ")}.` : "";
  return `${details && details !== it.name ? details + " " : ""}Price per kg.${packs}`.trim();
}

// Public product feed (CSV) that Commerce Manager fetches on a schedule — the app has no
// catalog_management permission, so Meta pulls the products instead of us pushing them.
// Items without a price or real photo are left out, and a scheduled feed removes them.
const inFeed = (it) => hasPrice(it) && it.image && !it.placeholder;

function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function catalogFeedCsv(env) {
  const items = (await sortedCatalogue(env)).filter(inFeed);
  const site = env.SITE_URL.replace(/\/$/, "");
  const cols = ["id", "title", "description", "availability", "condition", "price", "link", "image_link", "brand"];
  const rows = items.map((it) => [
    it.id, it.name, productDescription(it), "in stock", "new", `${it.price.toFixed(2)} INR`,
    `${site}/?item=${it.id}`, it.image, "Sharhan Broilers",
  ].map(csvCell).join(","));
  return [cols.join(",")].concat(rows).join("\n") + "\n";
}

async function syncCommerceCatalog(env) {
  if (!env.META_CATALOG_ID) throw new Error("The WhatsApp product catalogue isn't connected yet.");
  const items = await sortedCatalogue(env);
  const site = env.SITE_URL.replace(/\/$/, "");
  const requests = items.map((it) => (hasPrice(it) && it.image
    ? {
        method: "UPDATE", // creates the product if it doesn't exist yet (allow_upsert)
        data: {
          id: it.id,
          title: it.name,
          description: productDescription(it),
          availability: "in stock",
          condition: "new",
          price: `${it.price.toFixed(2)} INR`,
          link: `${site}/?item=${it.id}`,
          image_link: it.image,
          brand: "Sharhan Broilers",
        },
      }
    : { method: "DELETE", data: { id: it.id } }));
  const body = new URLSearchParams({ item_type: "PRODUCT_ITEM", requests: JSON.stringify(requests) });
  const res = await graph(env, `${env.META_CATALOG_ID}/items_batch`, { method: "POST", body });
  return { synced: requests.filter((r) => r.method === "UPDATE").length, removed: requests.filter((r) => r.method === "DELETE").length, handles: res.handles || [] };
}

async function submitProductsTemplate(env) {
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const prev = meta.products;
  if (prev && (prev.status === "APPROVED" || prev.status === "PENDING")) return prev;
  const attempt = prev ? (prev.attempt || 1) + 1 : 1;
  const name = PRODUCTS_TEMPLATE + (attempt > 1 ? `_r${attempt}` : "");
  const card = { components: [{ type: "HEADER", format: "PRODUCT" }, { type: "BUTTONS", buttons: [{ type: "SPM", text: "View" }] }] };
  const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      language: env.TEMPLATE_LANGUAGE,
      category: "MARKETING",
      components: [{ type: "BODY", text: PRODUCTS_BODY }, { type: "CAROUSEL", cards: [card, card] }],
    }),
  });
  const products = { name, id: created.id, status: created.status || "PENDING", attempt, submittedAt: new Date().toISOString() };
  await setDocument(env, "catalogue_meta", "whatsapp", { ...meta, products });
  return products;
}

// Off unless PRODUCT_CARDS = "on": the owner chose not to show prices, so the Commerce
// catalogue stays empty and product cards would fail (#131009, unknown product IDs).
function productsReady(env, meta) {
  return !!(env.PRODUCT_CARDS === "on" && env.META_CATALOG_ID && meta.products && meta.products.status === "APPROVED");
}

function productsMessage(env, meta, items) {
  const chosen = items.filter((it) => it.onWhatsApp && inFeed(it)); // must be in the catalogue feed
  const n = chosen.length;
  if (n < PICK_MIN || n > MAX_CARDS_PER_CAROUSEL) {
    throw new Error(`Tick 2–10 items for WhatsApp that have a price (${n} ticked with a price now).`);
  }
  return {
    name: meta.products.name,
    language: { code: env.TEMPLATE_LANGUAGE },
    components: [{
      type: "carousel",
      cards: chosen.map((it, i) => ({
        card_index: i,
        components: [{ type: "header", parameters: [{ type: "product", product: { product_retailer_id: it.id, catalog_id: env.META_CATALOG_ID } }] }],
      })),
    }],
  };
}

// ---- Big-photo slider (no prices) ----
// Cards with only a photo and a View button: no card text, which is what makes WhatsApp
// shrink carousel photos to a wide strip. The item name is printed on the photo itself
// (imageCard, made in the admin). One template per card count, like the pick templates.
// v1: "View" button via the Worker's /go/ link (WhatsApp previewed it as "Workers").
// v2: "Enquire Now" button linking to the website's /p/<item> page, whose og:title is
// the product name — WhatsApp shows that name and the site's domain under each photo.
// A new version waits in photo.next and replaces the live one when approved.
// v3: "Enquire Now" is a reply button (no link, so no "Pages" preview line under the
// photo). Each card carries its item id as the payload; a tap comes back through the
// webhook as an enquiry for that item and gets an instant reply (enquiryReply).
// v2: "Enquire Now" website button; v3: reply button (kept in meta.photo.alt, unused);
// v4: "Enroll Now" website button → /p/<item> → the order form opens with the item marked.
// v5: as v4, plus the message above the photos is editable in Admin (body variable,
// settings/whatsapp.intro) and ends with how to unsubscribe.
// v6: one short fixed line above the photos; a "Stop" reply button under every photo (second
// button, payload STOP) replaces the unsubscribe text. A tap comes back as a button message
// with text "Stop" → unsubscribed.
// v7 (current): as v6, but the admin writes the line (body variable, settings/whatsapp.intro).
// Meta doesn't allow a variable at the very start or end, hence the few fixed words around it.
const PHOTO_VERSION = 7;
const PHOTO_BUTTON = "Enroll Now";
const PHOTO_BODY_V4 = "Fresh stock from Sharhan Broilers, Mumbai. Swipe through the photos and tap Enroll Now to place your order.";
const PHOTO_BODY_V5 = "Hello from Sharhan Broilers! {{1}}\n\nNot interested? Reply STOP and we won't send these again.";
// Fresh wording: Meta auto-rejects templates that echo an existing one.
const PHOTO_BODY_V6 = "Sharhan Broilers catalogue";
const PHOTO_BODY_V7 = "From Sharhan Broilers: {{1}} Thank you.";
const STOP_BUTTON = "Stop";
// Formats submitted with the Stop button (entry.stop) need its payload at send time, at index 1.
const stopButton = (t) => (t.stop ? [{ type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "STOP" }] }] : []);
// Default for the editable part, and the example shown to Meta for approval.
const DEFAULT_INTRO = "Fresh stock from Mumbai. Swipe through the photos and tap Enroll Now to place your order.";
// WhatsApp rejects template values with line breaks, tabs or long runs of spaces.
function cleanIntro(t) {
  return String(t || "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, 500) || DEFAULT_INTRO;
}
// Formats with an editable intro (photo v5, line-up v2) take it as the body's parameter.
const introParams = (t, intro) => (t.intro ? [{ type: "body", parameters: [{ type: "text", text: cleanIntro(intro) }] }] : []);
const photoButtons = (t, it) => [(t.version || 1) === 3
  ? { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: it.id }] }
  : { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: it.id }] }, ...stopButton(t)];
const PHOTO_BODY = "Sharhan Broilers — today's catalogue. Swipe to see every item and tap Enquire Now to send us your requirement.";
const photoKey = (size) => "s" + size;

async function submitPhotoTemplate(env, size) {
  if (!(size >= PICK_MIN && size <= MAX_CARDS_PER_CAROUSEL)) throw new Error("Size must be 2–10.");
  const items = (await sortedCatalogue(env)).filter((it) => it.image);
  if (items.length < size) throw new Error(`Need at least ${size} items with photos.`);
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const photo = meta.photo || { templates: {} };
  photo.templates = photo.templates || {};
  photo.next = photo.next || {};
  const live = photo.templates[photoKey(size)];
  if (live && (live.version || 1) >= PHOTO_VERSION && live.status === "APPROVED") return photo;
  const prev = photo.next[photoKey(size)];
  if (prev && (prev.version || 1) >= PHOTO_VERSION && (prev.status === "APPROVED" || prev.status === "PENDING")) return photo;
  // An older version still waiting in "next" may have been approved since the last status
  // check: make it live before this submission takes its place.
  if (prev && (prev.version || 1) < PHOTO_VERSION && prev.status !== "APPROVED") {
    const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${prev.name}&fields=name,status`).catch(() => ({}));
    const found = (data.data || []).find((d) => d.name === prev.name);
    if (found && found.status === "APPROVED") photo.templates[photoKey(size)] = { ...prev, status: "APPROVED" };
  } else if (prev && prev.status === "APPROVED") {
    photo.templates[photoKey(size)] = prev;
  }
  // An older version waiting in "next" is replaced by this one (a new name each version).
  const attempt = prev && (prev.version || 1) === PHOTO_VERSION ? (prev.attempt || 1) + 1 : 1;
  const name = `sharhan_photo_v${PHOTO_VERSION}_${size}` + (attempt > 1 ? `_r${attempt}` : "");
  const site = env.SITE_URL.replace(/\/$/, "");
  // Example photos: ticked items first (their name-card versions), then any others.
  const examples = items.filter((it) => it.onWhatsApp).concat(items.filter((it) => !it.onWhatsApp)).slice(0, size);
  const cards = [];
  for (const it of examples) {
    const key = it.imageCard ? `${it.id.slice(0, 55)}-card` : it.id;
    const bytes = (await env.CATALOGUE_IMAGES.get(imageKey(key), "arrayBuffer")) || (await env.CATALOGUE_IMAGES.get(imageKey(it.id), "arrayBuffer"));
    if (!bytes) throw new Error(`"${it.name}" has no photo yet.`);
    const handle = await uploadExampleImage(env, bytes);
    cards.push({
      components: [
        { type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } },
        { type: "BUTTONS", buttons: [
          { type: "URL", text: PHOTO_BUTTON, url: `${site}/p/{{1}}`, example: [`${site}/p/${it.id}`] },
          { type: "QUICK_REPLY", text: STOP_BUTTON },
        ] },
      ],
    });
  }
  const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      language: env.TEMPLATE_LANGUAGE,
      category: "MARKETING",
      components: [{ type: "BODY", text: PHOTO_BODY_V7, example: { body_text: [[DEFAULT_INTRO]] } }, { type: "CAROUSEL", cards }],
    }),
  });
  const entry = { name, id: created.id, status: created.status || "PENDING", attempt, size, version: PHOTO_VERSION, intro: true, stop: true, submittedAt: new Date().toISOString() };
  if (entry.status === "APPROVED") photo.templates[photoKey(size)] = entry;
  else photo.next[photoKey(size)] = entry;
  await setDocument(env, "catalogue_meta", "whatsapp", { ...meta, photo });
  return photo;
}

// ---- "Photo + text" slider (the other card style the owner can pick in Admin) ----
// Card = wide photo + editable card text + "Enquire Now" reply button (no link preview
// line). WhatsApp shows photos with text as a wide strip, so it gets the imageWide crop.
// Wording must not echo the older formats: Meta's automatic check rejected near-copies
// as INVALID_FORMAT (2026-10-20), while this fresh wording passed.
// sharhan_cards_{n}: "Enquire Now" reply button (superseded). sharhan_lineup_{n} (current):
// "Enroll Now" website button → order form; each entry records its button kind.
const TEXT_PREFIX = "";
const TEXT_SUFFIX = "\nTap Enroll Now to order, delivered fresh across Mumbai.";
const TEXT_MAX = MAX_CARD_TEXT - TEXT_PREFIX.length - TEXT_SUFFIX.length;
const TEXT_BODY = "Our line-up for your kitchen this week. Swipe the cards and tap Enroll Now on any item to order it.";
// v2 (sharhan_lineup_v2_{n}): editable intro + unsubscribe line. v3: one short fixed line
// above the cards and a "Stop" reply button on every card. v4 (current): the admin writes it. A new version waits in text.next until approved, so
// the approved older one keeps sending meanwhile.
const TEXT_VERSION = 4;
const TEXT_BODY_V2 = "This week at Sharhan Broilers: {{1}}\n\nReply STOP anytime to unsubscribe from these updates.";
const TEXT_BODY_V3 = "Sharhan Broilers line-up";
const TEXT_BODY_V4 = "Sharhan Broilers update: {{1}} Have a good day.";
const TEXT_SECOND_LINE = "More items."; // this format's second slider when the admin leaves its text empty

function textCardText(it) {
  const t = pickCardText(it); // one line, without the old call to action
  return t.length > TEXT_MAX ? t.slice(0, TEXT_MAX - 1).trimEnd() + "…" : t;
}

async function submitTextTemplate(env, size) {
  if (!(size >= PICK_MIN && size <= MAX_CARDS_PER_CAROUSEL)) throw new Error("Size must be 2–10.");
  const items = (await sortedCatalogue(env)).filter((it) => it.image && !it.placeholder);
  if (items.length < size) throw new Error(`Need at least ${size} items with photos.`);
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const text = meta.text || { templates: {} };
  text.templates = text.templates || {};
  text.next = text.next || {};
  const live = text.templates[photoKey(size)];
  if (live && (live.version || 1) >= TEXT_VERSION && live.status === "APPROVED") return text;
  const prev = text.next[photoKey(size)];
  if (prev && (prev.version || 1) >= TEXT_VERSION && (prev.status === "APPROVED" || prev.status === "PENDING")) return text;
  // An older version waiting in "next" may have been approved since the last status check:
  // make it live before this submission takes its place.
  if (prev && (prev.version || 1) < TEXT_VERSION && prev.status !== "APPROVED") {
    const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${prev.name}&fields=name,status`).catch(() => ({}));
    const found = (data.data || []).find((d) => d.name === prev.name);
    if (found && found.status === "APPROVED") text.templates[photoKey(size)] = { ...prev, status: "APPROVED" };
  } else if (prev && (prev.version || 1) < TEXT_VERSION && prev.status === "APPROVED") {
    text.templates[photoKey(size)] = prev;
  }
  const attempt = prev && (prev.version || 1) === TEXT_VERSION ? (prev.attempt || 1) + 1 : 1;
  const name = `sharhan_lineup_v${TEXT_VERSION}_${size}` + (attempt > 1 ? `_r${attempt}` : "");
  const site = env.SITE_URL.replace(/\/$/, "");
  const examples = items.filter((it) => it.onWhatsApp).concat(items.filter((it) => !it.onWhatsApp)).slice(0, size);
  const cards = [];
  for (const it of examples) {
    const key = it.imageWide ? `${it.id.slice(0, 55)}-wide` : it.id;
    const bytes = (await env.CATALOGUE_IMAGES.get(imageKey(key), "arrayBuffer")) || (await env.CATALOGUE_IMAGES.get(imageKey(it.id), "arrayBuffer"));
    if (!bytes) throw new Error(`"${it.name}" has no photo yet.`);
    cards.push({
      components: [
        { type: "HEADER", format: "IMAGE", example: { header_handle: [await uploadExampleImage(env, bytes)] } },
        { type: "BODY", text: TEXT_PREFIX + "{{1}}" + TEXT_SUFFIX, example: { body_text: [[textCardText(it)]] } },
        { type: "BUTTONS", buttons: [
          { type: "URL", text: "Enroll Now", url: `${site}/p/{{1}}`, example: [`${site}/p/${it.id}`] },
          { type: "QUICK_REPLY", text: STOP_BUTTON },
        ] },
      ],
    });
  }
  const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, language: env.TEMPLATE_LANGUAGE, category: "MARKETING", components: [{ type: "BODY", text: TEXT_BODY_V4, example: { body_text: [[DEFAULT_INTRO]] } }, { type: "CAROUSEL", cards }] }),
  });
  const entry = { name, id: created.id, status: created.status || "PENDING", attempt, size, button: "url", version: TEXT_VERSION, intro: true, stop: true, submittedAt: new Date().toISOString() };
  if (entry.status === "APPROVED") text.templates[photoKey(size)] = entry;
  else text.next[photoKey(size)] = entry;
  await setDocument(env, "catalogue_meta", "whatsapp", { ...meta, text });
  return text;
}

function textCards(t, list, intro) {
  return {
    name: t.name,
    language: { code: "en" },
    components: [...introParams(t, intro), {
      type: "carousel",
      cards: list.map((it, i) => ({
        card_index: i,
        components: [
          { type: "header", parameters: [{ type: "image", image: { link: it.imageWide || it.image } }] },
          { type: "body", parameters: [{ type: "text", text: textCardText(it) }] },
          t.button === "url"
            ? { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: it.id }] }
            : { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: it.id }] },
          ...stopButton(t),
        ],
      })),
    }],
  };
}

function textTemplate(meta, n) {
  const t = meta.text && meta.text.templates && meta.text.templates[photoKey(n)];
  return t && t.status === "APPROVED" ? t : null;
}

// Ticked items in the "photo + text" style, if that card count is approved; else null.
function textMessage(env, meta, items, intro) {
  const chosen = items.filter((it) => it.onWhatsApp && it.image);
  const t = textTemplate(meta, chosen.length);
  if (!t) return null;
  const msg = textCards(t, chosen, intro);
  msg.language.code = env.TEMPLATE_LANGUAGE;
  return msg;
}

// Ticked items as the big-photo slider, if WhatsApp has approved that card count; else null.
function photoMessage(env, meta, items, intro) {
  const chosen = items.filter((it) => it.onWhatsApp && it.image);
  const t = meta.photo && meta.photo.templates && meta.photo.templates[photoKey(chosen.length)];
  if (!t || t.status !== "APPROVED") return null;
  return {
    name: t.name,
    language: { code: env.TEMPLATE_LANGUAGE },
    components: [...introParams(t, intro), {
      type: "carousel",
      cards: chosen.map((it, i) => ({
        card_index: i,
        components: [
          { type: "header", parameters: [{ type: "image", image: { link: it.imageCard || it.image } }] },
          ...photoButtons(t, it),
        ],
      })),
    }],
  };
}

// Every item with a real photo, as sliders of up to 10 cards (15 items = 10 + 5), in the
// chosen card style. Uses the per-size formats, so no separate approval is needed.
function fullPhotoMessages(env, meta, items, style, intro, intro2) {
  const all = items.filter((it) => it.image && !it.placeholder);
  if (all.length < PICK_MIN) return null;
  const parts = splitIntoCarousels(all);
  if (style === "text") {
    const ts = parts.map((p) => textTemplate(meta, p.length));
    if (ts.every(Boolean)) {
      return parts.map((p, i) => { const m = textCards(ts[i], p, i ? intro2 || TEXT_SECOND_LINE : intro); m.language.code = env.TEMPLATE_LANGUAGE; return m; });
    }
  }
  const messages = [];
  for (const [index, part] of parts.entries()) {
    const t = meta.photo && meta.photo.templates && meta.photo.templates[photoKey(part.length)];
    if (!t || t.status !== "APPROVED") return null;
    // No text for the second slider: Meta still requires one, so it takes the shortest approved
    // format (v6, one fixed line) rather than repeating the first message.
    const bare = index > 0 && !intro2 && t.intro;
    const used = bare ? { name: `sharhan_photo_v6_${part.length}`, version: 6, stop: true } : t;
    messages.push({
      name: used.name,
      language: { code: env.TEMPLATE_LANGUAGE },
      components: [...introParams(used, index ? intro2 : intro), {
        type: "carousel",
        cards: part.map((it, i) => ({
          card_index: i,
          components: [
            { type: "header", parameters: [{ type: "image", image: { link: it.imageCard || it.image } }] },
            ...photoButtons(used, it),
          ],
        })),
      }],
    });
  }
  return messages;
}

// Best slider for the ticked items in the owner's chosen card style ("photo" = big photo
// with the name on it, "text" = photo + card text). Falls back to whatever is approved.
function sliderMessage(env, meta, items, style, intro) {
  if (productsReady(env, meta)) {
    try { return productsMessage(env, meta, items); } catch (e) { /* not enough priced items */ }
  }
  if (style === "text") return textMessage(env, meta, items, intro) || photoMessage(env, meta, items, intro) || pickMessage(env, meta, items);
  return photoMessage(env, meta, items, intro) || textMessage(env, meta, items, intro) || pickMessage(env, meta, items);
}

// Admin → card style + the editable message above the photos (settings/whatsapp).
async function sendSettings(env) {
  const s = (await getDocument(env, "settings", "whatsapp").catch(() => null)) || {};
  // intro2: above the second slider (11th photo onwards); may be empty, see fullPhotoMessages.
  return { style: "photo", intro: cleanIntro(s.intro), intro2: String(s.intro2 || "").trim() ? cleanIntro(s.intro2) : "" };
}

// The ticked items as one carousel, using the approved pick-any template of that size.
function pickMessage(env, meta, items) {
  const chosen = items.filter((it) => it.onWhatsApp && it.image);
  const n = chosen.length;
  if (n < PICK_MIN || n > MAX_CARDS_PER_CAROUSEL) throw new Error(`Tick 2–10 items for WhatsApp in the catalogue (${n} ticked now).`);
  const t = meta.pick && meta.pick.templates && meta.pick.templates[pickKey(n)];
  if (!t || t.status !== "APPROVED") {
    throw new Error(`WhatsApp hasn't approved the ${n}-item format yet` + (t ? ` (${t.status})` : " — submit the pick-any formats first") + ".");
  }
  return {
    name: t.name,
    language: { code: env.TEMPLATE_LANGUAGE },
    components: [{
      type: "carousel",
      cards: chosen.map((it, i) => ({
        card_index: i,
        components: [
          { type: "header", parameters: [{ type: "image", image: { link: it.image } }] },
          { type: "body", parameters: [{ type: "text", text: pickCardText(it) }] },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: it.id }] },
        ],
      })),
    }],
  };
}

// WhatsApp doesn't keep a customer's messages in the order they were sent (a 5-photo slider
// overtook the 10-photo one sent before it), so the next message of a catalogue waits in
// whatsapp_pending until the webhook reports the previous one delivered (releaseNextMessage).
const PENDING_MAX_MS = 3 * 24 * 60 * 60 * 1000; // an older catalogue isn't worth sending on
async function pendingKey(messageId) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(messageId));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendInOrder(env, to, messages) {
  const [template, ...rest] = messages;
  const sent = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "template", template }),
  });
  const id = sent.messages && sent.messages[0] && sent.messages[0].id;
  if (rest.length && id) {
    await setDocument(env, "whatsapp_pending", await pendingKey(id), { to, rest: JSON.stringify(rest), at: new Date().toISOString() });
  }
  return id || "";
}

// ---- Inbox chat view: what we sent each customer (whatsapp_chat; their messages are in whatsapp_inbox) ----
// Ticks come from whatsapp_status_log by waMessageId. Written by the Worker only.
const chatDoc = (to, kind, text, waMessageId, by) => ({
  to: String(to || "").replace(/\D/g, ""), kind, text: String(text || "").slice(0, 4096), waMessageId: waMessageId || "",
  by: by || "", at: new Date().toISOString(),
});
const sentId = (res) => (res && res.messages && res.messages[0] && res.messages[0].id) || "";
function noteChat(env, to, kind, text, waMessageId, by) {
  return addDocument(env, "whatsapp_chat", chatDoc(to, kind, text, waMessageId, by)).catch(() => {});
}
const catalogueLabel = (template) => {
  const n = (((template.components || []).find((c) => c.type === "carousel") || {}).cards || []).length;
  return "📷 Catalogue" + (n ? " (" + n + " photos)" : "");
};

// POST /chat-send {to, text}: a typed reply. WhatsApp allows free text only within 24 hours of the customer's
// last message (after that only an approved template), so that is checked first.
async function chatSend(env, user, body) {
  const to = String(body.to || "").replace(/\D/g, "");
  const text = String(body.text || "").trim();
  if (to.length < 10 || to.length > 15) throw new Error("Invalid number.");
  if (!text) throw new Error("Type a message.");
  if (text.length > 4096) throw new Error("The message is too long.");
  const theirs = await queryDocuments(env, "whatsapp_inbox", "from", to);
  const last = theirs.reduce((t, m) => Math.max(t, Date.parse(m.timestamp || "") || 0), 0);
  if (!last || Date.now() - last > 24 * 3600 * 1000) throw new Error("More than 24 hours since this customer's last message: WhatsApp allows only an approved template now.");
  const res = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body: text, preview_url: true } }),
  });
  const id = sentId(res);
  await addDocument(env, "whatsapp_chat", chatDoc(to, "reply", text, id, user.email));
  return { ok: true, id };
}

// ---- Customer rates from this (catalogue) number: Admin → Rates → "Send from 86558 15013" (24 Nov 2026) ----
// Within 24 hours of the customer's last message the whole rates message goes as free text. Otherwise WhatsApp
// allows only an approved template: catalogue_meta/rates, with the rates on one line (a template variable can't
// hold line breaks). Orders stay on Order recipients number 1, named at the end of the message.
const RATES_TEMPLATE_BODY = "Dear {{1}}, please find your latest item prices from Sharhan Broilers below.\n\n{{2}}\n\n" +
  "These prices apply to your upcoming orders. To place an order or ask a question, WhatsApp us on {{3}} anytime. Thank you!";
const RATES_TEMPLATE_EXAMPLE = ["Ravi Traders", "Weekly rate, valid 24 Nov 2026 to 30 Nov 2026 · Curry Cut: Fresh ₹220/kg · Boneless Breast: Fresh ₹320/kg, Frozen ₹300/kg", "98201 32880"];
const RATES_LINE_MAX = 700; // the template body (with its variables) may be at most 1024 characters
const oneLine = (s, max) => String(s || "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max);

async function submitRatesTemplate(env, prev) {
  const attempt = prev ? (prev.attempt || 1) + 1 : 1;
  const name = "sharhan_rates_v1" + (attempt > 1 ? `_r${attempt}` : "");
  const created = await graph(env, `${env.META_WABA_ID}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, language: env.TEMPLATE_LANGUAGE, category: "UTILITY", components: [{ type: "BODY", text: RATES_TEMPLATE_BODY, example: { body_text: [RATES_TEMPLATE_EXAMPLE] } }] }),
  });
  const doc = { name, id: created.id || "", status: created.status || "PENDING", category: created.category || "UTILITY", attempt, submittedAt: new Date().toISOString() };
  await setDocument(env, "catalogue_meta", "rates", doc);
  return doc;
}
// The template's state, checked with Meta while it isn't approved. submitIfMissing: the first time Admin → Rates
// opens, the template is sent for approval.
async function ratesTemplate(env, submitIfMissing) {
  const doc = await getDocument(env, "catalogue_meta", "rates").catch(() => null);
  if (!doc) return submitIfMissing ? submitRatesTemplate(env, null) : null;
  if (doc.status !== "APPROVED") {
    const data = await graph(env, `${env.META_WABA_ID}/message_templates?name=${doc.name}&fields=name,status,rejected_reason,category`).catch(() => null);
    const found = data && (data.data || []).find((d) => d.name === doc.name);
    if (found) {
      const rejectedReason = found.rejected_reason && found.rejected_reason !== "NONE" ? found.rejected_reason : null;
      if (found.status !== doc.status || rejectedReason !== (doc.rejectedReason || null) || (found.category && found.category !== doc.category)) {
        Object.assign(doc, { status: found.status, rejectedReason, category: found.category || doc.category });
        await setDocument(env, "catalogue_meta", "rates", doc);
      }
    }
  }
  return doc;
}

// For orders and queries the rates name the form's help line (site_content/orders.help.phones, owner 24 Nov 2026);
// the orders number only if none is saved. Same as ratesContact() in admin.html.
async function ratesContact(env) {
  const { phones } = await helpContact(env);
  return phones.length ? { shown: phones.join(" / ") } : orderNumber(env);
}

// POST /rates-send {mobile, name, text, line}: text = the full message (as Admin shows it), line = the same rates on one line.
async function ratesSend(env, user, body) {
  const mobile = lastTen(body.mobile);
  if (!/^[6-9][0-9]{9}$/.test(mobile)) throw new Error("Invalid mobile number.");
  const to = "91" + mobile;
  const text = String(body.text || "").trim();
  const line = oneLine(body.line, 4000);
  if (!text || !line) throw new Error("Enter at least one rate to send.");
  if (text.length > 4096) throw new Error("The message is too long.");
  const theirs = await queryDocuments(env, "whatsapp_inbox", "from", to);
  const last = theirs.reduce((t, m) => Math.max(t, Date.parse(m.timestamp || "") || 0), 0);
  let message, shown, how;
  if (last && Date.now() - last <= 24 * 3600 * 1000) {
    how = "text";
    shown = text;
    message = { type: "text", text: { body: text, preview_url: false } };
  } else {
    const t = await ratesTemplate(env, true);
    if (!t || t.status !== "APPROVED") {
      throw new Error(t && t.status === "REJECTED"
        ? "WhatsApp rejected the rates message format" + (t.rejectedReason ? " (" + t.rejectedReason + ")" : "") + ". Use Submit again below."
        : "WhatsApp hasn't approved the rates message format yet (usually a few minutes to a few hours). Try again later. If the customer messages 86558 15013 first, the full message goes at once.");
    }
    if (line.length > RATES_LINE_MAX) throw new Error("Too many rates for one message to a customer who hasn't messaged in the last 24 hours. Send fewer items, or ask the customer to message 86558 15013 first.");
    const name = oneLine(body.name, 60) || "Customer";
    const num = await ratesContact(env);
    how = "template";
    shown = RATES_TEMPLATE_BODY.replace("{{1}}", name).replace("{{2}}", line).replace("{{3}}", num.shown);
    message = { type: "template", template: { name: t.name, language: { code: env.TEMPLATE_LANGUAGE }, components: [{ type: "body", parameters: [name, line, num.shown].map((v) => ({ type: "text", text: v })) }] } };
  }
  const res = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...message }),
  });
  const id = sentId(res);
  await addDocument(env, "whatsapp_chat", chatDoc(to, "rates", shown, id, user.email));
  return { ok: true, how, id };
}

// If the first message failed, the rest is dropped: the customer shouldn't get half a catalogue.
async function releaseNextMessage(env, status) {
  if (!["delivered", "read", "failed"].includes(status.status) || !status.waMessageId) return;
  const key = await pendingKey(status.waMessageId);
  const waiting = await getDocument(env, "whatsapp_pending", key);
  if (!waiting) return;
  await deleteDocument(env, "whatsapp_pending", key);
  if (status.status === "failed" || Date.now() - new Date(waiting.at).getTime() > PENDING_MAX_MS) return;
  try {
    const rest = JSON.parse(waiting.rest);
    const id = await sendInOrder(env, waiting.to, rest);
    await noteChat(env, waiting.to, "catalogue", catalogueLabel(rest[0]) + " · next part", id, "");
  } catch (e) {
    const at = new Date().toISOString();
    await addDocument(env, "whatsapp_status_log", { waMessageId: "", recipient: waiting.to, status: "failed", errors: [{ code: 0, title: e.message }], timestamp: at, receivedAt: at });
  }
}

// One send = many batches of 10. The first batch works out who gets it and the messages and keeps them in KV for an
// hour under the send's run id; later batches read them from KV. (Before 1 Dec 2026 every batch re-read the whole
// customer list and catalogue from Firestore, which used up the free 50,000 reads a day on a big send.)
const RUN_RE = /^[a-z0-9]{12,40}$/;
async function sendCatalogueBatch(env, user, offset, limit, mode, run) {
  const runKey = RUN_RE.test(run || "") ? "sendrun:" + run : "";
  let plan = runKey && offset > 0 ? await env.CATALOGUE_IMAGES.get(runKey, "json").catch(() => null) : null;
  if (!plan) {
    plan = await planCatalogueSend(env, mode);
    if (runKey) await env.CATALOGUE_IMAGES.put(runKey, JSON.stringify(plan), { expirationTtl: 3600 }).catch(() => {});
  }
  const { phones, messages } = plan;
  const batch = phones.slice(offset, offset + limit);
  const results = [], chats = [];
  for (const to of batch) {
    try {
      const id = await sendInOrder(env, to, messages);
      results.push({ to, ok: true });
      chats.push({ set: ["whatsapp_chat", crypto.randomUUID().replace(/-/g, ""), chatDoc(to, "catalogue", catalogueLabel(messages[0]), id, user.email)] });
    } catch (e) {
      results.push({ to, ok: false, error: e.message });
    }
  }
  // One write for the whole batch (the free plan limits outside calls per request).
  await commitWrites(env, chats).catch(() => {});

  const done = offset + batch.length >= phones.length;
  if (done || offset === 0) {
    await addDocument(env, "whatsapp_send_log", {
      sentBy: user.email,
      sentAt: new Date().toISOString(),
      templates: messages.map((t) => t.name).join(", "),
      mode: mode === "pick" ? "pick" : "full",
      batchOffset: offset,
      batchSize: results.length,
      successCount: results.filter((r) => r.ok).length,
    });
  }
  if (done && runKey) await env.CATALOGUE_IMAGES.delete(runKey).catch(() => {});
  return { total: phones.length, offset, nextOffset: done ? null : offset + batch.length, results };
}

async function planCatalogueSend(env, mode) {
  const meta = (await getDocument(env, "catalogue_meta", "whatsapp")) || {};
  const [allCustomers, items] = await Promise.all([listDocuments(env, "whatsapp_customers"), sortedCatalogue(env)]);
  if (!allCustomers.length) throw new Error("No customers saved yet");
  // Customers unticked in the admin ("send": false) are skipped, and anyone who replied STOP
  // never gets the catalogue again; older entries without the fields are included.
  const customers = allCustomers.filter((c) => c.send !== false && !c.unsubscribed);
  if (!customers.length) throw new Error("No customers are ticked to receive the catalogue.");

  const { style, intro, intro2 } = await sendSettings(env);
  let messages;
  if (mode === "pick") {
    messages = [sliderMessage(env, meta, items, style, intro)];
  } else if ((messages = fullPhotoMessages(env, meta, items, style, intro, intro2))) {
    // all items as big-photo sliders
  } else {
    if (!meta.live || !meta.live.templates || !meta.live.templates.length) {
      throw new Error("No approved catalogue yet. Submit it for WhatsApp approval first.");
    }
    // Photos are a send-time parameter, so the latest uploaded photo is used even
    // though the card text stays as approved.
    const imageBySlug = {};
    for (const it of items) if (it.image) imageBySlug[it.id] = it.image;
    for (const t of meta.live.templates) {
      for (const slug of t.slugs) if (!imageBySlug[slug]) throw new Error(`No photo for "${slug}".`);
    }
    messages = meta.live.templates.map((t) => carouselMessage(env, t, imageBySlug));
  }

  customers.sort((a, b) => (a.id < b.id ? -1 : 1));
  const phones = customers.map((c) => (c.phone || "").replace(/\D/g, "")).filter(Boolean);
  return { phones, messages };
}

// Meta signs every webhook call with the app secret (X-Hub-Signature-256). Without
// this check anyone who knows the Worker URL could fake "Catalogue" messages and make
// us send paid templates to any number.
async function verifyMetaSignature(env, rawBody, header) {
  if (!env.META_APP_SECRET || !header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.META_APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = header.slice(7).toLowerCase();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// ---- Auto-reply ----
// A customer who messages first opens a 24-hour window in which marketing templates
// don't count towards WhatsApp's per-user marketing limit (error 131049), so a reply
// to "Catalogue" / "Hi" gets through where a cold send is often held back.
// Owner's rule (24 Nov 2026): the catalogue goes automatically ONLY when the customer writes "Catalogue" (or an admin
// sends it). Greetings, "rates", "menu" and anything else get the help line message instead (helpLineReply).
const AUTO_REPLY_KEYWORDS = /(\bcatalogu?e?s?\b|कैटलॉग|कॅटलॉग)/i;
const AUTO_REPLY_GAP_MS = 12 * 3600 * 1000; // at most one automatic catalogue per customer per 12 hours

function wantsCatalogue(m) {
  return m.type === "text" && !!m.text && AUTO_REPLY_KEYWORDS.test(m.text);
}

// The order form's help line (Admin → Order form → Help line: site_content/orders.help = {phones, email}).
const shownLocal = (d) => { const l = d.length === 12 && d.startsWith("91") ? d.slice(2) : d; return l.length === 10 ? l.slice(0, 5) + " " + l.slice(5) : l; };
async function helpContact(env) {
  const orders = (await getDocument(env, "site_content", "orders").catch(() => null)) || {};
  const help = orders.help || {};
  const phones = (help.phones || []).map((p) => String(p).replace(/\D/g, "")).filter((d) => d.length >= 10).map(shownLocal);
  return { phones, email: String(help.email || "").trim() };
}

// Orders, credit and rates use one number (owner, 20 Nov 2026): Order recipients WhatsApp number 1, not this
// catalogue number. Replies here point customers to it.
async function orderNumber(env) {
  const orders = (await getDocument(env, "site_content", "orders").catch(() => null)) || {};
  const digits = String((orders.whatsapp || [])[0] || "919820132880").replace(/\D/g, "");
  const local = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  return { shown: local.length === 10 ? local.slice(0, 5) + " " + local.slice(5) : local, link: "https://wa.me/" + digits };
}

// Anything else a customer writes to the catalogue number (not "Catalogue", STOP/START or a card tap): the help line
// message, at most once a day (so a chat with an admin in Inbox isn't interrupted). Free: they wrote first.
async function helpLineReply(env, phone) {
  const key = "ordnum:" + phone;
  if (await env.CATALOGUE_IMAGES.get(key)) return;
  await env.CATALOGUE_IMAGES.put(key, "1", { expirationTtl: 86400 });
  const help = await helpContact(env);
  const contacts = help.phones.length ? help.phones.map((p) => "📞 " + p) : ["📞 " + (await orderNumber(env)).shown];
  if (help.email) contacts.push("✉️ " + help.email);
  const body = `Thank you for your message! 🙏\nFor orders, rates or any assistance, please contact *Sharhan Broilers* (call or WhatsApp):\n` +
    contacts.join("\n") + `\n\nTo get our catalogue, reply *Catalogue*.`;
  const res = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "text", text: { body, preview_url: false } }),
  });
  await noteChat(env, phone, "auto", body, sentId(res), "auto-reply");
}

// Instant answer to "Enquire Now" on a catalogue card. The tap opened a customer-service
// window, so a normal (free) message is allowed: the item, its details and the website link.
async function enquiryReply(env, m, item) {
  const phone = String(m.from || "").replace(/\D/g, "");
  if (!phone) return;
  const site = env.SITE_URL.replace(/\/$/, "");
  const details = pickCardText(item);
  const packs = (item.packs || []).length ? `\nPacks: ${item.packs.join(" / ")}` : "";
  const num = await ratesContact(env); // the help line mobiles (owner, 24 Nov 2026)
  const body = `*${item.name}*` +
    (details && details !== item.name ? `\n${details.replace(/\s*Packs?\s*:.*$/i, "")}` : "") + packs +
    `\n\nThank you for your enquiry! Our team will contact you shortly with today's rate.` +
    `\nTo order, call or WhatsApp us on *${num.shown}*` +
    `\nOr see details and order online:\n${site}/?item=${item.id}`;
  const res = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "text", text: { body, preview_url: true } }),
  });
  await noteChat(env, phone, "auto", body, sentId(res), "auto-reply");
}

// They asked for the catalogue, so they join the customer list (ticked for future sends).
async function addCustomerIfNew(env, customers, phone, name, at) {
  const key = phone.slice(-10);
  if (customers.some((c) => String(c.phone || "").replace(/\D/g, "").slice(-10) === key)) return;
  await addDocument(env, "whatsapp_customers", { name: name || "", phone, send: true, source: "auto-reply", addedAt: at });
}

// ---- Unsubscribe ----
// "STOP" (and the usual variants, in English / Hindi / Marathi) marks the customer as
// unsubscribed: they are never sent the catalogue again, not even by the auto-reply,
// until they send "START". The admin sees them under Customers → Unsubscribed.
const STOP_WORDS = /^\s*(stop|stop\s+(all|promotions?|messages?|sending)|unsubscribe|opt\s*-?\s*out|band\s*karo|bandh?\s*kara|बंद\s*(करो|करें|करा)?)\s*[.!]*\s*$/i;
const START_WORDS = /^\s*(start|subscribe|unstop|resume|opt\s*-?\s*in|शुरू\s*करो?|सुरू\s*करा)\s*[.!]*\s*$/i;

const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

// This number's entries in the customer list. Looks up the usual ways a number is saved first (a few reads), and only
// reads the whole list when none matches (a number saved in another format), to keep Firestore reads low.
async function customersOf(env, phone) {
  const ten = last10(phone);
  if (ten.length !== 10) return [];
  const forms = [...new Set([String(phone).replace(/\D/g, ""), "91" + ten, ten, "+91" + ten])];
  const found = (await Promise.all(forms.map((f) => queryDocuments(env, "whatsapp_customers", "phone", f).catch(() => null))));
  if (found.every((r) => r !== null)) {
    const mine = [...new Map(found.flat().map((c) => [c.id, c])).values()];
    if (mine.length) return mine;
  }
  return (await listDocuments(env, "whatsapp_customers")).filter((c) => last10(c.phone) === ten);
}

async function setSubscription(env, phone, name, unsubscribed, how) {
  const mine = await customersOf(env, phone);
  const at = new Date().toISOString();
  const change = unsubscribed
    ? { unsubscribed: true, send: false, unsubscribedAt: at, unsubscribedVia: how }
    : { unsubscribed: false, send: true, resubscribedAt: at };
  if (!mine.length) {
    // Not on the list yet: keep a record anyway, so a later auto-reply can't add them back ticked.
    if (unsubscribed) await addDocument(env, "whatsapp_customers", { name: name || "", phone, source: "unsubscribe", addedAt: at, ...change });
    return;
  }
  for (const c of mine) {
    const { id, ...rest } = c;
    await setDocument(env, "whatsapp_customers", id, { ...rest, ...change });
  }
}

async function isUnsubscribed(env, phone) {
  return (await customersOf(env, phone)).some((c) => c.unsubscribed);
}

async function subscriptionReply(env, m) {
  const phone = String(m.from || "").replace(/\D/g, "");
  // Typed, or a "Stop promotions" style button.
  if (!phone || (m.type !== "text" && m.type !== "button") || !m.text) return false;
  const stop = STOP_WORDS.test(m.text), start = !stop && START_WORDS.test(m.text);
  if (!stop && !start) return false;
  await setSubscription(env, phone, m.name, stop, "reply");
  const body = stop
    ? "You're unsubscribed. Sharhan Broilers won't send you the catalogue again.\nChanged your mind? Reply START."
    : "Welcome back! You'll receive the Sharhan Broilers catalogue again. Reply STOP anytime to unsubscribe.";
  const res = await graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "text", text: { body } }),
  });
  await noteChat(env, phone, "auto", body, sentId(res), "auto-reply");
  return true;
}

// WhatsApp's own "stop marketing messages" setting shows up as error 131050 on a send:
// treat it like a STOP so we stop trying (and paying for failed attempts).
async function noteMarketingOptOut(env, status) {
  const errs = Array.isArray(status.errors) ? status.errors : [];
  if (status.status === "failed" && errs.some((e) => e && Number(e.code) === 131050) && status.recipient) {
    await setSubscription(env, status.recipient, "", true, "whatsapp-setting");
  }
}

async function autoReply(env, m, origin) {
  const phone = String(m.from || "").replace(/\D/g, "");
  if (!phone) return;
  if (await subscriptionReply(env, m)) return;
  const settings = (await getDocument(env, "settings", "whatsapp")) || {};
  if (settings.autoReply === false) return;
  if (!wantsCatalogue(m)) return helpLineReply(env, phone);
  if (await isUnsubscribed(env, phone)) return; // they said STOP; "START" turns it back on
  const prev = await getDocument(env, "whatsapp_autoreply", phone);
  if (prev && prev.lastSentAt && Date.now() - new Date(prev.lastSentAt).getTime() < AUTO_REPLY_GAP_MS) return;

  const record = { phone, name: m.name || "", trigger: m.text.slice(0, 100), lastSentAt: new Date().toISOString(), ok: false, error: null };
  try {
    const [items, customers, meta] = await Promise.all([
      sortedCatalogue(env),
      listDocuments(env, "whatsapp_customers"),
      getDocument(env, "catalogue_meta", "whatsapp").then((x) => x || {}),
    ]);
    const send = (body) => graph(env, `${env.META_PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, ...body }),
    });

    // A swipeable slider (one message) is only possible as an approved template: the
    // product cards (Zodiac-style) once approved, otherwise the photo-card slider.
    let template = null;
    try {
      template = sliderMessage(env, meta, items, "photo", cleanIntro(settings.intro));
    } catch (e) {
      template = null; // not set up for this many items yet - fall back to photos below
    }
    if (template) {
      const res = await send({ type: "template", template });
      await noteChat(env, phone, "catalogue", catalogueLabel(template) + " · auto-reply", sentId(res), "auto-reply");
      record.ok = true;
      record.items = template.components[0].cards.length;
      record.format = template.name;
      await addDocument(env, "whatsapp_send_log", {
        sentBy: "auto-reply", sentAt: record.lastSentAt, templates: template.name, mode: "auto-reply",
        batchOffset: 0, batchSize: 1, successCount: 1, to: phone, items: record.items,
      });
      await addCustomerIfNew(env, customers, phone, m.name, record.lastSentAt);
      await setDocument(env, "whatsapp_autoreply", phone, record);
      return;
    }

    // Last resort: separate photo messages (allowed because the customer messaged first).
    const chosen = items.filter((it) => it.onWhatsApp && (it.imageTall || it.image)).slice(0, MAX_CARDS_PER_CAROUSEL);
    if (!chosen.length) throw new Error("No items are ticked for WhatsApp.");
    const goBase = `${origin}/go/`;
    await send({ type: "text", text: { body: `*Sharhan Broilers — today's catalogue* 🐔\nHere are our ${chosen.length} items. Tap a photo to see it full screen, or the link under it to order.` } });
    let sent = 0;
    for (const it of chosen) {
      const details = pickCardText(it);
      const packs = (it.packs || []).length ? `\nPacks: ${it.packs.join(" / ")}` : "";
      const caption = `*${it.name}*` + (details && details !== it.name ? `\n${details.replace(/\s*Packs?\s*:.*$/i, "")}` : "") + packs + `\nOrder: ${goBase}${it.id}`;
      await send({ type: "image", image: { link: it.imageTall || it.image, caption: caption.slice(0, 1024) } });
      sent++;
    }
    record.ok = true;
    record.items = sent;
    await noteChat(env, phone, "catalogue", "📷 Catalogue (" + sent + " photos) · auto-reply", "", "auto-reply");
    await addDocument(env, "whatsapp_send_log", {
      sentBy: "auto-reply", sentAt: record.lastSentAt, templates: "photo messages", mode: "auto-reply",
      batchOffset: 0, batchSize: 1, successCount: 1, to: phone, items: sent,
    });
    await addCustomerIfNew(env, customers, phone, m.name, record.lastSentAt);
  } catch (e) {
    record.error = e.message;
  }
  await setDocument(env, "whatsapp_autoreply", phone, record);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // Meta calls this to verify the webhook URL when you configure it.
    if (path === "/webhook" && request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      if (mode === "subscribe" && token === env.WEBHOOK_VERIFY_TOKEN) {
        return new Response(url.searchParams.get("hub.challenge"), { status: 200 });
      }
      return new Response("Forbidden", { status: 403 });
    }

    // Meta calls this whenever a customer sends a message or a delivery status changes.
    if (path === "/webhook" && request.method === "POST") {
      const raw = await request.text();
      const signed = await verifyMetaSignature(env, raw, request.headers.get("X-Hub-Signature-256"));
      // Once the app secret is configured, unsigned calls are rejected outright.
      if (env.META_APP_SECRET && !signed) return new Response("Forbidden", { status: 403 });
      const payload = JSON.parse(raw);
      for (const m of extractIncomingMessages(payload)) {
        if (await isHiddenNumber(env, m.from)) continue;
        // "Enquire Now" on a catalogue card: record which item, so the inbox reads clearly.
        let item = null;
        if (signed && m.type === "button" && m.payload && isValidSlug(m.payload)) {
          item = await getDocument(env, "catalogue", m.payload).catch(() => null);
          if (item) { item.id = m.payload; m.text = `🛒 Enquiry: ${item.name}`; m.enquiryItem = m.payload; }
        }
        await addDocument(env, "whatsapp_inbox", m);
        // Keep a copy of their photo / voice note / document straight away (Meta's copy doesn't last).
        if (signed && m.media && m.media.id) ctx.waitUntil(mediaFile(env, m.media.id).catch(() => {}));
        if (item) { ctx.waitUntil(enquiryReply(env, m, item).catch(() => {})); continue; }
        // Only for calls proven to come from Meta; after the response, so Meta gets its 200 straight away.
        if (signed) ctx.waitUntil(autoReply(env, m, url.origin).catch(() => {}));
      }
      for (const s of extractStatuses(payload)) {
        if (await isHiddenNumber(env, s.recipient)) continue;
        await addDocument(env, "whatsapp_status_log", s);
        if (signed) ctx.waitUntil(noteMarketingOptOut(env, s).catch(() => {}));
        if (signed) ctx.waitUntil(releaseNextMessage(env, s).catch(() => {}));
      }
      return new Response("EVENT_RECEIVED", { status: 200 });
    }

    // Public: catalogue photos (used by the website and fetched by Meta when sending).
    const imgMatch = path.match(/^\/catalogue-img\/([a-z0-9-]+)\.jpg$/);
    if (imgMatch && request.method === "GET") {
      const bytes = await env.CATALOGUE_IMAGES.get(imageKey(imgMatch[1]), "arrayBuffer");
      if (!bytes) return new Response("Not found", { status: 404, headers: CORS_HEADERS });
      return new Response(bytes, {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", ...CORS_HEADERS },
      });
    }

    // Public: product feed read by Meta Commerce Manager (scheduled data source).
    if (path === "/catalog-feed.csv" && request.method === "GET") {
      return new Response(await catalogFeedCsv(env), {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store", ...CORS_HEADERS },
      });
    }

    // Public: "Shop now" links in pick-any catalogues point here, so the website's
    // address can change (e.g. to the custom domain) without re-approving templates.
    const goMatch = path.match(/^\/go\/([a-z0-9-]+)$/);
    if (goMatch && request.method === "GET" && isValidSlug(goMatch[1])) {
      return Response.redirect(`${env.SITE_URL.replace(/\/$/, "")}/?item=${goMatch[1]}`, 302);
    }

    // Public: the order form asks whether a mobile number may choose credit terms.
    // The approved list itself (settings/credit) stays private; only yes/no comes back.
    if (path === "/credit-check" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const mobile = String(body.mobile || "").replace(/\D/g, "").slice(-10);
      if (mobile.length !== 10) return json({ approved: false });
      return json(await creditStatus(env, mobile));
    }

    // Public: the website's visitor watch (assets/track.js), for Admin → Visitors.
    if (path === "/track" && request.method === "POST") {
      return trackVisit(env, request).catch(() => json({ ok: false }, 500));
    }

    // Public: the order form notes who sent their weekly requirement.
    if (path === "/form-customer" && request.method === "POST") {
      return noteFormCustomer(env, request);
    }

    // Public: the rates set for one mobile number, shown in the order form's Enroll Now step.
    // customer_rates itself has no public access; only the typed number's rates come back.
    if (path === "/customer-rates" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const mobile = String(body.mobile || "").replace(/\D/g, "").slice(-10);
      if (mobile.length !== 10) return json({ rates: {} });
      const doc = await getDocument(env, "customer_rates", mobile).catch(() => null);
      let rates = (doc && doc.rates) || {};
      // Daily-rate customers: today's formula prices replace typed ones for the products that have a formula.
      let rateType = doc && doc.rateType;
      if (!rateType) rateType = ((await getDocument(env, "form_customers", mobile).catch(() => null)) || {}).rateType;
      // Hidden for now (owner, 18 Nov 2026): on only with DAILY_RATES = "on" in wrangler.toml.
      if (rateType === "daily" && env.DAILY_RATES === "on") {
        const [formulas, today] = await Promise.all([
          rateFormulas(env),
          getDocument(env, "rate_settings", "today").catch(() => null),
        ]);
        const level = [1, 2, 3].includes(Number(doc && doc.level)) ? Number(doc.level) : 1;
        const daily = dailyRates(formulas, today, level);
        if (Object.keys(daily).length) return json({ rates: { ...rates, ...daily }, daily: { day: (today && today.day) || "" } });
      }
      return json({ rates });
    }

    // Public: credit application with KYC photos (multipart form from the order form).
    if (path === "/credit-apply" && request.method === "POST") {
      return creditApply(env, request);
    }

    // Public: the unsubscribe link in catalogue emails (email.js); POST = Gmail's one-click unsubscribe.
    if (path === "/email-unsub" && (request.method === "GET" || request.method === "POST")) {
      return emailUnsubscribe(env, request, url).catch(() => json({ ok: false }, 500));
    }

    // Public: admin ID + password sign-in (wrong tries are counted and lock the ID).
    if (path === "/staff-login") return staffRoute(env, request, path, null, json);

    // Everything below is admin-only.
    let user;
    try {
      user = await requireAuthorizedUser(request, env);
    } catch (e) {
      if (["/inbox", "/my-rights", "/email-status", "/email-catalogue", "/chat-send", "/rates-send", "/rates-template","/usage", "/balance", "/balance-set", "/rate-sheet", "/purge-number", "/send-catalogue", "/catalogue-submit", "/catalogue-status", "/pick-submit", "/commerce-sync", "/products-submit", "/photo-submit", "/text-submit", "/kyc-delete"].includes(path) || path.startsWith("/catalogue-image/") || path.startsWith("/kyc/") || path.startsWith("/media/") || path.startsWith("/staff-")) {
        return json({ error: e.message }, 401);
      }
      return new Response("Not found", { status: 404 });
    }

    // Admin: users and passwords (staff.js).
    if (path.startsWith("/staff-")) {
      const res = await staffRoute(env, request, path, user, json);
      if (res) return res;
    }

    // Catalogue by email (email.js): only EMAIL_ADMINS (one Google sign-in); everyone else gets "Not found".
    if (path === "/email-status" || path === "/email-catalogue") {
      if (!isEmailAdmin(env, user)) return new Response("Not found", { status: 404 });
      try {
        if (path === "/email-status" && request.method === "GET") return json(await emailStatus(env));
        if (path === "/email-catalogue" && request.method === "POST") {
          return json(await sendCatalogueEmails(env, user, await request.json().catch(() => ({})), sortedCatalogue, url.origin));
        }
      } catch (e) {
        return json({ error: e.message }, 400);
      }
      return new Response("Not found", { status: 404 });
    }

    // Inbox chat view: send a typed reply (the Inbox right is checked above, ROUTE_RIGHTS).
    if (path === "/chat-send" && request.method === "POST") {
      try {
        return json(await chatSend(env, user, await request.json().catch(() => ({}))));
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    // Admin: the signed-in person's rights (which tabs Admin shows).
    if (path === "/my-rights" && request.method === "GET") return json({ rights: await rightsOf(env, user), manager: isManager(env, user) });
    const needs = routeRights(path);
    if (needs) {
      const mine = await rightsOf(env, user);
      if (!needs.some((r) => mine.includes(r))) return json({ error: "You don't have the right to do this. Ask the main admin (Admin → Users → Rights)." }, 403);
    }

    // Admin (Inbox / Send right): a customer's photo, voice note, video or document from their WhatsApp message.
    const mediaMatch = path.match(/^\/media\/([0-9]{5,40})$/);
    if (mediaMatch && request.method === "GET") {
      try {
        const f = await mediaFile(env, mediaMatch[1]);
        return new Response(f.bytes, { headers: { "Content-Type": f.mime, "Cache-Control": "private, no-store", ...CORS_HEADERS } });
      } catch (e) {
        return json({ error: e.message }, 404);
      }
    }

    // Admin: one KYC photo of a credit application.
    const kycMatch = path.match(/^\/kyc\/(\d{10})\/([a-z_]+)$/);
    if (kycMatch && request.method === "GET" && KYC_SLOTS.includes(kycMatch[2])) {
      const bytes = await env.CATALOGUE_IMAGES.get(kycKey(kycMatch[1], kycMatch[2]), "arrayBuffer");
      if (!bytes) return json({ error: "Not found" }, 404);
      return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", ...CORS_HEADERS } });
    }

    // Main admin: remove a number from every record.
    if (path === "/purge-number" && request.method === "POST") {
      if (!isManager(env, user)) return json({ error: "Only the main admin can do this." }, 403);
      const body = await request.json().catch(() => ({}));
      const digits = String(body.mobile || "").replace(/\D/g, "");
      const mobile = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
      if (!/^[0-9]{10}$/.test(mobile)) return json({ error: "Enter the 10-digit mobile number." }, 400);
      try {
        return json(await purgeNumber(env, mobile, body.confirm === true));
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    // Admin: WhatsApp messages and charges, today and this month.
    if (path === "/usage" && request.method === "GET") {
      try {
        return json(await whatsappUsage(env));
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    // Rate admins: send a customer's rates from this number, and the state of its template (sent for approval
    // the first time it's asked for; POST sends it again after a rejection).
    if (path === "/rates-send" && request.method === "POST") {
      try {
        return json(await ratesSend(env, user, await request.json().catch(() => ({}))));
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }
    if (path === "/rates-template") {
      try {
        if (request.method === "POST") {
          const t = await ratesTemplate(env, false);
          if (t && t.status !== "REJECTED") return json(t);
          return json(await submitRatesTemplate(env, t));
        }
        return json((await ratesTemplate(env, true)) || {});
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    // Admin: the approximate WhatsApp balance, and correcting it from Meta's figure.
    // Rate admins: the owner's rate sheet (Worker secret), for Admin → Rates → "Set up rate sheet".
    if (path === "/rate-sheet" && request.method === "GET") {
      return json({ lines: rateSheetDefault(env) });
    }

    if (path === "/balance" && request.method === "GET") {
      try {
        return json(await whatsappBalance(env));
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }
    if (path === "/balance-set" && request.method === "POST") {
      const { amount } = await request.json().catch(() => ({}));
      if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 10000000) return json({ error: "Enter the balance in rupees." }, 400);
      try {
        return json(await setWhatsappBalance(env, Math.round(amount * 100) / 100));
      } catch (e) {
        return json({ error: e.message }, 502);
      }
    }

    // Admin: delete an application's KYC photos (the decision and details are kept).
    if (path === "/kyc-delete" && request.method === "POST") {
      const { mobile } = await request.json().catch(() => ({}));
      const m = String(mobile || "").replace(/\D/g, "");
      if (m.length !== 10) return json({ error: "Invalid mobile" }, 400);
      for (const slot of KYC_SLOTS) await env.CATALOGUE_IMAGES.delete(kycKey(m, slot));
      const app = await getDocument(env, "credit_applications", m);
      if (app) await setDocument(env, "credit_applications", m, { ...app, docs: [], docsDeletedAt: new Date().toISOString(), docsDeletedBy: user.email });
      return json({ ok: true });
    }

    const uploadMatch = path.match(/^\/catalogue-image\/([a-z0-9-]+)$/);
    if (uploadMatch && request.method === "POST") {
      const slug = uploadMatch[1];
      if (!isValidSlug(slug)) return json({ error: "Invalid item id" }, 400);
      const bytes = await request.arrayBuffer();
      const head = new Uint8Array(bytes.slice(0, 3));
      if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) return json({ error: "Photo must be a JPEG" }, 400);
      if (bytes.byteLength > MAX_IMAGE_BYTES) return json({ error: "Photo is larger than 2 MB" }, 400);
      await env.CATALOGUE_IMAGES.put(imageKey(slug), bytes);
      return json({ url: `${url.origin}/catalogue-img/${slug}.jpg?v=${Date.now()}` });
    }

    if (path === "/catalogue-submit" && request.method === "POST") {
      try {
        return json({ pending: await submitCatalogue(env, user, url.origin) });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/commerce-sync" && request.method === "POST") {
      try {
        return json(await syncCommerceCatalog(env));
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/products-submit" && request.method === "POST") {
      try {
        if (!env.META_CATALOG_ID) throw new Error("Connect the WhatsApp product catalogue first.");
        return json({ products: await submitProductsTemplate(env) });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/text-submit" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      try {
        return json({ text: await submitTextTemplate(env, parseInt(body.size, 10)) });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/photo-submit" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      try {
        return json({ photo: await submitPhotoTemplate(env, parseInt(body.size, 10)) });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/pick-submit" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      try {
        return json({ pick: await submitPickTemplate(env, parseInt(body.size, 10), url.origin) });
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    if (path === "/catalogue-status" && request.method === "GET") {
      try {
        return json({ ...(await refreshStatus(env)), autoReplyReady: !!env.META_APP_SECRET, catalogConnected: !!env.META_CATALOG_ID });
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    if (path === "/inbox" && request.method === "GET") {
      const docs = await listDocuments(env, "whatsapp_inbox");
      docs.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
      return json({ messages: docs });
    }

    if (path === "/send-catalogue" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const offset = Math.max(0, parseInt(body.offset, 10) || 0);
      const limit = Math.min(SEND_BATCH_MAX, Math.max(1, parseInt(body.limit, 10) || SEND_BATCH_MAX));
      try {
        return json(await sendCatalogueBatch(env, user, offset, limit, body.mode, String(body.run || "")));
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }

    return new Response("Not found", { status: 404 });
  },
};
