import { createClient } from "npm:@supabase/supabase-js@2";
const env = (k) => Deno.env.get(k) || "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const PEPPER = env("MEMBER_PEPPER") || env("SUPABASE_SERVICE_ROLE_KEY");
const SITE = "https://the990.co.kr";
const PAGE = `${SITE}/mypage.html`;
const ORIGINS = [SITE, "https://www.the990.co.kr"];
const DAY = 864e5;
const LINK_DAYS = 30;
const DEVICE_DAYS = 90;
const CODE_MIN = 3;
const CODE_TRIES = 5;
const LOCK_MIN = 10;
const SENDS_PER_PHONE = 5;
const SENDS_PER_IP = 20;
const kstDate = (t = Date.now()) => new Date(t + 9 * 36e5).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const digits = (s) => String(s ?? "").replace(/\D/g, "");
const isPhone = (p) => /^01[016789]\d{7,8}$/.test(p);
const phoneForms = (p) => [p, p.length === 11 ? `${p.slice(0, 3)}-${p.slice(3, 7)}-${p.slice(7)}` : `${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}`];
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha(s) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
const keyHash = (k) => sha(`990-member|${PEPPER}|${k}`);
const codeHash = (phone, code) => sha(`990-code|${PEPPER}|${phone}|${code}`);
function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function newCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1e6;
  return String(n).padStart(6, "0");
}
function seoul() {
  const r = env("SB_REGION");
  return !r || r === "ap-northeast-2";
}
function bg(p) {
  const done = Promise.resolve(p).catch((e) => console.error("member bg", e));
  const rt = globalThis.EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(done);
}
async function log(member_id, action, c, extra = {}) {
  bg(db.from("member_access_log").insert({ member_id, action, ip: c.ip, ua: c.ua.slice(0, 200), ...extra }));
}
async function solapiAuth() {
  const date = (/* @__PURE__ */ new Date()).toISOString();
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env("SOLAPI_API_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(date + salt)));
  return `HMAC-SHA256 apiKey=${env("SOLAPI_API_KEY")}, date=${date}, salt=${salt}, signature=${sig}`;
}
async function sendText(to, text) {
  if (!seoul()) throw new Error("\uC11C\uC6B8 \uC11C\uBC84\uC5D0\uC11C\uB9CC \uBB38\uC790\uB97C \uBCF4\uB0BC \uC218 \uC788\uC5B4\uC694");
  const from = digits(env("SOLAPI_FROM"));
  const type = new TextEncoder().encode(text).length > 90 ? "LMS" : "SMS";
  const msg = { to, from, text, type };
  if (type === "LMS") msg.subject = "990\uC9D0";
  const r = await fetch("https://api.solapi.com/messages/v4/send-many/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: await solapiAuth() },
    body: JSON.stringify({ messages: [msg] })
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(j.errorMessage || `\uBB38\uC790 \uBCF4\uB0B4\uAE30 \uC2E4\uD328 (${r.status})`);
  }
}
let kakaoCfg = { at: 0, v: {} };
async function kakao() {
  if (Date.now() - kakaoCfg.at > 6e4) {
    const { data } = await db.from("crm_settings").select("value").eq("key", "member_kakao").maybeSingle();
    kakaoCfg = { at: Date.now(), v: data?.value || {} };
  }
  return kakaoCfg.v;
}
async function sendKakao(to, templateId, vars) {
  if (!seoul()) throw new Error("\uC11C\uC6B8 \uC11C\uBC84\uC5D0\uC11C\uB9CC \uBCF4\uB0BC \uC218 \uC788\uC5B4\uC694");
  const variables = {};
  for (const [k, v] of Object.entries(vars)) variables[`#{${k}}`] = v;
  const msg = { to, from: digits(env("SOLAPI_FROM")), kakaoOptions: { pfId: env("SOLAPI_PFID"), templateId, disableSms: true, variables } };
  const r = await fetch("https://api.solapi.com/messages/v4/send-many/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: await solapiAuth() },
    body: JSON.stringify({ messages: [msg] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.errorMessage || `\uCE74\uCE74\uC624 \uBCF4\uB0B4\uAE30 \uC2E4\uD328 (${r.status})`);
  const fail = (j.failedMessageList || [])[0];
  if (fail) throw new Error(fail.statusMessage || "\uCE74\uCE74\uC624 \uBCF4\uB0B4\uAE30 \uC2E4\uD328");
}
const NOT_YET = "\uCE74\uCE74\uC624 \uC2B9\uC778 \uC804\uC774\uB77C \uC544\uC9C1 \uBCF4\uB0BC \uC218 \uC5C6\uC5B4\uC694";
async function makeKey(member_id, kind, by, days) {
  const k = newKey();
  const { data, error } = await db.from("member_keys").insert({
    member_id,
    kind,
    key_hash: await keyHash(k),
    created_by: by,
    expires_at: new Date(Date.now() + days * DAY).toISOString()
  }).select("id").single();
  if (error) throw error;
  return { key: k, id: data.id };
}
async function findKey(k, kind) {
  if (!k || k.length < 20 || k.length > 64) return null;
  let q = db.from("member_keys").select("id,member_id,kind,expires_at,revoked_at,use_count").eq("key_hash", await keyHash(k));
  if (kind) q = q.eq("kind", kind);
  const { data } = await q.maybeSingle();
  if (!data || data.revoked_at || Date.parse(data.expires_at) < Date.now()) return null;
  bg(db.from("member_keys").update({ last_used_at: (/* @__PURE__ */ new Date()).toISOString(), use_count: (data.use_count || 0) + 1 }).eq("id", data.id));
  return data;
}
async function nameOf(id) {
  const { data } = await db.from("crm_members").select("id,name").eq("id", id).maybeSingle();
  return data ? { id: data.id, name: data.name } : null;
}
async function memberView(id) {
  const today = kstDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  const weekStart = addDays(today, -(((/* @__PURE__ */ new Date(today + "T00:00:00Z")).getUTCDay() + 6) % 7));
  const since = addDays(weekStart, -7 * 7);
  const from = since < monthStart ? since : monthStart;
  const [m, passes, lockers, att, pays, past] = await Promise.all([
    db.from("crm_members").select("id,name,phone,first_started_on,total_visits,holding,trainer,subscriber_id").eq("id", id).maybeSingle(),
    db.from("crm_passes").select("product_name,category,status,starts_on,ends_on,remaining_count,total_count,trainer").eq("member_id", id).in("status", ["\uC0AC\uC6A9 \uC911", "\uC608\uC815", "\uD640\uB529"]).order("starts_on"),
    db.from("crm_locker_assignments").select("locker_no,status,starts_on,ends_on,billing").eq("member_id", id).in("status", ["\uC0AC\uC6A9 \uC911", "\uC608\uC815", "\uD640\uB529"]).order("starts_on"),
    db.from("crm_attendance").select("checked_at").eq("member_id", id).gte("checked_at", new Date(Date.parse(from + "T00:00:00+09:00")).toISOString()).order("checked_at"),
    db.from("crm_payments").select("paid_at,item,amount,method").eq("member_id", id).not("sales_excluded", "is", true).order("paid_at", { ascending: false }).limit(12),
    // 지난 이용권: 끝까지 쓴 것('만료')만. 무효·환불은 뺀다.
    db.from("crm_passes").select("product_name,starts_on,ends_on,remaining_count,total_count").eq("member_id", id).eq("status", "\uB9CC\uB8CC").order("ends_on", { ascending: false, nullsFirst: false }).limit(30)
  ]);
  for (const r of [m, passes, lockers, att, pays, past]) if (r.error) throw r.error;
  if (!m.data) return null;
  let sub = null, subRow = null;
  if (m.data.subscriber_id) {
    const s = await db.from("subscribers").select("plan,addons,status,next_billing_date,monthly_price,paused_at,pause_from_date,start_date,created_at,name,phone,email").eq("id", m.data.subscriber_id).maybeSingle();
    subRow = s.data;
    if (s.data) {
      const x = s.data;
      const paused = x.status === "paused" || x.status === "active" && x.paused_at && (!x.pause_from_date || String(x.pause_from_date).slice(0, 10) <= today);
      sub = {
        plan: x.plan,
        addons: Array.isArray(x.addons) ? x.addons : x.addons ? [x.addons] : [],
        status: paused ? "\uC26C\uC5B4\uAC00\uAE30" : x.status === "active" ? "\uAD6C\uB3C5 \uC911" : x.status === "payment_failed" ? "\uACB0\uC81C \uD655\uC778 \uD544\uC694" : x.status === "cancelled" ? "\uD574\uC9C0 \uC2E0\uCCAD" : x.status,
        next: x.next_billing_date, payer: { name: x.name, phone: x.phone, email: x.email },
        price: x.monthly_price
      };
    }
  }
  const days = [...new Set((att.data || []).map((a) => kstDate(Date.parse(a.checked_at))))].sort();
  const weeks = [];
  for (let i = 7; i >= 0; i--) {
    const s = addDays(weekStart, -7 * i), e = addDays(s, 6);
    weeks.push({ from: s, n: days.filter((d) => d >= s && d <= e).length });
  }
  return {
    today,
    name: m.data.name,
    phone_last4: digits(m.data.phone).slice(-4) || null,
    phone: m.data.phone || null,
    // 앱 안 구독·상담 요청에 쓰는 본인 번호 (본인 로그인 화면에만)
    since: m.data.first_started_on,
    together_days: m.data.first_started_on ? Math.max(0, Math.round((Date.parse(today) - Date.parse(m.data.first_started_on)) / DAY) + 1) : null,
    total_visits: m.data.total_visits || 0,
    holding: !!m.data.holding,
    trainer: m.data.trainer || null,
    subscription: sub,
    passes: (passes.data || []).map((p) => ({ name: p.product_name, status: p.status, starts_on: p.starts_on, ends_on: p.ends_on, left: p.remaining_count, total: p.total_count, trainer: p.trainer })),
    lockers: Object.values(Object.fromEntries((lockers.data || []).map((l) => [l.locker_no, { no: l.locker_no, status: l.status, ends_on: l.ends_on, with_sub: /구독/.test(l.billing || "") }]))),
    // 같은 락커가 연장으로 두 줄이면 늦게 끝나는 것 하나만
    attendance: { month: days.filter((d) => d >= monthStart), week_days: days.filter((d) => d >= weekStart), this_week: weeks[7].n, weeks },
    past: (past.data || []).map((p) => ({ name: p.product_name, starts_on: p.starts_on, ends_on: p.ends_on, left: p.remaining_count, total: p.total_count })),
    payments: (pays.data || []).map((p) => ({ day: kstDate(Date.parse(p.paid_at)), item: p.item, amount: p.amount, method: p.method })),
    care: await careView(id, subRow, today).catch((e) => {
      console.error("careView", e);
      return null;
    })
  };
}
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
}
function sameStr(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
const QR_TTL = 45;
const qrSig = async (body) => b64u((await hmac(`990-qr|${PEPPER}`, body)).slice(0, 16));
async function makeQr(member_id) {
  const body = `${member_id.replace(/-/g, "")}.${Math.floor(Date.now() / 1e3 + QR_TTL).toString(36)}`;
  return `Q1.${body}.${await qrSig(body)}`;
}
async function readQr(q) {
  const m = /^Q1\.([0-9a-f]{32})\.([0-9a-z]{4,10})\.([A-Za-z0-9_-]{22})$/.exec(String(q || "").trim());
  if (!m) return { error: "990 \uC785\uC7A5 QR\uC774 \uC544\uB2C8\uC5D0\uC694" };
  if (!sameStr(m[3], await qrSig(`${m[1]}.${m[2]}`))) return { error: "990 \uC785\uC7A5 QR\uC774 \uC544\uB2C8\uC5D0\uC694" };
  if (parseInt(m[2], 36) * 1e3 < Date.now()) return { error: "\uC9C0\uB09C QR\uC774\uC5D0\uC694. \uD3F0 \uD654\uBA74\uC758 \uC0C8 QR\uC744 \uBCF4\uC5EC \uC8FC\uC138\uC694" };
  const h = m[1];
  return { id: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}
let kioskSecret = { at: 0, v: "" };
async function isKiosk(t) {
  if (typeof t !== "string" || !t.startsWith("k2.")) return false;
  if (!kioskSecret.v || Date.now() - kioskSecret.at > 5 * 6e4) {
    const { data } = await db.from("crm_settings").select("value").eq("key", "kiosk_secret").maybeSingle();
    const v = data?.value?.s;
    if (!v) return false;
    kioskSecret = { at: Date.now(), v };
  }
  const [, p, sig] = t.split(".");
  if (!p || !sig || !sameStr(sig, b64u(await hmac(kioskSecret.v, p)))) return false;
  try {
    const j = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(p.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    return j.scope === "kiosk" && j.exp > Date.now();
  } catch {
    return false;
  }
}
async function qr(_b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  return [200, { q: await makeQr(k.member_id), ttl: 30 }];
}
async function qrFind(b, c) {
  if (!await isKiosk(b._k)) return [401, { error: "\uC785\uC2E4 \uD0DC\uBE14\uB9BF \uB4F1\uB85D\uC774 \uD544\uC694\uD574\uC694" }];
  const r = await readQr(b.q);
  if (r.error) return [400, { error: r.error }];
  const n = await nameOf(r.id);
  if (!n) return [404, { error: "\uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694. \uC778\uD3EC\uC5D0 \uB9D0\uC500\uD574 \uC8FC\uC138\uC694" }];
  await log(n.id, "qr_in", c);
  return [200, { id: n.id, name: n.name }];
}
const GOOD_MONTH = 8;
const STEPS = [
  { key: "first", name: "\uCCAB\uAC78\uC74C", rule: "\uCC98\uC74C 8\uBC88 \uB098\uC624\uAE30", gift: "\uC624\uB9AC\uC5D4\uD14C\uC774\uC158 \uC218\uC5C5 1\uD68C", months: 0 },
  { key: "habit", name: "\uC2B5\uAD00", rule: "\uB450 \uB2EC \uC5F0\uC18D \uC6D4 8\uBC88 \uC774\uC0C1", gift: "\uC778\uBC14\uB514 \uCE21\uC815\uACFC \uACB0\uACFC \uC0C1\uB2F4", months: 2 },
  { key: "routine", name: "\uB8E8\uD2F4", rule: "\uC138 \uB2EC \uC5F0\uC18D \uC6D4 8\uBC88 \uC774\uC0C1", gift: "\uCF54\uCE58\uC640 30\uBD84 \uC6B4\uB3D9 \uC0C1\uB2F4", months: 3 },
  { key: "990", name: "\uD300990", rule: "\uC5EC\uC12F \uB2EC \uC5F0\uC18D \uC6D4 8\uBC88 \uC774\uC0C1", gift: "\uAE08\uC0C9 \uD300990 \uBC30\uC9C0\uC640 \uCE5C\uAD6C 1\uC77C \uBB34\uB8CC \uC774\uC6A9\uAD8C 2\uC7A5", months: 6 }
];
const RECORD_FROM = "2026-01";
const monthAdd = (m, n) => {
  const d = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const monthEnd = (m) => addDays(`${monthAdd(m, 1)}-01`, -1);
async function history(b, c, known) {
  const k = known || await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const today = kstDate(), thisM = today.slice(0, 7);
  const ask = /^\d{4}-\d{2}$/.test(String(b.month || "")) ? String(b.month) : thisM;
  const month = ask > thisM ? thisM : ask < RECORD_FROM ? RECORD_FROM : ask;
  const from = monthAdd(thisM, -12) < RECORD_FROM ? RECORD_FROM : monthAdd(thisM, -12);
  const start = month < from ? month : from;
  const [m, att, passes] = await Promise.all([
    db.from("crm_members").select("total_visits,first_started_on").eq("id", k.member_id).maybeSingle(),
    db.from("crm_attendance").select("checked_at").eq("member_id", k.member_id).gte("checked_at", new Date(Date.parse(`${start}-01T00:00:00+09:00`)).toISOString()).order("checked_at").limit(2e3),
    db.from("crm_passes").select("id").eq("member_id", k.member_id)
  ]);
  for (const r of [m, att, passes]) if (r.error) throw r.error;
  const ids = (passes.data || []).map((p) => p.id);
  const holds = ids.length ? await db.from("crm_holds").select("starts_on,ends_on").in("pass_id", ids).gte("ends_on", `${from}-01`) : { data: [], error: null };
  if (holds.error) throw holds.error;
  const days = [...new Set((att.data || []).map((a) => kstDate(Date.parse(a.checked_at))))].sort();
  const months = [];
  for (let x = from; x <= thisM; x = monthAdd(x, 1)) {
    const s = `${x}-01`, e = monthEnd(x);
    const rest = (holds.data || []).reduce((t, h) => {
      const a = h.starts_on > s ? h.starts_on : s, z = h.ends_on < e ? h.ends_on : e;
      return a <= z ? t + Math.round((Date.parse(z) - Date.parse(a)) / DAY) + 1 : t;
    }, 0);
    months.push({ month: x, n: days.filter((d) => d.startsWith(x)).length, rest: rest >= 7 });
  }
  let streak = 0;
  for (let i = months.length - 2; i >= 0; i--) {
    const x = months[i];
    if (x.rest && x.n < GOOD_MONTH) continue;
    if (x.n >= GOOD_MONTH) streak++;
    else break;
  }
  const cur = months[months.length - 1];
  const nowStreak = streak + (cur.n >= GOOD_MONTH ? 1 : 0);
  const firstDone = (m.data?.total_visits || 0) >= GOOD_MONTH || days.length >= GOOD_MONTH;
  let level = -1;
  STEPS.forEach((st, i) => {
    if (st.months === 0 ? firstDone : nowStreak >= st.months) level = i;
  });
  const next = STEPS[level + 1] || null;
  let need = null;
  if (next) {
    if (next.months === 0) need = { days: Math.max(0, GOOD_MONTH - (m.data?.total_visits || 0)), months: 0 };
    else need = { days: Math.max(0, GOOD_MONTH - cur.n), months: Math.max(1, next.months - streak - (cur.n >= GOOD_MONTH ? 1 : 0)) };
  }
  const monthDays = days.filter((d) => d.startsWith(month));
  const times = {};
  let lastT = 0;
  for (const a of att.data || []) {
    const t = Date.parse(a.checked_at), d = kstDate(t);
    if (!d.startsWith(month)) continue;
    if (t - lastT < 5 * 6e4) continue;
    lastT = t;
    (times[d] ||= []).push(new Date(t + 9 * 36e5).toISOString().slice(11, 16));
  }
  const checks = await careDays(k.member_id, month).catch((e) => {
    console.error("careDays", e);
    return {};
  });
  const prev = months.find((x) => x.month === monthAdd(month, -1));
  const weekStart = addDays(today, -(((/* @__PURE__ */ new Date(today + "T00:00:00Z")).getUTCDay() + 6) % 7));
  let goodWeeks = 0;
  for (let i = 0; i < 52; i++) {
    const s = addDays(weekStart, -7 * i), e = addDays(s, 6);
    const n = days.filter((d) => d >= s && d <= e).length;
    if (n >= 2) goodWeeks++;
    else if (i > 0) break;
  }
  if (!known) await log(k.member_id, "history", c, { key_id: k.id });
  return [200, {
    today,
    month,
    record_from: RECORD_FROM,
    days: monthDays,
    times,
    checks,
    prev_n: prev ? prev.n : null,
    months,
    good_weeks: goodWeeks,
    streak: nowStreak,
    steps: STEPS.map((st, i) => ({ name: st.name, rule: st.rule, gift: st.gift, state: i <= level ? "done" : i === level + 1 ? "next" : "later" })),
    level: level >= 0 ? STEPS[level].name : null,
    next: next ? next.name : null,
    need
  }];
}
const HOLD_MIN = 7, HOLD_MAX = 90, HOLD_PER_YEAR = 2, HOLD_AHEAD = 30;
async function holdState(member_id) {
  const today = kstDate(), year = today.slice(0, 4);
  const [m, passes, reqs] = await Promise.all([
    db.from("crm_members").select("id,name,holding,subscriber_id").eq("id", member_id).maybeSingle(),
    db.from("crm_passes").select("id,product_name,category,status").eq("member_id", member_id),
    db.from("member_hold_requests").select("id,kind,starts_on,days,reason,status,created_at,decided_at,note").eq("member_id", member_id).order("created_at", { ascending: false }).limit(10)
  ]);
  for (const r of [m, passes, reqs]) if (r.error) throw r.error;
  if (!m.data) return null;
  const all = passes.data || [];
  const ids = all.map((p) => p.id);
  const holds = ids.length ? await db.from("crm_holds").select("starts_on").in("pass_id", ids).gte("starts_on", `${year}-01-01`).lte("starts_on", `${year}-12-31`) : { data: [], error: null };
  if (holds.error) throw holds.error;
  let sub = null;
  if (m.data.subscriber_id) {
    const s = await db.from("subscribers").select("status,paused_at,pause_from_date").eq("id", m.data.subscriber_id).maybeSingle();
    sub = s.data;
  }
  const subActive = sub && sub.status === "active" && !(sub.paused_at && (!sub.pause_from_date || String(sub.pause_from_date).slice(0, 10) <= today));
  const usable = all.filter((p) => ["\uC0AC\uC6A9 \uC911", "\uC608\uC815"].includes(p.status) && !/PT/i.test(p.product_name || "") && p.category !== "PT");
  const subPaused = !!sub && (sub.status === "paused" || sub.status === "active" && !subActive);
  const kind = subActive || subPaused ? "\uC6D4\uAD6C\uB3C5" : null;
  const used = new Set((holds.data || []).map((h) => h.starts_on));
  (reqs.data || []).filter((r) => ["\uB300\uAE30", "\uC2B9\uC778"].includes(r.status) && String(r.starts_on).startsWith(year)).forEach((r) => used.add(r.starts_on));
  const pending = (reqs.data || []).find((r) => r.status === "\uB300\uAE30") || null;
  let why = null;
  if (subPaused || kind && m.data.holding) why = "\uC9C0\uAE08 \uC26C\uC5B4\uAC00\uB294 \uC911\uC774\uC5D0\uC694";
  else if (!kind) why = usable.length ? "\uAE30\uAC04\uAD8C\uC740 \uD640\uB529\uC744 \uC13C\uD130\uC5D0 \uB530\uB85C \uB9D0\uC500\uD574 \uC8FC\uC138\uC694. \uC571 \uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD\uC740 \uC6D4\uAD6C\uB3C5 \uD68C\uC6D0\uB9CC \uD560 \uC218 \uC788\uC5B4\uC694." : "\uC571 \uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD\uC740 \uC6D4\uAD6C\uB3C5 \uD68C\uC6D0\uB9CC \uD560 \uC218 \uC788\uC5B4\uC694.";
  else if (pending) why = "\uC2E0\uCCAD\uD55C \uC26C\uC5B4\uAC00\uAE30\uB97C \uC13C\uD130\uC5D0\uC11C \uD655\uC778\uD558\uACE0 \uC788\uC5B4\uC694";
  else if (used.size >= HOLD_PER_YEAR) why = `\uC62C\uD574 \uC26C\uC5B4\uAC00\uAE30 ${HOLD_PER_YEAR}\uBC88\uC744 \uB2E4 \uC37C\uC5B4\uC694. \uC13C\uD130\uC5D0 \uB9D0\uC500\uD574 \uC8FC\uC138\uC694`;
  return { m: m.data, kind, used: used.size, pending, why, list: reqs.data || [], today };
}
async function holdInfo(_b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const st = await holdState(k.member_id);
  if (!st) return [404, { error: "\uD68C\uC6D0 \uC815\uBCF4\uB97C \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  return [200, { kind: st.kind, can: !st.why, why: st.why, used: st.used, per_year: HOLD_PER_YEAR, min: HOLD_MIN, max: HOLD_MAX, first: addDays(st.today, 1), last: addDays(st.today, HOLD_AHEAD), list: st.list.map((r) => ({ id: r.id, kind: r.kind, starts_on: r.starts_on, days: r.days, reason: r.reason, status: r.status, note: r.note })) }];
}
async function holdRequest(b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const st = await holdState(k.member_id);
  if (!st) return [404, { error: "\uD68C\uC6D0 \uC815\uBCF4\uB97C \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  if (st.why) return [400, { error: st.why }];
  const days = Math.round(Number(b.days));
  if (!(days >= HOLD_MIN && days <= HOLD_MAX)) return [400, { error: `\uC26C\uC5B4\uAC00\uAE30\uB294 ${HOLD_MIN}\uC77C\uBD80\uD130 ${HOLD_MAX}\uC77C\uAE4C\uC9C0\uC608\uC694` }];
  const start = String(b.starts_on || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || start < addDays(st.today, 1) || start > addDays(st.today, HOLD_AHEAD)) return [400, { error: `\uC2DC\uC791\uC77C\uC740 \uB0B4\uC77C\uBD80\uD130 ${HOLD_AHEAD}\uC77C \uC548\uC5D0\uC11C \uACE8\uB77C \uC8FC\uC138\uC694` }];
  const reason = String(b.reason || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_hold_requests").insert({ member_id: k.member_id, kind: st.kind, starts_on: start, days, reason }).select("id").single();
  if (error) throw error;
  const end = addDays(start, days - 1);
  await db.from("crm_events").insert({ member_id: k.member_id, kind: "\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD", body: `\uD68C\uC6D0 \uC571\uC5D0\uC11C \uC2E0\uCCAD \xB7 ${start.slice(5).replace("-", ".")} ~ ${end.slice(5).replace("-", ".")} (${days}\uC77C, ${st.kind})${reason ? ` \xB7 ${reason}` : ""}`, staff_name: "\uD68C\uC6D0 \uC571" });
  await log(k.member_id, "hold_request", c, { key_id: k.id });
  return [200, { ok: true, id: data.id }];
}
async function holdCancel(b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const { data, error } = await db.from("member_hold_requests").update({ status: "\uCDE8\uC18C", decided_at: (/* @__PURE__ */ new Date()).toISOString(), decided_by: "\uD68C\uC6D0" }).eq("id", b.id).eq("member_id", k.member_id).eq("status", "\uB300\uAE30").select("id");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "\uC774\uBBF8 \uC13C\uD130\uC5D0\uC11C \uCC98\uB9AC\uD588\uC5B4\uC694" }];
  await db.from("crm_events").insert({ member_id: k.member_id, kind: "\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD", body: "\uD68C\uC6D0\uC774 \uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD\uC744 \uCDE8\uC18C\uD588\uC5B4\uC694", staff_name: "\uD68C\uC6D0 \uC571" });
  await log(k.member_id, "hold_cancel", c, { key_id: k.id });
  return [200, { ok: true }];
}
async function linkLogin(b, c) {
  const k = await findKey(String(b.k || ""), "link");
  if (!k) return [401, { error: "\uB9C1\uD06C\uAC00 \uC624\uB798\uB410\uAC70\uB098 \uB04A\uACBC\uC5B4\uC694. \uD734\uB300\uD3F0 \uBC88\uD638\uB85C \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694." }];
  const d = await makeKey(k.member_id, "device", "link", DEVICE_DAYS);
  await log(k.member_id, "login_link", c, { key_id: d.id });
  return [200, { accounts: [{ ...await nameOf(k.member_id), token: d.key }] }];
}
async function sendCode(b, c) {
  const phone = digits(b.phone);
  if (!isPhone(phone)) return [400, { error: "\uD734\uB300\uD3F0 \uBC88\uD638\uB97C \uB2E4\uC2DC \uD655\uC778\uD574 \uC8FC\uC138\uC694" }];
  const dayAgo = new Date(Date.now() - DAY).toISOString();
  const [byPhone, byIp, recent] = await Promise.all([
    db.from("member_codes").select("id", { count: "exact", head: true }).eq("phone", phone).gte("created_at", dayAgo),
    db.from("member_codes").select("id", { count: "exact", head: true }).eq("ip", c.ip).gte("created_at", dayAgo),
    db.from("member_codes").select("created_at,tries").eq("phone", phone).order("created_at", { ascending: false }).limit(1).maybeSingle()
  ]);
  if ((byPhone.count || 0) >= SENDS_PER_PHONE || (byIp.count || 0) >= SENDS_PER_IP) return [429, { error: "\uC624\uB298\uC740 \uC778\uC99D \uBB38\uC790\uB97C \uB354 \uBCF4\uB0BC \uC218 \uC5C6\uC5B4\uC694. \uC13C\uD130\uC5D0 \uB9D0\uC500\uD574 \uC8FC\uC138\uC694." }];
  if (recent.data) {
    const ago = Date.now() - Date.parse(recent.data.created_at);
    if (ago < 3e4) return [429, { error: "\uC7A0\uC2DC \uB4A4\uC5D0 \uB2E4\uC2DC \uB20C\uB7EC \uC8FC\uC138\uC694" }];
    if (recent.data.tries >= CODE_TRIES && ago < LOCK_MIN * 6e4) return [429, { error: `${LOCK_MIN}\uBD84 \uB4A4\uC5D0 \uB2E4\uC2DC \uD574 \uC8FC\uC138\uC694` }];
  }
  const { data: ms } = await db.from("crm_members").select("id").in("phone", phoneForms(phone)).limit(1);
  const code = newCode();
  const row = { phone, code_hash: await codeHash(phone, code), ip: c.ip, expires_at: new Date(Date.now() + CODE_MIN * 6e4).toISOString() };
  if (!ms || !ms.length) {
    await db.from("member_codes").insert({ ...row, code_hash: await codeHash(phone, newCode() + "x"), expires_at: (/* @__PURE__ */ new Date()).toISOString() });
    return [404, { error: "\uB4F1\uB85D\uB41C \uBC88\uD638\uAC00 \uC544\uB2C8\uC5D0\uC694. 990\uC5D0 \uB4F1\uB85D\uD55C \uD734\uB300\uD3F0 \uBC88\uD638\uB97C \uB2E4\uC2DC \uD655\uC778\uD574 \uC8FC\uC138\uC694." }];
  }
  const tplCode = (await kakao()).code;
  if (!tplCode) return [503, { error: `${NOT_YET}. \uC13C\uD130\uC5D0\uC11C \uB9C1\uD06C\uB97C \uBC1B\uC544 \uC8FC\uC138\uC694.` }];
  await db.from("member_codes").insert(row);
  await sendKakao(phone, tplCode, { "\uC778\uC99D\uBC88\uD638": code });
  return [200, { ok: true }];
}
async function verifyCode(b, c) {
  const phone = digits(b.phone), code = digits(b.code);
  if (!isPhone(phone) || code.length !== 6) return [400, { error: "\uC778\uC99D\uBC88\uD638 6\uC790\uB9AC\uB97C \uB123\uC5B4 \uC8FC\uC138\uC694" }];
  const { data: row } = await db.from("member_codes").select("id,code_hash,expires_at,tries,used_at,created_at").eq("phone", phone).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) return [400, { error: "\uC778\uC99D\uBC88\uD638\uAC00 \uC9C0\uB0AC\uC5B4\uC694. \uB2E4\uC2DC \uBC1B\uC544 \uC8FC\uC138\uC694." }];
  if (row.tries >= CODE_TRIES) return [429, { error: `${LOCK_MIN}\uBD84 \uB4A4\uC5D0 \uB2E4\uC2DC \uD574 \uC8FC\uC138\uC694` }];
  if (row.code_hash !== await codeHash(phone, code)) {
    await db.from("member_codes").update({ tries: row.tries + 1 }).eq("id", row.id);
    const left = CODE_TRIES - row.tries - 1;
    return [400, { error: left > 0 ? `\uC778\uC99D\uBC88\uD638\uAC00 \uB9DE\uC9C0 \uC54A\uC544\uC694 (${left}\uBC88 \uB0A8\uC74C)` : `${LOCK_MIN}\uBD84 \uB4A4\uC5D0 \uB2E4\uC2DC \uD574 \uC8FC\uC138\uC694` }];
  }
  await db.from("member_codes").update({ used_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", row.id);
  const { data: ms } = await db.from("crm_members").select("id,name,stage").in("phone", phoneForms(phone)).order("created_at");
  if (!ms || !ms.length) return [404, { error: "\uC774 \uBC88\uD638\uB85C \uB4F1\uB85D\uB41C \uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694. \uC13C\uD130\uC5D0 \uB9D0\uC500\uD574 \uC8FC\uC138\uC694." }];
  const accounts = [];
  for (const m of ms) {
    const d = await makeKey(m.id, "device", "sms", DEVICE_DAYS);
    await log(m.id, "login_sms", c, { key_id: d.id });
    accounts.push({ id: m.id, name: m.name, token: d.key });
  }
  return [200, { accounts }];
}
async function me(_b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const v = await memberView(k.member_id);
  if (!v) return [404, { error: "\uD68C\uC6D0 \uC815\uBCF4\uB97C \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  await log(k.member_id, "open", c, { key_id: k.id });
  return [200, v];
}
async function home(b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const [v, h] = await Promise.all([memberView(k.member_id), history(b, c, k)]);
  if (!v) return [404, { error: "\uD68C\uC6D0 \uC815\uBCF4\uB97C \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  await log(k.member_id, "open", c, { key_id: k.id });
  return [200, { ...v, restore: await restoreInfo(k.member_id).catch(() => null), history: h[0] === 200 ? h[1] : null }];
}
async function lockerCode(b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "\uB2E4\uC2DC \uB4E4\uC5B4\uC640 \uC8FC\uC138\uC694" }];
  const no = Number(b.no);
  const { data: a } = await db.from("crm_locker_assignments").select("locker_no,lock_code").eq("member_id", k.member_id).eq("locker_no", no).in("status", ["\uC0AC\uC6A9 \uC911", "\uC608\uC815", "\uD640\uB529"]).order("starts_on").limit(1).maybeSingle();
  if (!a) return [404, { error: "\uB77D\uCEE4 \uC815\uBCF4\uB97C \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  let code = a.lock_code;
  if (!code) {
    const { data: l } = await db.from("crm_lockers").select("lock_code").eq("number", no).maybeSingle();
    code = l?.lock_code || null;
  }
  await log(k.member_id, "locker_code", c, { key_id: k.id });
  return [200, { no, code: code || null }];
}
async function logout(_b, c) {
  const k = await findKey(c.auth, "device");
  if (k) {
    await db.from("member_keys").update({ revoked_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", k.id);
    await log(k.member_id, "logout", c, { key_id: k.id });
  }
  return [200, { ok: true }];
}
async function staffOf(c) {
  if (!c.auth) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/crm`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.auth}` },
    body: JSON.stringify({ action: "viewMe" })
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => null);
  if (!j || j.view) return null;
  return { name: (b) => String(b.staff || j.name || "\uC9C1\uC6D0").slice(0, 20) };
}
async function staffLink(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data: m } = await db.from("crm_members").select("id,name,phone").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "\uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  const by = s.name(b);
  await db.from("member_keys").update({ revoked_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("member_id", m.id).eq("kind", "link").is("revoked_at", null);
  const k = await makeKey(m.id, "link", by, LINK_DAYS);
  const url = `${PAGE}#k=${k.key}`;
  await log(m.id, "link_made", c, { key_id: k.id, by_staff: by });
  if (b.send) {
    const phone = digits(m.phone);
    if (!isPhone(phone)) return [400, { error: "\uC774 \uD68C\uC6D0\uC758 \uD734\uB300\uD3F0 \uBC88\uD638\uAC00 \uC5C6\uC5B4\uC694", url }];
    const tpl = (await kakao()).link;
    if (!tpl) return [503, { error: `${NOT_YET}. \uB9C1\uD06C\uB97C \uBCF5\uC0AC\uD574\uC11C \uBCF4\uB0B4 \uC8FC\uC138\uC694.`, url }];
    await sendKakao(phone, tpl, { "\uC774\uB984": m.name, "\uC5F4\uC1E0": k.key });
    await log(m.id, "link_sent", c, { key_id: k.id, by_staff: by });
  }
  return [200, { url, sent: !!b.send, expires_in_days: LINK_DAYS }];
}
async function staffRevoke(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data, error } = await db.from("member_keys").update({ revoked_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("member_id", b.member_id).is("revoked_at", null).select("id");
  if (error) throw error;
  await log(b.member_id, "revoked", c, { by_staff: s.name(b) });
  return [200, { revoked: (data || []).length }];
}
async function staffLog(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const [logs, keys] = await Promise.all([
    db.from("member_access_log").select("action,at,by_staff,ua").eq("member_id", b.member_id).order("at", { ascending: false }).limit(20),
    db.from("member_keys").select("kind,created_at,expires_at,last_used_at,created_by").eq("member_id", b.member_id).is("revoked_at", null).gt("expires_at", now)
  ]);
  if (logs.error) throw logs.error;
  const word = { open: "\uC5F4\uC5B4 \uBD04", login_link: "\uB9C1\uD06C\uB85C \uB4E4\uC5B4\uC634", login_sms: "\uBB38\uC790 \uC778\uC99D\uC73C\uB85C \uB4E4\uC5B4\uC634", locker_code: "\uB77D\uCEE4 \uBE44\uBC00\uBC88\uD638 \uBD04", logout: "\uB85C\uADF8\uC544\uC6C3", link_made: "\uB9C1\uD06C \uB9CC\uB4E6", link_sent: "\uB9C1\uD06C \uCE74\uD1A1 \uBCF4\uB0C4", revoked: "\uBAA8\uB4E0 \uC5F0\uACB0 \uB04A\uC74C", qr_in: "QR\uB85C \uC785\uC7A5", history: "\uCD9C\uC11D \uAE30\uB85D \uBD04", hold_request: "\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD", hold_cancel: "\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD \uCDE8\uC18C", hold_ok: "\uC26C\uC5B4\uAC00\uAE30 \uD655\uC778", hold_no: "\uC26C\uC5B4\uAC00\uAE30 \uAC70\uC808" };
  return [200, {
    open_links: (keys.data || []).filter((k) => k.kind === "link").length,
    open_devices: (keys.data || []).filter((k) => k.kind === "device").length,
    log: (logs.data || []).map((l) => ({ at: l.at, what: word[l.action] || l.action, by: l.by_staff || null, phone_app: /iPhone|Android/i.test(l.ua || "") }))
  }];
}
async function staffHolds(_b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data, error } = await db.from("member_hold_requests").select("id,member_id,kind,starts_on,days,reason,created_at").eq("status", "\uB300\uAE30").order("created_at").limit(50);
  if (error) throw error;
  const ids = [...new Set((data || []).map((r) => r.member_id))];
  const ms = ids.length ? await db.from("crm_members").select("id,name,phone").in("id", ids) : { data: [] };
  const by = Object.fromEntries((ms.data || []).map((m) => [m.id, m]));
  return [200, { list: (data || []).map((r) => ({ ...r, name: by[r.member_id]?.name || "?", phone: by[r.member_id]?.phone || null })) }];
}
async function staffHoldDecide(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const ok = !!b.ok, by = s.name(b), note = String(b.note || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_hold_requests").update({ status: ok ? "\uC2B9\uC778" : "\uAC70\uC808", decided_at: (/* @__PURE__ */ new Date()).toISOString(), decided_by: by, note }).eq("id", b.id).eq("status", "\uB300\uAE30").select("member_id,starts_on,days");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "\uC774\uBBF8 \uCC98\uB9AC\uB41C \uC2E0\uCCAD\uC774\uC5D0\uC694" }];
  const r = data[0];
  await db.from("crm_events").insert({ member_id: r.member_id, kind: "\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD", body: ok ? `\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD \uD655\uC778 (${r.days}\uC77C)` : `\uC26C\uC5B4\uAC00\uAE30 \uC2E0\uCCAD \uAC70\uC808${note ? ` \xB7 ${note}` : ""}`, staff_name: by });
  await log(r.member_id, ok ? "hold_ok" : "hold_no", c, { by_staff: by });
  return [200, { ok: true }];
}
const AUTO_BACK = 3;
const AUTO_MAX = 20;
const OPEN_MIN = 6 * 60, CLOSE_MIN = 23 * 60 + 30;
function dueAt(createdIso) {
  const t = Date.parse(createdIso);
  const k = new Date(t + 9 * 36e5);
  const min = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (min >= OPEN_MIN && min < CLOSE_MIN) return t;
  const day = k.toISOString().slice(0, 10);
  const d = min < OPEN_MIN ? day : addDays(day, 1);
  return Date.parse(d + "T09:00:00+09:00");
}
async function cronOk(key) {
  const { data } = await db.from("admin_settings").select("value").eq("key", "cron_secret").maybeSingle();
  const want = data?.value ? String(data.value.k || data.value) : "";
  return !!want && typeof key === "string" && sameStr(want, key);
}
const BACK_GAP = 14;
const RETURN_BACK = ["\uC5B4\uB4DC\uBBFC \uBCF5\uAD6C", "\uD648\uD398\uC774\uC9C0 \uC7AC\uAC00\uC785"];
const RETURN_SKIP = ["\uACB0\uC81C\uC2E4\uD328 \uD6C4 \uC7AC\uAC1C", "\uC26C\uC5B4\uAC00\uAE30 \uD6C4 \uC7AC\uC2DC\uC791"];
async function autoTargets(today, startFrom) {
  const since = addDays(today, -AUTO_BACK);
  const backTo = new Date(Date.parse(since + "T00:00:00+09:00")).toISOString();
  const from = startFrom && startFrom > backTo ? startFrom : backTo;
  const { data: ps, error } = await db.from("crm_passes").select("id,member_id,category,product_name,status,starts_on,registered_on,created_at").gte("created_at", from).gte("registered_on", since).lte("registered_on", today).in("status", ["\uC0AC\uC6A9 \uC911", "\uC608\uC815", "\uD640\uB529"]).not("category", "in", '("\uBD80\uAC00","\uCCB4\uD5D8","\uC774\uC804 \uC0C1\uD488")');
  if (error) throw error;
  const fresh = (ps || []).filter((p) => !/체험/.test(p.product_name || ""));
  const ids = [...new Set(fresh.map((p) => p.member_id))];
  if (!ids.length) return [];
  const evFrom = new Date(Date.parse(from) - DAY).toISOString();
  const [ms, olds, sent, evs] = await Promise.all([
    db.from("crm_members").select("id,name,phone").in("id", ids),
    db.from("crm_passes").select("id,member_id,category,product_name,ends_on,created_at").in("member_id", ids).not("category", "in", '("\uBD80\uAC00","\uCCB4\uD5D8")'),
    db.from("member_access_log").select("member_id").in("member_id", ids).eq("action", "link_sent").gte("at", new Date(Date.now() - LINK_DAYS * DAY).toISOString()),
    db.from("subscription_events").select("subscriber_id,note,occurred_at").eq("event_type", "return").gte("occurred_at", evFrom)
  ]);
  for (const r of [ms, olds, sent, evs]) if (r.error) throw r.error;
  const subIds = [...new Set((evs.data || []).map((e) => e.subscriber_id))];
  const subs = subIds.length ? await db.from("subscribers").select("id,phone").in("id", subIds) : { data: [], error: null };
  if (subs.error) throw subs.error;
  const subPhone = new Map((subs.data || []).map((x) => [String(x.id), digits(x.phone)]));
  const got = new Set((sent.data || []).map((x) => x.member_id));
  const out = [];
  for (const m of ms.data || []) {
    if (got.has(m.id) || !isPhone(digits(m.phone))) continue;
    const mine = fresh.filter((p) => p.member_id === m.id);
    const firstAt = mine.map((p) => p.created_at).sort()[0];
    const firstDay = mine.map((p) => p.registered_on || p.starts_on).sort()[0];
    const t0 = Date.parse(firstAt);
    const ev = (evs.data || []).filter((e) => subPhone.get(String(e.subscriber_id)) === digits(m.phone) && Math.abs(Date.parse(e.occurred_at) - t0) < DAY).map((e) => e.note || "");
    if (ev.some((n) => RETURN_SKIP.includes(n)) && !ev.some((n) => RETURN_BACK.includes(n))) continue;
    let kind = "link";
    if (ev.some((n) => RETURN_BACK.includes(n))) kind = "back";
    else {
      const freshIds = new Set(mine.map((p) => p.id));
      const before = (olds.data || []).filter((o) => o.member_id === m.id && !freshIds.has(o.id) && o.created_at < firstAt && !/체험/.test(o.product_name || ""));
      const lastEnd = before.map((o) => o.ends_on).filter(Boolean).sort().pop();
      if (lastEnd) {
        const onlySub = mine.every((p) => p.category === "\uC6D4\uAD6C\uB3C5");
        const firstStart = mine.map((p) => p.starts_on).sort()[0];
        const renew = onlySub && before.some((o) => o.category === "\uC6D4\uAD6C\uB3C5" && o.ends_on && o.ends_on >= addDays(firstStart, -14) && o.ends_on < firstStart);
        if (renew) continue;
        if (lastEnd < addDays(firstDay, -BACK_GAP)) kind = "back";
      }
    }
    if (dueAt(firstAt) > Date.now()) continue;
    out.push({ ...m, kind });
  }
  return out.slice(0, AUTO_MAX);
}
async function cron(b, c) {
  if (!await cronOk(b.key)) return [401, { error: "unauthorized" }];
  if (b.job !== "tick") return [400, { error: "\uC54C \uC218 \uC5C6\uB294 \uC791\uC5C5" }];
  const cfg = await kakao();
  if (!cfg.auto || !cfg.link || !cfg.auto_from) return [200, { skipped: "\uAEBC\uC9D0" }];
  if (!seoul()) return [200, { skipped: "\uC11C\uC6B8 \uC11C\uBC84 \uC544\uB2D8" }];
  const k = new Date(Date.now() + 9 * 36e5);
  const nowMin = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (nowMin < OPEN_MIN || nowMin >= CLOSE_MIN + 15) return [200, { skipped: "\uBCF4\uB0B4\uB294 \uC2DC\uAC04 \uC544\uB2D8" }];
  const list = await autoTargets(kstDate(), new Date(cfg.auto_from).toISOString());
  let sent = 0;
  const fail = [];
  for (const m of list) {
    try {
      await db.from("member_keys").update({ revoked_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("member_id", m.id).eq("kind", "link").is("revoked_at", null);
      const k2 = await makeKey(m.id, "link", "\uC790\uB3D9", LINK_DAYS);
      const tpl = m.kind === "back" && cfg.back ? cfg.back : cfg.link;
      await sendKakao(digits(m.phone), tpl, { "\uC774\uB984": m.name, "\uC5F4\uC1E0": k2.key });
      await log(m.id, "link_sent", c, { key_id: k2.id, by_staff: m.kind === "back" ? "\uC790\uB3D9(\uBCF5\uADC0)" : "\uC790\uB3D9(\uB4F1\uB85D)" });
      sent++;
    } catch (e) {
      console.error("member auto", m.id, e);
      fail.push(m.id);
    }
  }
  return [200, { checked: list.length, sent, fail: fail.length }];
}
const CARE_PLAN = "\uC2A4\uD0E0\uB2E4\uB4DC";
const CARE_WEEKS = [
  { n: 1, short: "\uB0B4 \uBAB8 \uC54C\uAE30", title: "\uB0B4 \uBAB8\uC744 \uC54C\uC544\uAC00\uB294 \uC2DC\uAC04", todo: ["\uC778\uBC14\uB514\uB85C \uC9C0\uAE08 \uBAB8 \uC0C1\uD0DC \uD655\uC778", "\uD5EC\uC2A4\uC7A5 \uC774\uC6A9 \uAC00\uC774\uB4DC", "\uCCAB \uC6B4\uB3D9 \uB8E8\uD2F4 \uC815\uD558\uAE30", "\uD3B8\uD558\uAC8C \uC2DC\uC791\uD560 \uBC29\uD5A5 \uC7A1\uAE30"] },
  { n: 2, short: "\uC81C\uB300\uB85C \uBC30\uC6B0\uAE30", title: "\uC81C\uB300\uB85C \uBC30\uC6B0\uB294 \uC2DC\uAC04", todo: ["\uAE30\uBCF8 \uC6B4\uB3D9 \uC790\uC138 \uC775\uD788\uAE30", "\uB8E8\uD2F4\uC5D0 \uB9DE\uCDB0 \uAC19\uC774 \uC5F0\uC2B5", "\uAD81\uAE08\uD55C \uC810 \uBC14\uB85C \uD480\uAE30"] },
  { n: 3, short: "\uB098\uC5D0\uAC8C \uB9DE\uAC8C \uC870\uC815", title: "\uB098\uC5D0\uAC8C \uB9DE\uAC8C \uC870\uC815\uD558\uB294 \uC2DC\uAC04", todo: ["\uC6B4\uB3D9 \uC218\uD589\uB3C4 \uCCB4\uD06C\xB7\uD53C\uB4DC\uBC31", "\uBB34\uAC8C\xB7\uD69F\uC218\xB7\uC138\uD2B8 \uB9DE\uCD94\uAE30", "\uB354 \uD3B8\uD55C \uBC29\uBC95 \uCC3E\uAE30"] },
  { n: 4, short: "\uC2B5\uAD00\uC73C\uB85C \uC774\uC5B4\uAC00\uAE30", title: "\uC2B5\uAD00\uC73C\uB85C \uC774\uC5B4\uAC00\uB294 \uC2DC\uAC04", todo: ["\uC9C0\uAE08\uAE4C\uC9C0\uC758 \uBCC0\uD654 \uAC19\uC774 \uD655\uC778", "\uB2E4\uC74C \uB2EC \uBAA9\uD45C\uC640 \uB8E8\uD2F4 \uC815\uD558\uAE30", "\uAFB8\uC900\uD788 \uC774\uC5B4\uAC00\uAC8C \uC751\uC6D0"] }
];
const CARE_MONTH_TODO = ["\uC778\uBC14\uB514 \uCE21\uC815\xB7\uBCC0\uD654 \uCCB4\uD06C", "\uC790\uC138 \uC810\uAC80\xB7\uC6B4\uB3D9 \uC218\uD589\uB3C4 \uD655\uC778", "\uB8E8\uD2F4 \uC870\uC815\xB7\uB2E4\uC74C \uB2EC \uBAA9\uD45C \uC815\uD558\uAE30"];
const CARE_DAYS = 30;
const clip = (s, n) => {
  const t = String(s ?? "").trim();
  return t ? t.slice(0, n) : null;
};
function careSub(s, today) {
  if (!s || s.plan !== CARE_PLAN) return null;
  const paused = s.status === "paused" || s.status === "active" && s.paused_at && (!s.pause_from_date || String(s.pause_from_date).slice(0, 10) <= today);
  if (s.status !== "active" && s.status !== "paused") return null;
  const start = s.start_date ? String(s.start_date).slice(0, 10) : kstDate(Date.parse(s.created_at));
  return { start, paused };
}
function careState(start, checks, today) {
  const ob = (n) => checks.find((c) => c.kind === "\uC628\uBCF4\uB529" && c.week === n);
  const weeks = CARE_WEEKS.map((w) => ({ n: w.n, title: w.title, from: addDays(start, 7 * (w.n - 1)), done: ob(w.n)?.done_on || null }));
  const nextW = weeks.find((w) => !w.done) || null;
  const thisM = today.slice(0, 7);
  const w4 = ob(4);
  const monthly = !nextW;
  const monthDue = monthly && w4 && String(w4.done_on).slice(0, 7) < thisM && !checks.some((c) => c.kind === "\uC6D4\uAC04" && c.month === thisM);
  return { weeks, nextW, monthly, monthDue, until: addDays(start, CARE_DAYS - 1) };
}
async function careLoad(member_id) {
  const [ck, rt, pf] = await Promise.all([
    db.from("care_checks").select("id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,created_at").eq("member_id", member_id).order("done_on").order("created_at"),
    db.from("care_routines").select("days,coach,made_on").eq("member_id", member_id).maybeSingle(),
    db.from("care_prefs").select("coach").eq("member_id", member_id).maybeSingle()
  ]);
  for (const r of [ck, rt, pf]) if (r.error) throw r.error;
  return { checks: ck.data || [], routine: rt.data || null, pref: pf.data?.coach || null };
}
const careLabel = (c) => c.kind === "\uC6D4\uAC04" ? `${+String(c.month).slice(5)}\uC6D4 \uC6B4\uB3D9\uCCB4\uD06C` : `\uC628\uBCF4\uB529 ${c.week}\uC8FC\uCC28 \xB7 ${CARE_WEEKS[c.week - 1].short}`;
const bodyOf = (b) => b && (b.w || b.m || b.f) ? b : null;
async function careView(member_id, subRow, today) {
  const cs = careSub(subRow, today);
  const L = await careLoad(member_id);
  if (!cs && !L.checks.length) return null;
  const st = cs ? careState(cs.start, L.checks, today) : null;
  const desc = [...L.checks].reverse();
  const last = desc.find((c) => c.comment);
  const goalC = desc.find((c) => c.goal);
  const thisM = today.slice(0, 7);
  const mc = L.checks.filter((c) => c.kind === "\uC6D4\uAC04").pop() || null;
  const withBody = desc.filter((c) => bodyOf(c.body));
  const diff = (k) => {
    const a = withBody[0]?.body?.[k], b = withBody[1]?.body?.[k];
    return a == null ? null : { v: +a, diff: b == null ? null : Math.round((+a - +b) * 10) / 10 };
  };
  return {
    stage: st && !st.monthly ? "onboarding" : "monthly",
    active: !!cs,
    paused: !!cs?.paused,
    coach: L.pref,
    weeks: st ? st.weeks : [],
    until: st ? st.until : null,
    month_due: !!st?.monthDue,
    last: last ? { day: last.done_on, coach: last.coach, comment: last.comment, label: careLabel(last) } : null,
    goal: goalC ? { text: goalC.goal, day: goalC.done_on, label: careLabel(goalC) } : null,
    month: mc ? { month: mc.month, day: mc.done_on, coach: mc.coach, posture: mc.posture, workout: mc.workout, goal: mc.goal, this: mc.month === thisM } : null,
    body: withBody.length ? { day: withBody[0].done_on, w: diff("w"), m: diff("m"), f: diff("f") } : null,
    next_month: monthAdd(thisM, 1),
    routine: L.routine && Array.isArray(L.routine.days) && L.routine.days.length ? { made: L.routine.made_on, coach: L.routine.coach, days: L.routine.days } : null,
    history: desc.slice(0, 20).map((c) => ({ label: careLabel(c), day: c.done_on, coach: c.coach, comment: c.comment }))
  };
}
async function careDays(member_id, month) {
  const { data, error } = await db.from("care_checks").select("kind,week,month,done_on,coach,comment").eq("member_id", member_id).gte("done_on", `${month}-01`).lte("done_on", monthEnd(month));
  if (error) throw error;
  const out = {};
  for (const c of data || []) out[c.done_on] = { label: careLabel(c), coach: c.coach, comment: c.comment };
  return out;
}
async function staffSee(c) {
  if (!c.auth) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/crm`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.auth}` }, body: JSON.stringify({ action: "viewMe" }) }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => null);
  return j ? { view: !!j.view } : null;
}
const COACH_RE = /트레이너|코치|대표|연습생|매니저/;
async function coaches() {
  const { data } = await db.from("crm_staff").select("name,role").eq("active", true).order("created_at");
  const all = (data || []).filter((s) => s.name);
  const co = all.filter((s) => COACH_RE.test(s.role || ""));
  return (co.length ? co : all).map((s) => ({ name: s.name, role: s.role || "" }));
}
async function staffCareList(_b, c) {
  const s = await staffSee(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const today = kstDate();
  const subs = await db.from("subscribers").select("id,plan,status,start_date,created_at,paused_at,pause_from_date").eq("plan", CARE_PLAN).in("status", ["active", "paused"]);
  if (subs.error) throw subs.error;
  const sids = (subs.data || []).map((x) => x.id);
  const ms = sids.length ? await db.from("crm_members").select("id,name,phone,subscriber_id").in("subscriber_id", sids) : { data: [], error: null };
  if (ms.error) throw ms.error;
  const mids = (ms.data || []).map((m) => m.id);
  const dayStart = new Date(Date.parse(today + "T00:00:00+09:00")).toISOString();
  const [ck, pf, at, done] = await Promise.all([
    mids.length ? db.from("care_checks").select("member_id,kind,week,month,done_on").in("member_id", mids) : { data: [], error: null },
    mids.length ? db.from("care_prefs").select("member_id,coach").in("member_id", mids) : { data: [], error: null },
    mids.length ? db.from("crm_attendance").select("member_id,checked_at").in("member_id", mids).gte("checked_at", dayStart).order("checked_at") : { data: [], error: null },
    db.from("care_checks").select("id,member_id,kind,week,month,coach,staff,created_at").gte("created_at", dayStart).order("created_at")
  ]);
  for (const r of [ck, pf, at, done]) if (r.error) throw r.error;
  const subBy = Object.fromEntries((subs.data || []).map((x) => [x.id, x]));
  const prefBy = Object.fromEntries((pf.data || []).map((x) => [x.member_id, x.coach]));
  const inBy = {};
  for (const a of at.data || []) inBy[a.member_id] = new Date(Date.parse(a.checked_at) + 9 * 36e5).toISOString().slice(11, 16);
  const items = [];
  for (const m of ms.data || []) {
    const cs = careSub(subBy[m.subscriber_id], today);
    if (!cs || cs.paused) continue;
    const st = careState(cs.start, (ck.data || []).filter((x) => x.member_id === m.id), today);
    let it = null;
    if (st.nextW && st.nextW.from <= today) {
      const late = Math.round((Date.parse(today) - Date.parse(st.nextW.from)) / DAY) - 6;
      it = { kind: "\uC628\uBCF4\uB529", week: st.nextW.n, title: `\uC628\uBCF4\uB529 ${st.nextW.n}\uC8FC\uCC28 \xB7 ${CARE_WEEKS[st.nextW.n - 1].short}`, from: st.nextW.from, to: addDays(st.nextW.from, 6), until: st.until, late: late > 0 ? late : 0, bar: st.nextW.n - 1 };
    } else if (st.monthDue) {
      const left = Math.round((Date.parse(monthEnd(today.slice(0, 7))) - Date.parse(today)) / DAY);
      it = { kind: "\uC6D4\uAC04", month: today.slice(0, 7), title: `${+today.slice(5, 7)}\uC6D4 \uC6B4\uB3D9\uCCB4\uD06C`, left, late: 0 };
    }
    if (!it) continue;
    items.push({ ...it, member_id: m.id, name: m.name, phone: m.phone, coach: prefBy[m.id] || null, in_gym: inBy[m.id] || null });
  }
  items.sort((a, b) => (b.in_gym ? 1 : 0) - (a.in_gym ? 1 : 0) || b.late - a.late || (a.left ?? 99) - (b.left ?? 99));
  const nameBy = Object.fromEntries((ms.data || []).map((m) => [m.id, m.name]));
  const doneMs = [...new Set((done.data || []).map((d) => d.member_id).filter((id) => !nameBy[id]))];
  if (doneMs.length) {
    const x = await db.from("crm_members").select("id,name").in("id", doneMs);
    for (const m of x.data || []) nameBy[m.id] = m.name;
  }
  return [200, {
    today,
    view: s.view,
    items,
    done: (done.data || []).map((d) => ({ id: d.id, member_id: d.member_id, name: nameBy[d.member_id] || "?", title: careLabel(d), coach: d.coach, at: new Date(Date.parse(d.created_at) + 9 * 36e5).toISOString().slice(11, 16) }))
  }];
}
async function staffCareGet(b, c) {
  const s = await staffSee(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data: m } = await db.from("crm_members").select("id,name,subscriber_id").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "\uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  const L = await careLoad(m.id);
  const desc = [...L.checks].reverse();
  let edit = null;
  if (b.id) {
    const e = await db.from("care_checks").select("id,member_id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,edited_by,edited_at").eq("id", b.id).maybeSingle();
    if (e.error) throw e.error;
    if (!e.data || e.data.member_id !== m.id) return [404, { error: "\uAE30\uB85D\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
    edit = e.data;
    b.kind = edit.kind;
    b.week = edit.week;
    b.month = edit.month;
  }
  const kind = b.kind === "\uC6D4\uAC04" ? "\uC6D4\uAC04" : "\uC628\uBCF4\uB529", week = Number(b.week) || null;
  const lastBody = desc.find((x) => bodyOf(x.body));
  return [200, {
    name: m.name,
    kind,
    week,
    title: kind === "\uC6D4\uAC04" ? `${+String(b.month || kstDate()).slice(5, 7)}\uC6D4 \uC6B4\uB3D9\uCCB4\uD06C` : `\uC628\uBCF4\uB529 ${week}\uC8FC\uCC28`,
    sub: kind === "\uC6D4\uAC04" ? "\uC6D4 1\uD68C 20\uBD84" : `${CARE_WEEKS[(week || 1) - 1].title} \xB7 20\uBD84`,
    todo: kind === "\uC6D4\uAC04" ? CARE_MONTH_TODO : CARE_WEEKS[(week || 1) - 1].todo,
    // 어떤 칸을 보여 줄지: 1주차·4주차·월간 = 인바디, 1·3·4주차·월간 = 루틴표, 4주차·월간 = 목표, 월간 = 자세·운동
    fields: { body: kind === "\uC6D4\uAC04" || week === 1 || week === 4 || !!bodyOf(edit?.body), routine: !edit && (kind === "\uC6D4\uAC04" || [1, 3, 4].includes(week || 0)), goal: kind === "\uC6D4\uAC04" || week === 4 || !!edit?.goal, posture: kind === "\uC6D4\uAC04" || !!edit?.posture, workout: kind === "\uC6D4\uAC04" || !!edit?.workout },
    edit: edit ? { id: edit.id, done_on: edit.done_on, coach: edit.coach, todo: Array.isArray(edit.todo) ? edit.todo : [], comment: edit.comment, body: bodyOf(edit.body), posture: edit.posture, workout: edit.workout, goal: edit.goal, edited_by: edit.edited_by, edited_at: edit.edited_at } : null,
    last: desc[0] ? { label: careLabel(desc[0]), day: desc[0].done_on, coach: desc[0].coach } : null,
    last_body: lastBody ? { day: lastBody.done_on, ...lastBody.body } : null,
    routine: L.routine?.days || [],
    pref: L.pref,
    coaches: await coaches(),
    today: kstDate(),
    min_day: addDays(kstDate(), -365)
  }];
}
const num = (v) => {
  const n = Math.round(Number(v) * 10) / 10;
  return v === "" || v == null || !isFinite(n) || n <= 0 || n > 300 ? null : n;
};
async function staffCareSave(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data: m } = await db.from("crm_members").select("id,name").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "\uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  const kind = b.kind === "\uC6D4\uAC04" ? "\uC6D4\uAC04" : "\uC628\uBCF4\uB529";
  const week = kind === "\uC628\uBCF4\uB529" ? Math.round(Number(b.week)) : null;
  if (kind === "\uC628\uBCF4\uB529" && !(week >= 1 && week <= 4)) return [400, { error: "\uC8FC\uCC28\uAC00 \uB9DE\uC9C0 \uC54A\uC544\uC694" }];
  const today = kstDate();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.done_on || "")) ? String(b.done_on) : today;
  if (day > today) return [400, { error: "\uC55E\uB0A0\uC9DC\uB294 \uACE0\uB97C \uC218 \uC5C6\uC5B4\uC694" }];
  if (day < addDays(today, -365)) return [400, { error: "1\uB144 \uC548\uC758 \uB0A0\uC9DC\uB9CC \uACE0\uB97C \uC218 \uC788\uC5B4\uC694" }];
  const month = kind === "\uC6D4\uAC04" ? day.slice(0, 7) : null;
  const coach = clip(b.coach, 20);
  if (!coach) return [400, { error: "\uCCB4\uD06C\uD55C \uCF54\uCE58\uB97C \uACE8\uB77C \uC8FC\uC138\uC694" }];
  let old = null;
  if (b.id) {
    const o = await db.from("care_checks").select("id,member_id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,edited_by,edited_at").eq("id", b.id).maybeSingle();
    if (o.error) throw o.error;
    if (!o.data || o.data.member_id !== m.id || o.data.kind !== kind || kind === "\uC628\uBCF4\uB529" && o.data.week !== week) return [404, { error: "\uAE30\uB85D\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
    old = o.data;
  }
  if (!(old && old.coach === coach)) {
    const ok = await db.from("crm_staff").select("id").eq("name", coach).eq("active", true).maybeSingle();
    if (!ok.data) return [400, { error: "\uC9C1\uC6D0 \uBA85\uB2E8\uC5D0 \uC5C6\uB294 \uC774\uB984\uC774\uC5D0\uC694" }];
  }
  const bd = b.body || {};
  const body = { w: num(bd.w), m: num(bd.m), f: num(bd.f) };
  const todo = (Array.isArray(b.todo) ? b.todo : []).map((t) => clip(t, 60)).filter(Boolean).slice(0, 10);
  const row = {
    member_id: m.id,
    kind,
    week,
    month,
    done_on: day,
    coach,
    todo,
    comment: clip(b.comment, 300),
    body: bodyOf(body),
    posture: clip(b.posture, 300),
    workout: clip(b.workout, 500),
    goal: clip(b.goal, 60),
    staff: s.name(b)
  };
  let w;
  if (old) {
    if (kind === "\uC6D4\uAC04" && month !== old.month) {
      const dup = await db.from("care_checks").select("id").eq("member_id", m.id).eq("kind", "\uC6D4\uAC04").eq("month", month).maybeSingle();
      if (dup.data) return [400, { error: `${+String(month).slice(5)}\uC6D4 \uCCB4\uD06C\uAC00 \uC774\uBBF8 \uC788\uC5B4\uC694` }];
    }
    const { staff: _s, ...upd } = row;
    const { id: _i, member_id: _m, ...before } = old;
    w = await db.from("care_checks").update({ ...upd, edited_by: s.name(b), edited_at: (/* @__PURE__ */ new Date()).toISOString(), prev: before }).eq("id", old.id).select("id").single();
  } else {
    const prev = await db.from("care_checks").select("id").eq("member_id", m.id).eq("kind", kind).eq(kind === "\uC6D4\uAC04" ? "month" : "week", kind === "\uC6D4\uAC04" ? month : week).maybeSingle();
    w = prev.data ? await db.from("care_checks").update(row).eq("id", prev.data.id).select("id").single() : await db.from("care_checks").insert(row).select("id").single();
  }
  if (w.error) throw w.error;
  if (Array.isArray(b.routine)) {
    const days = b.routine.slice(0, 6).map((d) => ({ name: clip(d?.name, 20) || "\uB8E8\uD2F4", items: (Array.isArray(d?.items) ? d.items : []).slice(0, 15).map((x) => ({ ex: clip(x?.ex, 30), set: clip(x?.set, 30) || "", tip: clip(x?.tip, 60) || "" })).filter((x) => x.ex) })).filter((d) => d.items.length);
    if (days.length) {
      const r = await db.from("care_routines").upsert({ member_id: m.id, days, coach, made_on: day, updated_at: (/* @__PURE__ */ new Date()).toISOString() });
      if (r.error) throw r.error;
    }
  }
  if (b.pref !== void 0) await db.from("care_prefs").upsert({ member_id: m.id, coach: clip(b.pref, 20), updated_by: s.name(b), updated_at: (/* @__PURE__ */ new Date()).toISOString() });
  await db.from("crm_events").insert({ member_id: m.id, kind: "\uC2A4\uD0E0\uB2E4\uB4DC \uCF00\uC5B4", body: `${careLabel(row)}${old ? " \uAE30\uB85D \uACE0\uCE68" : ""} \xB7 ${coach} \uCF54\uCE58${row.goal ? ` \xB7 \uBAA9\uD45C: ${row.goal}` : ""}${row.comment ? ` \xB7 ${row.comment}` : ""}`.slice(0, 500), staff_name: s.name(b) });
  return [200, { ok: true, id: w.data.id }];
}
async function staffCareUndo(b, c) {
  const s = await staffOf(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const dayStart = new Date(Date.parse(kstDate() + "T00:00:00+09:00")).toISOString();
  const { data, error } = await db.from("care_checks").delete().eq("id", b.id).gte("created_at", dayStart).select("member_id,kind,week,month");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "\uC624\uB298 \uC801\uC740 \uAE30\uB85D\uB9CC \uB418\uB3CC\uB9B4 \uC218 \uC788\uC5B4\uC694" }];
  await db.from("crm_events").insert({ member_id: data[0].member_id, kind: "\uC2A4\uD0E0\uB2E4\uB4DC \uCF00\uC5B4", body: `${careLabel(data[0])} \uAE30\uB85D\uC744 \uB418\uB3CC\uB838\uC5B4\uC694`, staff_name: s.name(b) });
  return [200, { ok: true }];
}
async function staffCareView(b, c) {
  const s = await staffSee(c);
  if (!s) return [401, { error: "990crm \uB85C\uADF8\uC778\uC774 \uD544\uC694\uD574\uC694" }];
  const { data: m } = await db.from("crm_members").select("id,name,subscriber_id").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "\uD68C\uC6D0\uC744 \uCC3E\uC9C0 \uBABB\uD588\uC5B4\uC694" }];
  const sub = m.subscriber_id ? (await db.from("subscribers").select("id,plan,status,start_date,created_at,paused_at,pause_from_date").eq("id", m.subscriber_id).maybeSingle()).data : null;
  const today = kstDate();
  const v = await careView(m.id, sub, today);
  if (!v) return [200, { care: null }];
  const { data: rows, error } = await db.from("care_checks").select("id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,created_at,edited_by,edited_at").eq("member_id", m.id).order("done_on", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw error;
  const cs = careSub(sub, today);
  const st = cs ? careState(cs.start, rows || [], today) : null;
  let due = null;
  if (cs && !cs.paused && st) {
    if (st.nextW && st.nextW.from <= today) due = { kind: "\uC628\uBCF4\uB529", week: st.nextW.n, title: `\uC628\uBCF4\uB529 ${st.nextW.n}\uC8FC\uCC28 \xB7 ${CARE_WEEKS[st.nextW.n - 1].short}`, from: st.nextW.from, to: addDays(st.nextW.from, 6), until: st.until };
    else if (st.monthDue) due = { kind: "\uC6D4\uAC04", month: today.slice(0, 7), title: `${+today.slice(5, 7)}\uC6D4 \uC6B4\uB3D9\uCCB4\uD06C` };
  }
  const upcoming = cs && !cs.paused && st && !due && st.nextW && st.nextW.from > today ? { week: st.nextW.n, from: st.nextW.from } : null;
  const doneWeeks = (rows || []).filter((x) => x.kind === "\uC628\uBCF4\uB529").length;
  return [200, { view: s.view, today, care: { ...v, due, upcoming, done_weeks: doneWeeks, checks: (rows || []).map((x) => ({
    id: x.id,
    label: careLabel(x),
    kind: x.kind,
    week: x.week,
    month: x.month,
    day: x.done_on,
    coach: x.coach,
    comment: x.comment,
    todo: Array.isArray(x.todo) ? x.todo : [],
    body: bodyOf(x.body),
    posture: x.posture,
    workout: x.workout,
    goal: x.goal,
    from_notion: x.staff === "\uB178\uC158 \uC62E\uAE40",
    edited_by: x.edited_by || null,
    edited_at: x.edited_at || null
  })) } }];
}

// ── 해지한 월구독 '예전 카드로 복구 요청' (대표님 12/21) ──
// 회원은 요청만 하고, 직원이 구독 관리 페이지(admin.html)에서 지금처럼 '복구'를 누른다(예전 카드로 바로 한 달 결제). 결제 서버는 부르지 않는다.
async function restoreInfo(member_id) {
  const { data } = await db.from("member_restore_requests").select("status,note,created_at,decided_at,plan,addons").eq("member_id", member_id).order("created_at", { ascending: false }).limit(1);
  const r = (data || [])[0];
  if (!r) return null;
  if (r.status === "대기") return { status: "대기", at: r.created_at, plan: r.plan, addons: r.addons || [] };
  // 처리된 건 14일 동안만 보여 준다
  if (r.decided_at && Date.now() - Date.parse(r.decided_at) < 14 * 864e5 && r.status === "안 됨") return { status: "안 됨", note: r.note, at: r.decided_at };
  return null;
}
const RESTORE_ADDONS = { "베이직": ["locker", "wear"], "스탠다드": ["locker"], "프리미엄": ["locker"] };
async function restoreRequest(b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const { data: m } = await db.from("crm_members").select("id,subscriber_id").eq("id", k.member_id).maybeSingle();
  if (!m || !m.subscriber_id) return [400, { error: "예전 월구독을 찾지 못했어요. 센터에 말씀해 주세요" }];
  const { data: s } = await db.from("subscribers").select("id,plan,addons,status").eq("id", m.subscriber_id).maybeSingle();
  if (!s || s.status !== "cancelled") return [400, { error: "지금은 복구할 월구독이 없어요" }];
  const { data: open } = await db.from("member_restore_requests").select("id").eq("member_id", m.id).eq("status", "대기").limit(1);
  if (open && open.length) return [200, { ok: true, already: true }];
  // 회원이 고른 플랜·옵션(예전과 다를 수 있음). 직원이 구독 관리에서 플랜을 바꾼 뒤 복구한다.
  const old = Array.isArray(s.addons) ? s.addons : s.addons ? [s.addons] : [];
  const plan = RESTORE_ADDONS[b.plan] ? b.plan : s.plan;
  const allow = RESTORE_ADDONS[plan] || [];
  const addons = Array.isArray(b.addons) ? [...new Set(b.addons.map(String))].filter((a) => allow.includes(a)) : old.filter((a) => allow.includes(a));
  const { error } = await db.from("member_restore_requests").insert({ member_id: m.id, subscriber_id: s.id, plan, addons });
  if (error) throw error;
  await db.from("crm_events").insert({ member_id: m.id, kind: "복구 요청", body: `회원 앱에서 예전 카드로 월구독 복구 요청 · ${plan}${plan !== s.plan ? ` (예전 ${s.plan || "?"})` : ""}`, staff_name: "회원 앱" });
  await log(m.id, "restore_request", c, { key_id: k.id });
  return [200, { ok: true }];
}
async function restoreCancel(_b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  await db.from("member_restore_requests").update({ status: "취소", decided_at: new Date().toISOString(), decided_by: "회원" }).eq("member_id", k.member_id).eq("status", "대기");
  return [200, { ok: true }];
}
// 990crm '오늘' 탭: 처리할 복구 요청
async function staffRestores(_b, c) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data, error } = await db.from("member_restore_requests").select("id,member_id,subscriber_id,plan,addons,created_at").eq("status", "대기").order("created_at").limit(50);
  if (error) throw error;
  const ids = [...new Set((data || []).map((r) => r.member_id))];
  const sids = [...new Set((data || []).map((r) => r.subscriber_id).filter(Boolean))];
  const ms = ids.length ? await db.from("crm_members").select("id,name,phone").in("id", ids) : { data: [] };
  const ss = sids.length ? await db.from("subscribers").select("id,status,plan,addons").in("id", sids) : { data: [] };
  const by = Object.fromEntries((ms.data || []).map((m) => [m.id, m]));
  const st = Object.fromEntries((ss.data || []).map((x) => [x.id, x]));
  return [200, { list: (data || []).map((r) => ({ ...r, name: by[r.member_id]?.name || "?", phone: by[r.member_id]?.phone || null, sub_status: st[r.subscriber_id]?.status || null, sub_plan: st[r.subscriber_id]?.plan || null, sub_addons: st[r.subscriber_id]?.addons || [] })) }];
}
// 직원이 구독 관리에서 복구한 뒤 '완료', 카드가 안 되거나 못 하면 '안 됨'(이유는 회원 앱에 보임)
async function staffRestoreDecide(b, c) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const ok = !!b.ok, by = s.name(b), note = String(b.note || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_restore_requests").update({ status: ok ? "완료" : "안 됨", decided_at: new Date().toISOString(), decided_by: by, note }).eq("id", b.id).eq("status", "대기").select("member_id");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "이미 처리된 요청이에요" }];
  await db.from("crm_events").insert({ member_id: data[0].member_id, kind: "복구 요청", body: ok ? "예전 카드로 월구독 복구 완료" : `복구 요청 처리 안 됨${note ? ` · ${note}` : ""}`, staff_name: by });
  await log(data[0].member_id, ok ? "restore_ok" : "restore_no", c, { by_staff: by });
  return [200, { ok: true }];
}

async function cardCheck(_b, c) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const { data: m, error: me1 } = await db.from("crm_members").select("subscriber_id").eq("id", k.member_id).maybeSingle();
  if (me1) throw me1;
  if (!m || !m.subscriber_id) return [404, { error: "월구독을 찾지 못했어요. 센터에 말씀해 주세요" }];
  const { data: s, error } = await db.from("subscribers").select("id,status,next_billing_date,paused_at").eq("id", m.subscriber_id).maybeSingle();
  if (error) throw error;
  if (!s) return [404, { error: "월구독을 찾지 못했어요. 센터에 말씀해 주세요" }];
  if (s.status === "active" && s.paused_at) {
    const { data: ev } = await db.from("subscription_events").select("event_type,note,occurred_at").eq("subscriber_id", String(s.id)).order("occurred_at", { ascending: false }).limit(1).maybeSingle();
    if (ev && ev.event_type === "return" && ev.note === "결제실패 후 재개" && Date.parse(ev.occurred_at) > Date.parse(s.paused_at)) {
      const { error: e2 } = await db.from("subscribers").update({ paused_at: null, pause_from_date: null, resume_msg_sent_at: null }).eq("id", s.id).eq("status", "active");
      if (e2) console.error("cardCheck pause clear", e2);
    }
  }
  return [200, { status: s.status, next: s.next_billing_date }];
}

const ACTIONS = {
  restoreRequest,
  restoreCancel,
  staffRestores,
  staffRestoreDecide,
  cardCheck,
  linkLogin,
  sendCode,
  verifyCode,
  me,
  lockerCode,
  logout,
  staffLink,
  staffRevoke,
  staffLog,
  home,
  qr,
  qrFind,
  history,
  holdInfo,
  holdRequest,
  holdCancel,
  staffHolds,
  staffHoldDecide,
  cron,
  staffCareList,
  staffCareGet,
  staffCareSave,
  staffCareUndo,
  staffCareView
};
Deno.serve(async (req) => {
  const origin = req.headers.get("origin") || "";
  const h = new Headers({
    "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-region",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8"
  });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST\uB9CC \uBC1B\uC544\uC694" }), { status: 405, headers: h });
  let b = {};
  try {
    b = await req.json();
  } catch {
  }
  const fn = ACTIONS[b.action];
  if (!fn) return new Response(JSON.stringify({ error: "\uC54C \uC218 \uC5C6\uB294 \uC694\uCCAD" }), { status: 400, headers: h });
  const a = req.headers.get("authorization") || "";
  const c = {
    ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?",
    ua: req.headers.get("user-agent") || "",
    // 회원 화면은 열쇠를 본문(_t)에 담아 보낸다: 그래야 브라우저가 매번 사전 확인 요청을 안 보낸다
    auth: a.startsWith("Bearer ") ? a.slice(7) : typeof b._t === "string" && b._t ? b._t : null
  };
  try {
    const [status, body] = await fn(b, c);
    return new Response(JSON.stringify(body), { status, headers: h });
  } catch (e) {
    console.error("member", b.action, e);
    return new Response(JSON.stringify({ error: "\uC7A0\uC2DC \uB4A4\uC5D0 \uB2E4\uC2DC \uD574 \uC8FC\uC138\uC694" }), { status: 500, headers: h });
  }
});
