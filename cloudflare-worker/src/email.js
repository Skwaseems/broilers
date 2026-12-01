// Catalogue by email through Brevo (2 Dec 2026). Only EMAIL_ADMINS (wrangler.toml) see and use it: one Google
// sign-in, not admin IDs. Same list as EMAIL_ADMINS in admin.html and isEmailAdmin() in firestore.rules.
// Mail goes out from our own domain (sharhanbroilers.co.in, authenticated in Brevo with DKIM / SPF / DMARC at
// GoDaddy), which is what keeps it out of Spam. The Brevo API key is the Worker secret BREVO_API_KEY.
//  - email_contacts/{email}: who gets it (Admin writes; the unsubscribe link sets unsubscribed).
//  - email_settings/main: sender email, sender name, reply-to, message (Admin writes).
//  - email_log: one entry per send (Worker writes).
import { getDocument, setDocument, addDocument, listDocuments } from "./firestore.js";

const BREVO = "https://api.brevo.com/v3";
const EMAIL_RE = /^[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[a-z]{2,}$/i;
export const validEmail = (e) => typeof e === "string" && e.length <= 80 && EMAIL_RE.test(e);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Links in emails use the main address: spam filters distrust workers.dev / pages.dev links.
// /p/<slug> and /catalogue-img/ there redirect (firebase.json); unsubscribe.html calls /email-unsub.
const MAIN_SITE = "https://sharhanbroilers.co.in";
const BATCH = 10; // emails per request (Cloudflare's free plan allows 50 outside calls per request)
const DAY_LIMIT = 300; // Brevo's free plan: 300 emails a day
const istDay = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

export function isEmailAdmin(env, user) {
  if (!user || user.sb_user || !user.email_verified) return false;
  const list = String(env.EMAIL_ADMINS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(String(user.email || "").toLowerCase());
}

async function brevo(env, path, init = {}) {
  if (!env.BREVO_API_KEY) throw new Error("Brevo isn't connected yet (the Worker secret BREVO_API_KEY is missing).");
  const res = await fetch(BREVO + path, {
    ...init,
    headers: { "api-key": env.BREVO_API_KEY, Accept: "application/json", "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.code || "Brevo error " + res.status);
  return data;
}

// Unsubscribe links are signed with a key derived from the service account (nothing extra to set up).
let unsubKey = null;
async function unsubToken(env, email) {
  if (!unsubKey) {
    const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("sharhan-unsub:" + sa.private_key));
    unsubKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", unsubKey, new TextEncoder().encode(email.toLowerCase())));
  return [...sig.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The help line under the order form (Admin → Order form → Help line).
async function helpLine(env) {
  const orders = (await getDocument(env, "site_content", "orders").catch(() => null)) || {};
  const help = orders.help || {};
  const phones = (Array.isArray(help.phones) ? help.phones : []).map((p) => String(p).replace(/\D/g, "").slice(-10)).filter((p) => p.length === 10).slice(0, 2);
  return { phones, email: validEmail(help.email) ? help.email : "" };
}

async function settingsOf(env) {
  const s = (await getDocument(env, "email_settings", "main").catch(() => null)) || {};
  return {
    fromEmail: validEmail(s.fromEmail) ? s.fromEmail : "",
    fromName: String(s.fromName || "Sharhan Broilers").replace(/[\u0000-\u001f<>"]/g, " ").trim().slice(0, 60) || "Sharhan Broilers",
    replyTo: validEmail(s.replyTo) ? s.replyTo : "",
    message: String(s.message || "").trim().slice(0, 1500),
  };
}

const button = (href, text) => `<a href="${esc(href)}" style="display:inline-block;background:#846e3e;color:#ffffff;padding:10px 16px;border-radius:4px;text-decoration:none;font-weight:bold;font-size:14px;">${esc(text)}</a>`;

// Built once per send; each person's greeting and unsubscribe link replace {{GREETING}} and {{UNSUB}}.
// Always a plain-text copy too: mail with only HTML and pictures looks like spam.
function catalogueMail(items, set, help, style) {
  const site = MAIN_SITE;
  const ownImage = (u) => String(u || "").replace(/^https:\/\/[^/]+\.workers\.dev(\/catalogue-img\/)/, MAIN_SITE + "$1").replace(/\?.*$/, "");
  const shown = (p) => p.slice(0, 5) + " " + p.slice(5);
  const contactHtml = [...help.phones.map((p) => `<a href="tel:+91${p}" style="color:#846e3e;font-weight:bold;text-decoration:none;">${shown(p)}</a>`),
    ...(help.email ? [`<a href="mailto:${esc(help.email)}" style="color:#846e3e;font-weight:bold;text-decoration:none;">${esc(help.email)}</a>`] : [])].join(" &nbsp;·&nbsp; ");
  const contactText = [...help.phones.map(shown), help.email].filter(Boolean).join(", ");
  const msgHtml = set.message ? set.message.split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px;">${esc(p).replace(/\n/g, "<br>")}</p>`).join("") : "";
  const formUrl = site + "/?order=1&utm_source=email";
  const footHtml = `<p style="margin:16px 0 0;font-size:12px;color:#6b6860;">You get this email because you asked Sharhan Broilers for our catalogue. <a href="{{UNSUB}}" style="color:#6b6860;">Unsubscribe</a></p>`;
  const footText = "To stop these emails: {{UNSUB}}";
  const page = (inner) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1c1b19;background:#ffffff;">
<div style="max-width:600px;">${inner}</div></body></html>`;

  if (style === "photos") {
    const cell = (it) => {
      const link = `${site}/p/${encodeURIComponent(it.id)}`;
      return `<td valign="top" width="50%" style="padding:8px;"><a href="${esc(link)}"><img src="${esc(ownImage(it.image))}" alt="${esc(it.name)}" width="260" style="display:block;width:100%;max-width:260px;height:auto;border-radius:4px;border:0;"></a>
<div style="font-size:15px;font-weight:bold;margin:8px 0 4px;">${esc(it.name)}</div>
${it.spec ? `<div style="font-size:13px;color:#54535c;margin:0 0 8px;">${esc(it.spec)}</div>` : ""}</td>`;
    };
    let rows = "";
    for (let i = 0; i < items.length; i += 2) rows += `<tr>${cell(items[i])}${items[i + 1] ? cell(items[i + 1]) : '<td width="50%"></td>'}</tr>`;
    const html = page(`<p style="margin:0 0 12px;">{{GREETING}}</p>${msgHtml}
<p style="margin:0 0 16px;">${button(formUrl, "Fill your weekly requirement")}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
<p style="margin:16px 0 0;">Regards,<br><b>${esc(set.fromName)}</b>${contactHtml ? "<br>" + contactHtml : ""}</p>${footHtml}`);
    const text = ["{{GREETING}}", "", set.message, set.message ? "" : null, "Fill your weekly requirement: " + formUrl, "", "Our products:",
      ...items.map((it) => "- " + it.name + (it.spec ? ": " + it.spec : "") + "\n  " + site + "/p/" + encodeURIComponent(it.id)),
      "", "Regards,", set.fromName, contactText || null, site, "", footText].filter((l) => l !== null).join("\n");
    return { html, text };
  }
  // Simple (default): reads like a letter. One photo, product names as text, one button.
  const first = items[0];
  const html = page(`<p style="margin:0 0 12px;">{{GREETING}}</p>${msgHtml}
${first ? `<p style="margin:0 0 12px;"><img src="${esc(ownImage(first.image))}" alt="${esc(first.name)}" width="220" style="display:block;width:220px;max-width:100%;height:auto;border-radius:4px;border:0;"></p>` : ""}
<p style="margin:0 0 12px;"><b>We supply:</b> ${items.map((it) => esc(it.name)).join(", ")}.</p>
<p style="margin:0 0 16px;">${button(formUrl, "Fill your weekly requirement")}</p>
<p style="margin:0;">Regards,<br><b>${esc(set.fromName)}</b>${contactHtml ? "<br>" + contactHtml : ""}</p>${footHtml}`);
  const text = ["{{GREETING}}", "", set.message, set.message ? "" : null, "We supply: " + items.map((it) => it.name).join(", ") + ".", "",
    "Fill your weekly requirement: " + formUrl, "", "Regards,", set.fromName, contactText || null, site, "", footText].filter((l) => l !== null).join("\n");
  return { html, text };
}

// Admin: is Brevo connected, the sender, today's count, Brevo's remaining credits.
export async function emailStatus(env) {
  const set = await settingsOf(env);
  const out = { connected: !!env.BREVO_API_KEY, fromEmail: set.fromEmail, sentToday: parseInt((await env.CATALOGUE_IMAGES.get("emailday:" + istDay())) || "0", 10) || 0, dayLimit: DAY_LIMIT };
  if (!env.BREVO_API_KEY) return out;
  // A key restricted to sending (Brevo's "Restricted" keys) can't read the account, stats or domains: those parts
  // are then simply left out, and only a failed send shows a real problem.
  try {
    const acc = await brevo(env, "/account").catch(() => null);
    if (acc) {
      out.account = acc.email || "";
      const plan = (acc.plan || []).find((p) => p.creditsType === "sendLimit") || (acc.plan || [])[0];
      if (plan) { out.plan = plan.type || ""; out.credits = plan.credits; }
    }
    // Last 7 days of catalogue emails (Brevo's counts).
    const r = await brevo(env, "/smtp/statistics/aggregatedReport?days=7&tag=catalogue").catch(() => null);
    if (r) out.week = { sent: r.requests || 0, delivered: r.delivered || 0, opened: r.uniqueOpens || 0, clicked: r.uniqueClicks || 0,
      bounced: (r.hardBounces || 0) + (r.softBounces || 0), blocked: r.blocked || 0, spam: r.spamReports || 0, unsubscribed: r.unsubscribed || 0 };
    // Is our domain authenticated? (Mail from an unauthenticated domain lands in Spam.)
    const domain = set.fromEmail.split("@")[1];
    if (domain) {
      let missing = false;
      const d = await brevo(env, "/senders/domains/" + encodeURIComponent(domain)).catch((e) => { missing = /not.?found|does not exist/i.test(e.message); return null; });
      if (d) out.domain = { name: domain, authenticated: !!d.authenticated, verified: !!d.verified };
      else if (missing) out.domain = { name: domain, missing: true };
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

// One batch of the send. The first batch works out who gets it and builds the email, kept in KV for an hour under
// the send's run id; later batches read it from there (no Firestore reads per batch).
export async function sendCatalogueEmails(env, user, body, sortedCatalogue, origin) {
  const offset = Math.max(0, parseInt(body.offset, 10) || 0);
  const run = /^[a-z0-9]{12,40}$/.test(String(body.run || "")) ? String(body.run) : "";
  const runKey = run ? "emailrun:" + run : "";
  const test = body.mode === "test";
  let plan = runKey && offset > 0 ? await env.CATALOGUE_IMAGES.get(runKey, "json").catch(() => null) : null;
  if (!plan) {
    const set = await settingsOf(env);
    if (!set.fromEmail) throw new Error("Type the sender email (e.g. catalogue@sharhanbroilers.co.in) and Save first.");
    // Only our authenticated domain: any other sender (even a one-letter typo) fails or lands in Spam.
    const own = String(env.EMAIL_DOMAIN || "sharhanbroilers.co.in").toLowerCase();
    if (set.fromEmail.split("@")[1] !== own) throw new Error(`The sender email must end with @${own} (it is ${set.fromEmail}). Fix it under Sender & message and Save.`);
    const subject = String(body.subject || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120) || "Product list from Sharhan Broilers";
    const all = await sortedCatalogue(env);
    let items = all.filter((it) => it.onWhatsApp && it.image && !it.placeholder);
    if (!items.length) items = all.filter((it) => it.onWebsite !== false && it.image && !it.placeholder);
    if (!items.length) throw new Error("No products with photos to show.");
    items = items.slice(0, 30);
    let to;
    if (test) to = [{ email: String(user.email).toLowerCase(), name: "" }];
    else {
      const seen = new Set();
      to = (await listDocuments(env, "email_contacts")).filter((c) => !c.unsubscribed && validEmail(c.email))
        .map((c) => ({ email: c.email.toLowerCase(), name: String(c.name || "").trim() }))
        .filter((c) => !seen.has(c.email) && seen.add(c.email))
        .sort((a, b) => (a.email < b.email ? -1 : 1));
    }
    if (!to.length) throw new Error("No email addresses to send to.");
    const mail = catalogueMail(items, set, await helpLine(env), body.style === "photos" ? "photos" : "simple");
    plan = { to, subject, mail, from: { email: set.fromEmail, name: set.fromName }, replyTo: set.replyTo, style: body.style === "photos" ? "photos" : "simple" };
    if (runKey && plan.to.length > BATCH) await env.CATALOGUE_IMAGES.put(runKey, JSON.stringify(plan), { expirationTtl: 3600 }).catch(() => {});
  }

  const dayKey = "emailday:" + istDay();
  const sentToday = parseInt((await env.CATALOGUE_IMAGES.get(dayKey)) || "0", 10) || 0;
  const room = Math.max(0, DAY_LIMIT - sentToday);
  const batch = plan.to.slice(offset, offset + Math.min(BATCH, room));
  if (!batch.length && offset < plan.to.length) {
    return { total: plan.to.length, offset, nextOffset: null, results: [], limitReached: true };
  }
  const results = [];
  const unsubBase = origin + "/email-unsub";
  for (const { email, name } of batch) {
    const t = await unsubToken(env, email);
    const unsub = `${MAIN_SITE}/unsubscribe.html?e=${encodeURIComponent(email)}&t=${t}`;
    const oneClick = `${unsubBase}?e=${encodeURIComponent(email)}&t=${t}`;
    const greeting = name ? "Dear " + name + "," : "Hello,";
    const msg = {
      sender: plan.from,
      to: [name ? { email, name: name.slice(0, 60) } : { email }],
      subject: plan.subject,
      htmlContent: plan.mail.html.replace("{{GREETING}}", () => esc(greeting)).replace("{{UNSUB}}", () => esc(unsub)),
      textContent: plan.mail.text.replace("{{GREETING}}", () => greeting).replace("{{UNSUB}}", () => unsub),
      // One-click unsubscribe in Gmail / Yahoo (they expect it on bulk mail).
      headers: { "List-Unsubscribe": `<${oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      tags: [test ? "catalogue-test" : "catalogue"],
    };
    if (plan.replyTo) msg.replyTo = { email: plan.replyTo };
    try {
      await brevo(env, "/smtp/email", { method: "POST", body: JSON.stringify(msg) });
      results.push({ to: email, ok: true });
    } catch (e) {
      results.push({ to: email, ok: false, error: e.message });
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  if (okCount) await env.CATALOGUE_IMAGES.put(dayKey, String(sentToday + okCount), { expirationTtl: 2 * 86400 }).catch(() => {});

  const next = offset + batch.length;
  const done = next >= plan.to.length;
  const stopped = !done && sentToday + okCount >= DAY_LIMIT;
  if (offset === 0 || done || stopped) {
    await addDocument(env, "email_log", {
      by: String(user.email), at: new Date().toISOString(), subject: plan.subject, style: plan.style, test,
      batchOffset: offset, batchSize: results.length, okCount, total: plan.to.length,
    }).catch(() => {});
  }
  if ((done || stopped) && runKey) await env.CATALOGUE_IMAGES.delete(runKey).catch(() => {});
  return { total: plan.to.length, offset, nextOffset: done || stopped ? null : next, results, limitReached: stopped, stoppedAt: stopped ? next : null };
}

// ---- Unsubscribe (public): GET from unsubscribe.html (?json=1) or the Worker's own page; POST = one-click from Gmail ----
export async function emailUnsubscribe(env, request, url) {
  const email = String(url.searchParams.get("e") || "").trim().toLowerCase();
  const t = String(url.searchParams.get("t") || "");
  const cors = { "Access-Control-Allow-Origin": "*" };
  const page = (msg, extra = "") => new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sharhan Broilers</title>
<body style="font-family:Arial,sans-serif;max-width:480px;margin:40px auto;padding:0 16px;color:#1c1b19;"><h2>Sharhan Broilers</h2><p>${esc(msg)}</p>${extra}</body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const asJson = url.searchParams.get("json") === "1" || request.method === "POST";
  const reply = (ok, msg) => (asJson ? new Response(JSON.stringify({ ok }), { status: ok ? 200 : 400, headers: { "Content-Type": "application/json", ...cors } }) : page(msg));
  if (!validEmail(email) || t !== (await unsubToken(env, email))) return reply(false, "This link isn't valid.");
  const doc = (await getDocument(env, "email_contacts", email).catch(() => null)) || { email };
  // &undo=1: "Subscribe again" (only the person with this signed link can do it).
  if (url.searchParams.get("undo") === "1") {
    const { unsubscribedAt, ...rest } = doc;
    await setDocument(env, "email_contacts", email, { ...rest, email, unsubscribed: false });
    return reply(true, "Done. You'll get our catalogue emails again.");
  }
  await setDocument(env, "email_contacts", email, { ...doc, email, unsubscribed: true, unsubscribedAt: new Date().toISOString() });
  if (!asJson) {
    const undo = `${url.pathname}?e=${encodeURIComponent(email)}&t=${t}&undo=1`;
    return page("Done. You won't get our catalogue emails any more.", `<p><a href="${esc(undo)}" style="color:#846e3e;font-weight:bold;">Unsubscribed by mistake? Subscribe again</a></p>`);
  }
  return reply(true, "Done.");
}
