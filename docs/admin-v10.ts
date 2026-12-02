// AVENOIR admin API, used by admin.html on the website. Every request needs the owner's password in the
// "x-admin-key" header, compared with the ADMIN_KEY secret (set in Supabase → Edge Functions → Secrets).
// Without ADMIN_KEY set, everything is refused.
//   {action:"orders"}                                    → newest 200 orders with delivery details
//   {action:"set_fulfillment", ref, status}              → new | preparing | shipped | delivered | cancelled
//   {action:"products"}                                  → products
//   {action:"update_product", key, price_aed?, extra_strap_aed?, active?, stock?}
//   {action:"channels", days?}                           → visits / watch views / checkouts / paid orders per source (read-only)
//   {action:"daily", days?}                             → per day (Asia/Dubai) for the last 14 days: visitors, watch views, checkouts, paid, revenue (read-only)
//   {action:"shipping"}                                  → delivery zones + gift settings
//   {action:"update_zone", code, price_aed?, enabled?, days_en?, days_ar?}   (a zone can only be switched on with a price)
//   {action:"update_gift", gift_enabled?, gift_wrap_aed?}
//   {action:"update_order", ref, status?, tracking_no?, courier?, admin_note?}   (status "shipped" also stamps shipped_at)
//   {action:"callme"}                                    → «Not ready yet? Let me call you» list (newest 200): name, WhatsApp number, watch
//   {action:"callme_done", id, done}                     → marks a person as contacted (or back to waiting)
//   {action:"settings"} / {action:"update_settings", sender_name?, sender_phone?, sender_address?, sender_city?, label_size?}  → sender block for the printed parcel label
const ORIGINS = ["https://avenoir911-cloud.github.io", "https://avenoirlab.com", "https://www.avenoirlab.com", "http://localhost:8811"];
const STATUSES = ["new", "preparing", "shipped", "delivered", "cancelled"];

const cors = (req: Request) => {
  const o = req.headers.get("origin") ?? "";
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type, x-admin-key", "Vary": "Origin" };
};
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors(req) } });

async function same(a: string, b: string) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

// one name per channel: utm_source (ig → instagram, wa → whatsapp) + campaign, else the referring site, else direct
const ALIAS: Record<string, string> = { ig: "instagram", insta: "instagram", wa: "whatsapp", fb: "facebook", tt: "tiktok", sc: "snapchat" };
function channel(e: { utm_source?: string | null; utm_campaign?: string | null; referrer?: string | null }) {
  const s = (e.utm_source ?? "").trim().toLowerCase();
  if (s) { const c = (e.utm_campaign ?? "").trim().toLowerCase(); return (ALIAS[s] ?? s) + (c ? " / " + c : ""); }
  const r = (e.referrer ?? "").trim().toLowerCase().replace(/^www\.|^l\.|^lm\.|^m\./, "");
  if (r) { if (/instagram/.test(r)) return "instagram"; if (/facebook/.test(r)) return "facebook"; if (/whatsapp|wa\.me/.test(r)) return "whatsapp"; if (/google\./.test(r)) return "google"; return r; }
  return "direct";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "method" }, 405);
  const key = Deno.env.get("ADMIN_KEY") ?? "";
  if (key.length < 8) return json(req, { error: "Admin password not set up yet." }, 503);
  if (!(await same(req.headers.get("x-admin-key") ?? "", key))) {
    await new Promise((r) => setTimeout(r, 900));
    return json(req, { error: "Wrong password." }, 401);
  }
  const b = await req.json().catch(() => ({}));
  const sbUrl = Deno.env.get("SUPABASE_URL")!, sbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const sb = (path: string, init: RequestInit = {}) =>
    fetch(`${sbUrl}/rest/v1/${path}`, { ...init, headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers ?? {}) } });

  if (b.action === "orders") {
    const r = await sb("orders?select=ref,created_at,customer_name,customer_phone,customer_email,emirate,address,customer_note,country,city,shipping_aed,gift_wrap,gift_message,gift_hide_price,gift_aed,model,options,extras,amount_aed,ziina_status,paid_at,fulfillment_status,fulfillment_updated_at,tracking_no,courier,admin_note,shipped_at,test&order=created_at.desc&limit=200");
    return json(req, { orders: r.ok ? await r.json() : [] }, r.ok ? 200 : 500);
  }
  if (b.action === "set_fulfillment") {
    if (!/^AV-[A-Z0-9]{6}$/.test(b.ref ?? "") || !STATUSES.includes(b.status)) return json(req, { error: "bad input" }, 400);
    const r = await sb(`orders?ref=eq.${b.ref}`, { method: "PATCH", body: JSON.stringify({ fulfillment_status: b.status, fulfillment_updated_at: new Date().toISOString() }) });
    return json(req, { ok: r.ok }, r.ok ? 200 : 500);
  }
  if (b.action === "update_order") {
    if (!/^AV-[A-Z0-9]{6}$/.test(b.ref ?? "")) return json(req, { error: "bad ref" }, 400);
    const patch: Record<string, unknown> = {};
    if ("status" in b) { if (!STATUSES.includes(b.status)) return json(req, { error: "bad status" }, 400); patch.fulfillment_status = b.status; patch.fulfillment_updated_at = new Date().toISOString(); if (b.status === "shipped") patch.shipped_at = new Date().toISOString(); }
    const txt = (f: string, max: number) => { if (f in b) { if (!(b[f] === null || (typeof b[f] === "string" && b[f].length <= max))) return false; patch[f] = typeof b[f] === "string" ? (b[f].trim() || null) : null; } return true; };
    if (!txt("tracking_no", 60) || !txt("courier", 40) || !txt("admin_note", 1000)) return json(req, { error: "bad text" }, 400);
    if (!Object.keys(patch).length) return json(req, { error: "nothing to change" }, 400);
    const r = await sb(`orders?ref=eq.${b.ref}&select=ref,fulfillment_status,fulfillment_updated_at,tracking_no,courier,admin_note,shipped_at`, { method: "PATCH", body: JSON.stringify(patch) });
    return json(req, { ok: r.ok, order: r.ok ? (await r.json())[0] ?? null : null }, r.ok ? 200 : 500);
  }
  if (b.action === "callme") {
    const r = await sb("callme?select=id,created_at,name,phone,model,lang,contacted_at&order=created_at.desc&limit=200");
    return json(req, { people: r.ok ? await r.json() : [] }, r.ok ? 200 : 500);
  }
  if (b.action === "callme_done") {
    if (!Number.isInteger(b.id) || typeof b.done !== "boolean") return json(req, { error: "bad input" }, 400);
    const r = await sb(`callme?id=eq.${b.id}&select=id,contacted_at`, { method: "PATCH", body: JSON.stringify({ contacted_at: b.done ? new Date().toISOString() : null }) });
    return json(req, { ok: r.ok, person: r.ok ? (await r.json())[0] ?? null : null }, r.ok ? 200 : 500);
  }
  if (b.action === "settings") {
    const r = await sb("shop_settings?select=sender_name,sender_phone,sender_address,sender_city,label_size&id=eq.1");
    return json(req, { settings: r.ok ? (await r.json())[0] ?? null : null }, r.ok ? 200 : 500);
  }
  if (b.action === "update_settings") {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    for (const [f, max] of [["sender_name", 60], ["sender_phone", 30], ["sender_address", 200], ["sender_city", 60]] as [string, number][])
      if (f in b) { if (!(b[f] === null || (typeof b[f] === "string" && b[f].length <= max))) return json(req, { error: "bad " + f }, 400); patch[f] = typeof b[f] === "string" ? (b[f].trim() || null) : null; }
    if ("label_size" in b) { if (!["100x150", "a4", "a5"].includes(b.label_size)) return json(req, { error: "bad size" }, 400); patch.label_size = b.label_size; }
    const r = await sb("shop_settings?id=eq.1&select=sender_name,sender_phone,sender_address,sender_city,label_size", { method: "PATCH", body: JSON.stringify(patch) });
    return json(req, { ok: r.ok, settings: r.ok ? (await r.json())[0] ?? null : null }, r.ok ? 200 : 500);
  }
  if (b.action === "products") {
    const r = await sb("products?select=key,name,price_aed,extra_strap_aed,active,stock,updated_at&order=sort");
    return json(req, { products: r.ok ? await r.json() : [] }, r.ok ? 200 : 500);
  }
  if (b.action === "update_product") {
    if (!/^[a-z0-9-]{2,30}$/.test(b.key ?? "")) return json(req, { error: "bad key" }, 400);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
    if ("price_aed" in b) { if (!(b.price_aed === null || int(b.price_aed, 2, 100000))) return json(req, { error: "bad price" }, 400); patch.price_aed = b.price_aed; }
    if ("extra_strap_aed" in b) { if (!int(b.extra_strap_aed, 0, 10000)) return json(req, { error: "bad strap price" }, 400); patch.extra_strap_aed = b.extra_strap_aed; }
    if ("active" in b) { if (typeof b.active !== "boolean") return json(req, { error: "bad active" }, 400); patch.active = b.active; }
    if ("stock" in b) { if (!(b.stock === null || int(b.stock, 0, 100000))) return json(req, { error: "bad stock" }, 400); patch.stock = b.stock; }
    const r = await sb(`products?key=eq.${b.key}`, { method: "PATCH", body: JSON.stringify(patch) });
    return json(req, { ok: r.ok, product: r.ok ? (await r.json())[0] : null }, r.ok ? 200 : 500);
  }
  const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
  if (b.action === "shipping") {
    const [z, s] = await Promise.all([sb("shipping_zones?select=code,name_en,name_ar,price_aed,enabled,days_en,days_ar&order=sort"), sb("shop_settings?select=gift_enabled,gift_wrap_aed&id=eq.1")]);
    return json(req, { zones: z.ok ? await z.json() : [], gift: s.ok ? (await s.json())[0] ?? null : null }, z.ok && s.ok ? 200 : 500);
  }
  if (b.action === "update_zone") {
    if (!/^[A-Z]{2,10}$/.test(b.code ?? "")) return json(req, { error: "bad zone" }, 400);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if ("price_aed" in b) { if (!(b.price_aed === null || int(b.price_aed, 0, 5000))) return json(req, { error: "bad price" }, 400); patch.price_aed = b.price_aed; }
    if ("enabled" in b) { if (typeof b.enabled !== "boolean") return json(req, { error: "bad enabled" }, 400); patch.enabled = b.enabled; }
    for (const f of ["days_en", "days_ar"]) if (f in b) { if (!(b[f] === null || (typeof b[f] === "string" && b[f].length <= 40))) return json(req, { error: "bad days" }, 400); patch[f] = b[f] || null; }
    if (patch.enabled === true && ("price_aed" in patch ? patch.price_aed == null : false)) return json(req, { error: "A zone needs a price before it is switched on." }, 400);
    const r = await sb(`shipping_zones?code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify(patch) });
    const row = r.ok ? (await r.json())[0] : null;
    if (row && row.enabled && row.price_aed == null) { await sb(`shipping_zones?code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) }); return json(req, { error: "A zone needs a price before it is switched on." }, 400); }
    return json(req, { ok: r.ok, zone: row }, r.ok ? 200 : 500);
  }
  if (b.action === "update_gift") {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if ("gift_enabled" in b) { if (typeof b.gift_enabled !== "boolean") return json(req, { error: "bad gift" }, 400); patch.gift_enabled = b.gift_enabled; }
    if ("gift_wrap_aed" in b) { if (!int(b.gift_wrap_aed, 0, 1000)) return json(req, { error: "bad gift price" }, 400); patch.gift_wrap_aed = b.gift_wrap_aed; }
    const r = await sb("shop_settings?id=eq.1", { method: "PATCH", body: JSON.stringify(patch) });
    return json(req, { ok: r.ok, gift: r.ok ? (await r.json())[0] : null }, r.ok ? 200 : 500);
  }
  if (b.action === "daily") {
    const n = [7, 14, 30].includes(b.days) ? b.days : 14;
    const day = (t: number) => new Date(t + 4 * 36e5).toISOString().slice(0, 10); // Asia/Dubai = UTC+4, no DST
    const first = day(Date.now() - (n - 1) * 864e5);
    const since = new Date(Date.parse(first + "T00:00:00Z") - 4 * 36e5).toISOString();
    const rows: { d: string; visitors: number; views: number; checkouts: number; paid: number; revenue: number }[] = [];
    const sets = new Map<string, { v: Set<string>; w: Set<string>; c: Set<string> }>();
    for (let i = n - 1; i >= 0; i--) { const d = day(Date.now() - i * 864e5); rows.push({ d, visitors: 0, views: 0, checkouts: 0, paid: 0, revenue: 0 }); sets.set(d, { v: new Set(), w: new Set(), c: new Set() }); }
    for (let page = 0; page < 30; page++) {
      const r = await sb(`events?select=session,event,at&at=gte.${since}&order=at.asc&limit=1000&offset=${page * 1000}`);
      if (!r.ok) return json(req, { error: "events" }, 500);
      const evs = await r.json() as { session: string; event: string; at: string }[];
      for (const e of evs) {
        const s = sets.get(day(Date.parse(e.at))); if (!s || !e.session) continue;
        if (e.event === "PageView") s.v.add(e.session); else if (e.event === "ViewContent") s.w.add(e.session); else if (e.event === "InitiateCheckout") s.c.add(e.session);
      }
      if (evs.length < 1000) break;
    }
    const o = await sb(`orders?select=paid_at,amount_aed&ziina_status=eq.completed&paid_at=gte.${since}&or=(test.is.null,test.is.false)&model=neq.trial`);
    const paid = o.ok ? await o.json() as { paid_at: string; amount_aed: number }[] : [];
    for (const x of rows) { const s = sets.get(x.d)!; x.visitors = s.v.size; x.views = s.w.size; x.checkouts = s.c.size; }
    for (const p of paid) { const x = rows.find((r) => r.d === day(Date.parse(p.paid_at))); if (x) { x.paid++; x.revenue += p.amount_aed || 0; } }
    return json(req, { days: rows });
  }
  if (b.action === "channels") {
    const days = [1, 7, 30, 90].includes(b.days) ? b.days : 30;
    const since = new Date(Date.now() - days * 864e5).toISOString();
    type Ev = { session: string; event: string; ref: string | null; utm_source: string | null; utm_campaign: string | null; referrer: string | null };
    const evs: Ev[] = [];
    for (let page = 0; page < 30; page++) {
      const r = await sb(`events?select=session,event,ref,utm_source,utm_campaign,referrer&at=gte.${since}&order=at.asc&limit=1000&offset=${page * 1000}`);
      if (!r.ok) return json(req, { error: "events" }, 500);
      const rows = await r.json() as Ev[]; evs.push(...rows);
      if (rows.length < 1000) break;
    }
    // real paid orders in the window (no test or trial orders)
    const o = await sb(`orders?select=ref,amount_aed&ziina_status=eq.completed&paid_at=gte.${since}&or=(test.is.null,test.is.false)&model=neq.trial`);
    const paid = new Map<string, number>(o.ok ? (await o.json() as { ref: string; amount_aed: number }[]).map((x) => [x.ref, x.amount_aed]) : []);
    const bySession = new Map<string, { ch: string; ev: Set<string>; refs: Set<string> }>();
    for (const e of evs) {
      if (!e.session) continue;
      let s = bySession.get(e.session);
      if (!s) { s = { ch: channel(e), ev: new Set(), refs: new Set() }; bySession.set(e.session, s); }
      s.ev.add(e.event); if (e.ref) s.refs.add(e.ref);
    }
    const out = new Map<string, { channel: string; visits: number; views: number; checkouts: number; paid: number; revenue: number }>();
    const counted = new Set<string>();
    for (const s of bySession.values()) {
      let c = out.get(s.ch);
      if (!c) { c = { channel: s.ch, visits: 0, views: 0, checkouts: 0, paid: 0, revenue: 0 }; out.set(s.ch, c); }
      c.visits++; if (s.ev.has("ViewContent")) c.views++; if (s.ev.has("InitiateCheckout")) c.checkouts++;
      for (const ref of s.refs) if (paid.has(ref) && !counted.has(ref)) { counted.add(ref); c.paid++; c.revenue += paid.get(ref)!; }
    }
    return json(req, { days, channels: [...out.values()].sort((a, b) => b.visits - a.visits) });
  }
  return json(req, { error: "unknown action" }, 400);
});
