// 990 '내 990 페이지' 회원 전용 서버 창구 (Supabase Edge Function 이름: member)
// - 990crm 서버(crm)와 따로 돈다. 결제(토스, 미국 Vercel 서버)는 전혀 부르지 않는다.
// - 회원은 보기만 한다. 회원이 쓰는 건 '쉬어가기 신청' 한 가지뿐이고, 실제 홀딩은 직원이 990crm에서 잡는다.
// - 2단계: QR 입장(태블릿은 QR로 회원을 찾기만 하고, 입실 기록은 지금처럼 990crm 서버 checkin이 한다), 출석 기록·꾸준함 단계, 쉬어가기 신청.
// - 카카오 알림톡(솔라피)은 서울 서버에서만 보낸다. 솔라피 키가 알림톡 전용이라 문자는 안 쓴다.
// - 직원 버튼(링크 만들기·끊기·열람 기록)은 990crm 로그인 그대로 쓴다: 직원 토큰을 crm 서버에 물어서 확인.
// - 스탠다드 케어(12/20): 직원이 990crm '오늘' 탭에서 적은 온보딩·월간 체크를 회원 앱에 보여 준다 (care_checks·care_routines·care_prefs).
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) || "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const PEPPER = env("MEMBER_PEPPER") || env("SUPABASE_SERVICE_ROLE_KEY");
const SITE = "https://the990.co.kr";
const PAGE = `${SITE}/mypage.html`;
const ORIGINS = [SITE, "https://www.the990.co.kr"];

const DAY = 864e5;
const LINK_DAYS = 30;      // 알림톡·문자 링크
const DEVICE_DAYS = 90;    // 한 번 들어온 기기 기억
const CODE_MIN = 3;        // 인증번호 유효
const CODE_TRIES = 5;      // 틀려도 되는 횟수
const LOCK_MIN = 10;       // 다 틀리면 쉬는 시간
const SENDS_PER_PHONE = 5; // 번호당 하루 문자
const SENDS_PER_IP = 20;   // 한 곳(IP)에서 하루 문자

// ── 작은 도구 ──
const kstDate = (t = Date.now()) => new Date(t + 9 * 36e5).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const isPhone = (p: string) => /^01[016789]\d{7,8}$/.test(p);
// 990crm은 번호를 010-1234-5678 꼴로 저장한다 → 두 꼴 모두로 찾는다
const phoneForms = (p: string) => [p, p.length === 11 ? `${p.slice(0, 3)}-${p.slice(3, 7)}-${p.slice(7)}` : `${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}`];
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha(s: string) { return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))); }
const keyHash = (k: string) => sha(`990-member|${PEPPER}|${k}`);
const codeHash = (phone: string, code: string) => sha(`990-code|${PEPPER}|${phone}|${code}`);
function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function newCode() { const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1e6; return String(n).padStart(6, "0"); }
function seoul() { const r = env("SB_REGION"); return !r || r === "ap-northeast-2"; }

type Ctx = { ip: string; ua: string; auth: string | null };
// 기록 남기기·사용 시각 적기는 회원이 기다리지 않게 대답을 보낸 뒤 마저 한다
function bg(p: PromiseLike<unknown>) {
  const done = Promise.resolve(p).catch((e) => console.error("member bg", e));
  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(done);
}
async function log(member_id: string | null, action: string, c: Ctx, extra: Record<string, unknown> = {}) {
  bg(db.from("member_access_log").insert({ member_id, action, ip: c.ip, ua: c.ua.slice(0, 200), ...extra }));
}

// ── 솔라피 문자 (990crm과 같은 방식, 같은 센터 번호) ──
async function solapiAuth() {
  const date = new Date().toISOString();
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env("SOLAPI_API_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(date + salt)));
  return `HMAC-SHA256 apiKey=${env("SOLAPI_API_KEY")}, date=${date}, salt=${salt}, signature=${sig}`;
}
async function sendText(to: string, text: string) {
  if (!seoul()) throw new Error("서울 서버에서만 문자를 보낼 수 있어요");
  const from = digits(env("SOLAPI_FROM"));
  const type = new TextEncoder().encode(text).length > 90 ? "LMS" : "SMS";
  const msg: Record<string, unknown> = { to, from, text, type };
  if (type === "LMS") msg.subject = "990짐";
  const r = await fetch("https://api.solapi.com/messages/v4/send-many/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: await solapiAuth() },
    body: JSON.stringify({ messages: [msg] }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.errorMessage || `문자 보내기 실패 (${r.status})`); }
}

// ── 카카오 알림톡 (솔라피 키는 알림톡 전용이라 문자는 못 보낸다) ──
// 템플릿 번호는 crm_settings 'member_kakao' = { code: 인증번호 템플릿, link: 회원 페이지 안내 템플릿, back: 복귀 환영 템플릿, auto: 등록 때 자동 발송 켜기 }
// 카카오 승인 전(번호 없음)에는 아무것도 나가지 않는다.
let kakaoCfg = { at: 0, v: {} as Record<string, any> };
async function kakao() {
  if (Date.now() - kakaoCfg.at > 6e4) {
    const { data } = await db.from("crm_settings").select("value").eq("key", "member_kakao").maybeSingle();
    kakaoCfg = { at: Date.now(), v: (data?.value as Record<string, any>) || {} };
  }
  return kakaoCfg.v;
}
async function sendKakao(to: string, templateId: string, vars: Record<string, string>) {
  if (!seoul()) throw new Error("서울 서버에서만 보낼 수 있어요");
  const variables: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) variables[`#{${k}}`] = v;
  const msg = { to, from: digits(env("SOLAPI_FROM")), kakaoOptions: { pfId: env("SOLAPI_PFID"), templateId, disableSms: true, variables } };
  const r = await fetch("https://api.solapi.com/messages/v4/send-many/fast", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: await solapiAuth() },
    body: JSON.stringify({ messages: [msg] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.errorMessage || `카카오 보내기 실패 (${r.status})`);
  const fail = (j.failedMessageList || [])[0];
  if (fail) throw new Error(fail.statusMessage || "카카오 보내기 실패");
}
const NOT_YET = "카카오 승인 전이라 아직 보낼 수 없어요";

// ── 열쇠 ──
async function makeKey(member_id: string, kind: "link" | "device", by: string, days: number) {
  const k = newKey();
  const { data, error } = await db.from("member_keys").insert({
    member_id, kind, key_hash: await keyHash(k), created_by: by, expires_at: new Date(Date.now() + days * DAY).toISOString(),
  }).select("id").single();
  if (error) throw error;
  return { key: k, id: data.id as string };
}
async function findKey(k: string | null, kind?: "link" | "device") {
  if (!k || k.length < 20 || k.length > 64) return null;
  let q = db.from("member_keys").select("id,member_id,kind,expires_at,revoked_at,use_count").eq("key_hash", await keyHash(k));
  if (kind) q = q.eq("kind", kind);
  const { data } = await q.maybeSingle();
  if (!data || data.revoked_at || Date.parse(data.expires_at) < Date.now()) return null;
  bg(db.from("member_keys").update({ last_used_at: new Date().toISOString(), use_count: (data.use_count || 0) + 1 }).eq("id", data.id));
  return data as { id: string; member_id: string; kind: string };
}
async function nameOf(id: string) {
  const { data } = await db.from("crm_members").select("id,name").eq("id", id).maybeSingle();
  return data ? { id: data.id, name: data.name } : null;
}

// ── 회원 화면에 보여 줄 것 (보기 전용) ──
async function memberView(id: string) {
  const today = kstDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  const weekStart = addDays(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
  const since = addDays(weekStart, -7 * 7);
  const from = since < monthStart ? since : monthStart;
  const [m, passes, lockers, att, pays, past] = await Promise.all([
    db.from("crm_members").select("id,name,phone,first_started_on,total_visits,holding,trainer,subscriber_id").eq("id", id).maybeSingle(),
    db.from("crm_passes").select("product_name,category,status,starts_on,ends_on,remaining_count,total_count,trainer").eq("member_id", id).in("status", ["사용 중", "예정", "홀딩"]).order("starts_on"),
    db.from("crm_locker_assignments").select("locker_no,status,starts_on,ends_on,billing").eq("member_id", id).in("status", ["사용 중", "예정", "홀딩"]).order("starts_on"),
    db.from("crm_attendance").select("checked_at").eq("member_id", id).gte("checked_at", new Date(Date.parse(from + "T00:00:00+09:00")).toISOString()).order("checked_at"),
    db.from("crm_payments").select("paid_at,item,amount,method").eq("member_id", id).not("sales_excluded", "is", true).order("paid_at", { ascending: false }).limit(12),
    // 지난 이용권: 끝까지 쓴 것('만료')만. 무효·환불은 뺀다.
    db.from("crm_passes").select("product_name,starts_on,ends_on,remaining_count,total_count").eq("member_id", id).eq("status", "만료").order("ends_on", { ascending: false, nullsFirst: false }).limit(30),
  ]);
  for (const r of [m, passes, lockers, att, pays, past]) if (r.error) throw r.error;
  if (!m.data) return null;
  let sub = null, subRow: any = null;
  if (m.data.subscriber_id) {
    const s = await db.from("subscribers").select("plan,addons,status,next_billing_date,monthly_price,paused_at,pause_from_date,start_date,created_at,name,phone,email").eq("id", m.data.subscriber_id).maybeSingle();
    subRow = s.data;
    if (s.data) {
      const x = s.data;
      const paused = x.status === "paused" || (x.status === "active" && x.paused_at && (!x.pause_from_date || String(x.pause_from_date).slice(0, 10) <= today));
      sub = {
        plan: x.plan, addons: Array.isArray(x.addons) ? x.addons : x.addons ? [x.addons] : [],
        status: paused ? "쉬어가기" : x.status === "active" ? "구독 중" : x.status === "payment_failed" ? "결제 확인 필요" : x.status === "cancelled" ? "해지 신청" : x.status,
        next: x.next_billing_date, payer: { name: x.name, phone: x.phone, email: x.email }, price: x.monthly_price,
      };
    }
  }
  const days = [...new Set((att.data || []).map((a) => kstDate(Date.parse(a.checked_at))))].sort();
  const weeks = [];
  for (let i = 7; i >= 0; i--) { const s = addDays(weekStart, -7 * i), e = addDays(s, 6); weeks.push({ from: s, n: days.filter((d) => d >= s && d <= e).length }); }
  return {
    today,
    name: m.data.name,
    phone_last4: digits(m.data.phone).slice(-4) || null, phone: m.data.phone || null, // 앱 안 구독·상담 요청에 쓰는 본인 번호 (본인 로그인 화면에만)
    since: m.data.first_started_on,
    together_days: m.data.first_started_on ? Math.max(0, Math.round((Date.parse(today) - Date.parse(m.data.first_started_on)) / DAY) + 1) : null,
    total_visits: m.data.total_visits || 0,
    holding: !!m.data.holding,
    trainer: m.data.trainer || null,
    subscription: sub,
    passes: (passes.data || []).map((p) => ({ name: p.product_name, status: p.status, starts_on: p.starts_on, ends_on: p.ends_on, left: p.remaining_count, total: p.total_count, trainer: p.trainer })),
    lockers: Object.values(Object.fromEntries((lockers.data || []).map((l) => [l.locker_no, { no: l.locker_no, status: l.status, ends_on: l.ends_on, with_sub: /구독/.test(l.billing || "") }]))), // 같은 락커가 연장으로 두 줄이면 늦게 끝나는 것 하나만
    attendance: { month: days.filter((d) => d >= monthStart), week_days: days.filter((d) => d >= weekStart), this_week: weeks[7].n, weeks },
    past: (past.data || []).map((p) => ({ name: p.product_name, starts_on: p.starts_on, ends_on: p.ends_on, left: p.remaining_count, total: p.total_count })),
    payments: (pays.data || []).map((p) => ({ day: kstDate(Date.parse(p.paid_at)), item: p.item, amount: p.amount, method: p.method })),
    care: await careView(id, subRow, today).catch((e) => { console.error("careView", e); return null; }),
  };
}


// ════════ 2단계 ════════
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(key: string, msg: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
}
function sameStr(a: string, b: string) { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }

// ── QR 입장 ──
// 회원 폰의 QR: "Q1." + 회원번호(대시 뺀 32자) + "." + 끝나는 시각(36진수 초) + "." + 서명 22자. 30초마다 새로 받고, 45초가 지나면 못 쓴다.
const QR_TTL = 45;
const qrSig = async (body: string) => b64u((await hmac(`990-qr|${PEPPER}`, body)).slice(0, 16));
async function makeQr(member_id: string) {
  const body = `${member_id.replace(/-/g, "")}.${Math.floor(Date.now() / 1e3 + QR_TTL).toString(36)}`;
  return `Q1.${body}.${await qrSig(body)}`;
}
async function readQr(q: string) {
  const m = /^Q1\.([0-9a-f]{32})\.([0-9a-z]{4,10})\.([A-Za-z0-9_-]{22})$/.exec(String(q || "").trim());
  if (!m) return { error: "990 입장 QR이 아니에요" };
  if (!sameStr(m[3], await qrSig(`${m[1]}.${m[2]}`))) return { error: "990 입장 QR이 아니에요" };
  if (parseInt(m[2], 36) * 1e3 < Date.now()) return { error: "지난 QR이에요. 폰 화면의 새 QR을 보여 주세요" };
  const h = m[1];
  return { id: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
}
// 태블릿 열쇠(k2.)는 990crm 서버와 같은 방법으로 확인한다: crm_settings 의 kiosk_secret 로 만든 서명
let kioskSecret = { at: 0, v: "" };
async function isKiosk(t: unknown) {
  if (typeof t !== "string" || !t.startsWith("k2.")) return false;
  if (!kioskSecret.v || Date.now() - kioskSecret.at > 5 * 6e4) {
    const { data } = await db.from("crm_settings").select("value").eq("key", "kiosk_secret").maybeSingle();
    const v = data?.value?.s; if (!v) return false;
    kioskSecret = { at: Date.now(), v };
  }
  const [, p, sig] = t.split(".");
  if (!p || !sig || !sameStr(sig, b64u(await hmac(kioskSecret.v, p)))) return false;
  try { const j = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(p.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))); return j.scope === "kiosk" && j.exp > Date.now(); } catch { return false; }
}

async function qr(_b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  return [200, { q: await makeQr(k.member_id), ttl: 30 }];
}
// 태블릿이 읽은 QR → 회원 id만 돌려준다. 입실 기록은 태블릿이 지금처럼 990crm 서버 checkin 으로 남긴다.
async function qrFind(b: any, c: Ctx) {
  if (!(await isKiosk(b._k))) return [401, { error: "입실 태블릿 등록이 필요해요" }];
  const r = await readQr(b.q);
  if (r.error) return [400, { error: r.error }];
  const n = await nameOf(r.id!);
  if (!n) return [404, { error: "회원을 찾지 못했어요. 인포에 말씀해 주세요" }];
  await log(n.id, "qr_in", c);
  return [200, { id: n.id, name: n.name }];
}

// ── 출석 기록 · 꾸준함 단계 ──
// 단계 이름·혜택은 시안 그대로 (대표님이 바꾸시면 여기만 고치면 된다). 한 달 8번 이상 = 꾸준한 달.
const GOOD_MONTH = 8;
const STEPS = [
  { key: "first", name: "첫걸음", rule: "처음 8번 나오기", gift: "오리엔테이션 수업 1회", months: 0 },
  { key: "habit", name: "습관", rule: "두 달 연속 월 8번 이상", gift: "인바디 측정과 결과 상담", months: 2 },
  { key: "routine", name: "루틴", rule: "세 달 연속 월 8번 이상", gift: "코치와 30분 운동 상담", months: 3 },
  { key: "990", name: "팀990", rule: "여섯 달 연속 월 8번 이상", gift: "금색 팀990 배지와 친구 1일 무료 이용권 2장", months: 6 },
];
const RECORD_FROM = "2026-01"; // 990crm 출석 기록이 있는 첫 달
const monthAdd = (m: string, n: number) => { const d = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const monthEnd = (m: string) => addDays(`${monthAdd(m, 1)}-01`, -1);

async function history(b: any, c: Ctx, known?: { id: string; member_id: string }) {
  const k = known || await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const today = kstDate(), thisM = today.slice(0, 7);
  const ask = /^\d{4}-\d{2}$/.test(String(b.month || "")) ? String(b.month) : thisM;
  const month = ask > thisM ? thisM : ask < RECORD_FROM ? RECORD_FROM : ask;
  const from = monthAdd(thisM, -12) < RECORD_FROM ? RECORD_FROM : monthAdd(thisM, -12);
  const start = month < from ? month : from;
  const [m, att, passes] = await Promise.all([
    db.from("crm_members").select("total_visits,first_started_on").eq("id", k.member_id).maybeSingle(),
    db.from("crm_attendance").select("checked_at").eq("member_id", k.member_id).gte("checked_at", new Date(Date.parse(`${start}-01T00:00:00+09:00`)).toISOString()).order("checked_at").limit(2000),
    db.from("crm_passes").select("id").eq("member_id", k.member_id),
  ]);
  for (const r of [m, att, passes]) if (r.error) throw r.error;
  const ids = (passes.data || []).map((p) => p.id);
  const holds = ids.length ? await db.from("crm_holds").select("starts_on,ends_on").in("pass_id", ids).gte("ends_on", `${from}-01`) : { data: [], error: null };
  if (holds.error) throw holds.error;
  const days = [...new Set((att.data || []).map((a) => kstDate(Date.parse(a.checked_at))))].sort();
  // 달마다 온 날 수, 홀딩으로 7일 넘게 쉰 달은 '쉬어감' (꾸준함이 끊긴 걸로 치지 않는다)
  const months = [];
  for (let x = from; x <= thisM; x = monthAdd(x, 1)) {
    const s = `${x}-01`, e = monthEnd(x);
    const rest = (holds.data || []).reduce((t, h) => { const a = h.starts_on > s ? h.starts_on : s, z = h.ends_on < e ? h.ends_on : e; return a <= z ? t + Math.round((Date.parse(z) - Date.parse(a)) / DAY) + 1 : t; }, 0);
    months.push({ month: x, n: days.filter((d) => d.startsWith(x)).length, rest: rest >= 7 });
  }
  // 연속 꾸준한 달: 지난달부터 거꾸로. 이번 달은 이미 8번 넘었으면 더한다.
  let streak = 0;
  for (let i = months.length - 2; i >= 0; i--) { const x = months[i]; if (x.rest && x.n < GOOD_MONTH) continue; if (x.n >= GOOD_MONTH) streak++; else break; }
  const cur = months[months.length - 1];
  const nowStreak = streak + (cur.n >= GOOD_MONTH ? 1 : 0);
  const firstDone = (m.data?.total_visits || 0) >= GOOD_MONTH || days.length >= GOOD_MONTH;
  let level = -1;
  STEPS.forEach((st, i) => { if (st.months === 0 ? firstDone : nowStreak >= st.months) level = i; });
  const next = STEPS[level + 1] || null;
  let need = null;
  if (next) {
    if (next.months === 0) need = { days: Math.max(0, GOOD_MONTH - (m.data?.total_visits || 0)), months: 0 };
    else need = { days: Math.max(0, GOOD_MONTH - cur.n), months: Math.max(1, next.months - streak - (cur.n >= GOOD_MONTH ? 1 : 0)) };
  }
  const monthDays = days.filter((d) => d.startsWith(month));
  // 그 달에 온 시각 (한국 시간 "07:12"). 5분 안에 또 찍힌 건 한 번으로 친다.
  const times: Record<string, string[]> = {};
  let lastT = 0;
  for (const a of att.data || []) {
    const t = Date.parse(a.checked_at), d = kstDate(t);
    if (!d.startsWith(month)) continue;
    if (t - lastT < 5 * 6e4) continue;
    lastT = t;
    (times[d] ||= []).push(new Date(t + 9 * 36e5).toISOString().slice(11, 16));
  }
  const checks = await careDays(k.member_id, month).catch((e) => { console.error("careDays", e); return {}; });
  const prev = months.find((x) => x.month === monthAdd(month, -1));
  // 꾸준한 주: 이번 주부터 거꾸로, 주 2번 이상 온 주가 몇 주 이어졌나
  const weekStart = addDays(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
  let goodWeeks = 0;
  for (let i = 0; i < 52; i++) { const s = addDays(weekStart, -7 * i), e = addDays(s, 6); const n = days.filter((d) => d >= s && d <= e).length; if (n >= 2) goodWeeks++; else if (i > 0) break; }
  if (!known) await log(k.member_id, "history", c, { key_id: k.id });
  return [200, {
    today, month, record_from: RECORD_FROM,
    days: monthDays, times, checks, prev_n: prev ? prev.n : null,
    months, good_weeks: goodWeeks, streak: nowStreak,
    steps: STEPS.map((st, i) => ({ name: st.name, rule: st.rule, gift: st.gift, state: i <= level ? "done" : i === level + 1 ? "next" : "later" })),
    level: level >= 0 ? STEPS[level].name : null, next: next ? next.name : null, need,
  }];
}

// ── 쉬어가기 신청 (7~90일, 한 해 2번). 회원은 신청만, 실제 홀딩은 직원이 990crm에서 ──
const HOLD_MIN = 7, HOLD_MAX = 90, HOLD_PER_YEAR = 2, HOLD_AHEAD = 30;
async function holdState(member_id: string) {
  const today = kstDate(), year = today.slice(0, 4);
  const [m, passes, reqs] = await Promise.all([
    db.from("crm_members").select("id,name,holding,subscriber_id").eq("id", member_id).maybeSingle(),
    db.from("crm_passes").select("id,product_name,category,status").eq("member_id", member_id),
    db.from("member_hold_requests").select("id,kind,starts_on,days,reason,status,created_at,decided_at,note").eq("member_id", member_id).order("created_at", { ascending: false }).limit(10),
  ]);
  for (const r of [m, passes, reqs]) if (r.error) throw r.error;
  if (!m.data) return null;
  const all = passes.data || [];
  const ids = all.map((p) => p.id);
  const holds = ids.length ? await db.from("crm_holds").select("starts_on").in("pass_id", ids).gte("starts_on", `${year}-01-01`).lte("starts_on", `${year}-12-31`) : { data: [], error: null };
  if (holds.error) throw holds.error;
  let sub: any = null;
  if (m.data.subscriber_id) { const s = await db.from("subscribers").select("status,paused_at,pause_from_date").eq("id", m.data.subscriber_id).maybeSingle(); sub = s.data; }
  const subActive = sub && sub.status === "active" && !(sub.paused_at && (!sub.pause_from_date || String(sub.pause_from_date).slice(0, 10) <= today));
  const usable = all.filter((p) => ["사용 중", "예정"].includes(p.status) && !/PT/i.test(p.product_name || "") && p.category !== "PT");
  // 대표님 기준(12/19): 앱 쉬어가기는 월구독 회원만. 기간권 홀딩은 센터에 따로 요청.
  const subPaused = !!sub && (sub.status === "paused" || (sub.status === "active" && !subActive));
  const kind = subActive || subPaused ? "월구독" : null;
  // 올해 쓴 횟수: 990crm 홀딩(시작일 기준 한 번) + 아직 처리 전이거나 승인된 신청 (같은 시작일은 한 번만)
  const used = new Set((holds.data || []).map((h) => h.starts_on));
  (reqs.data || []).filter((r) => ["대기", "승인"].includes(r.status) && String(r.starts_on).startsWith(year)).forEach((r) => used.add(r.starts_on));
  const pending = (reqs.data || []).find((r) => r.status === "대기") || null;
  let why = null;
  if (subPaused || (kind && m.data.holding)) why = "지금 쉬어가는 중이에요";
  else if (!kind) why = usable.length ? "기간권은 홀딩을 센터에 따로 말씀해 주세요. 앱 쉬어가기 신청은 월구독 회원만 할 수 있어요." : "앱 쉬어가기 신청은 월구독 회원만 할 수 있어요.";
  else if (pending) why = "신청한 쉬어가기를 센터에서 확인하고 있어요";
  else if (used.size >= HOLD_PER_YEAR) why = `올해 쉬어가기 ${HOLD_PER_YEAR}번을 다 썼어요. 센터에 말씀해 주세요`;
  return { m: m.data, kind, used: used.size, pending, why, list: reqs.data || [], today };
}

async function holdInfo(_b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const st = await holdState(k.member_id);
  if (!st) return [404, { error: "회원 정보를 찾지 못했어요" }];
  return [200, { kind: st.kind, can: !st.why, why: st.why, used: st.used, per_year: HOLD_PER_YEAR, min: HOLD_MIN, max: HOLD_MAX, first: addDays(st.today, 1), last: addDays(st.today, HOLD_AHEAD), list: st.list.map((r) => ({ id: r.id, kind: r.kind, starts_on: r.starts_on, days: r.days, reason: r.reason, status: r.status, note: r.note })) }];
}

async function holdRequest(b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const st = await holdState(k.member_id);
  if (!st) return [404, { error: "회원 정보를 찾지 못했어요" }];
  if (st.why) return [400, { error: st.why }];
  const days = Math.round(Number(b.days));
  if (!(days >= HOLD_MIN && days <= HOLD_MAX)) return [400, { error: `쉬어가기는 ${HOLD_MIN}일부터 ${HOLD_MAX}일까지예요` }];
  const start = String(b.starts_on || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || start < addDays(st.today, 1) || start > addDays(st.today, HOLD_AHEAD)) return [400, { error: `시작일은 내일부터 ${HOLD_AHEAD}일 안에서 골라 주세요` }];
  const reason = String(b.reason || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_hold_requests").insert({ member_id: k.member_id, kind: st.kind, starts_on: start, days, reason }).select("id").single();
  if (error) throw error;
  const end = addDays(start, days - 1);
  await db.from("crm_events").insert({ member_id: k.member_id, kind: "쉬어가기 신청", body: `회원 앱에서 신청 · ${start.slice(5).replace("-", ".")} ~ ${end.slice(5).replace("-", ".")} (${days}일, ${st.kind})${reason ? ` · ${reason}` : ""}`, staff_name: "회원 앱" });
  await log(k.member_id, "hold_request", c, { key_id: k.id });
  return [200, { ok: true, id: data.id }];
}

async function holdCancel(b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const { data, error } = await db.from("member_hold_requests").update({ status: "취소", decided_at: new Date().toISOString(), decided_by: "회원" }).eq("id", b.id).eq("member_id", k.member_id).eq("status", "대기").select("id");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "이미 센터에서 처리했어요" }];
  await db.from("crm_events").insert({ member_id: k.member_id, kind: "쉬어가기 신청", body: "회원이 쉬어가기 신청을 취소했어요", staff_name: "회원 앱" });
  await log(k.member_id, "hold_cancel", c, { key_id: k.id });
  return [200, { ok: true }];
}

// ── 회원 쪽 요청 ──
async function linkLogin(b: any, c: Ctx) {
  const k = await findKey(String(b.k || ""), "link");
  if (!k) return [401, { error: "링크가 오래됐거나 끊겼어요. 휴대폰 번호로 들어와 주세요." }];
  const d = await makeKey(k.member_id, "device", "link", DEVICE_DAYS);
  await log(k.member_id, "login_link", c, { key_id: d.id });
  return [200, { accounts: [{ ...(await nameOf(k.member_id)), token: d.key }] }];
}

async function sendCode(b: any, c: Ctx) {
  const phone = digits(b.phone);
  if (!isPhone(phone)) return [400, { error: "휴대폰 번호를 다시 확인해 주세요" }];
  const dayAgo = new Date(Date.now() - DAY).toISOString();
  const [byPhone, byIp, recent] = await Promise.all([
    db.from("member_codes").select("id", { count: "exact", head: true }).eq("phone", phone).gte("created_at", dayAgo),
    db.from("member_codes").select("id", { count: "exact", head: true }).eq("ip", c.ip).gte("created_at", dayAgo),
    db.from("member_codes").select("created_at,tries").eq("phone", phone).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if ((byPhone.count || 0) >= SENDS_PER_PHONE || (byIp.count || 0) >= SENDS_PER_IP) return [429, { error: "오늘은 인증 문자를 더 보낼 수 없어요. 센터에 말씀해 주세요." }];
  if (recent.data) {
    const ago = Date.now() - Date.parse(recent.data.created_at);
    if (ago < 30e3) return [429, { error: "잠시 뒤에 다시 눌러 주세요" }];
    if (recent.data.tries >= CODE_TRIES && ago < LOCK_MIN * 6e4) return [429, { error: `${LOCK_MIN}분 뒤에 다시 해 주세요` }];
  }
  // 대표님 결정(12/19): 등록 안 된 번호면 인증번호를 만들지 않고 바로 알려 준다.
  // 시도는 기록해서 하루 보내기 횟수 제한에 그대로 걸리게 한다.
  const { data: ms } = await db.from("crm_members").select("id").in("phone", phoneForms(phone)).limit(1);
  const code = newCode();
  const row = { phone, code_hash: await codeHash(phone, code), ip: c.ip, expires_at: new Date(Date.now() + CODE_MIN * 6e4).toISOString() };
  if (!ms || !ms.length) {
    await db.from("member_codes").insert({ ...row, code_hash: await codeHash(phone, newCode() + "x"), expires_at: new Date().toISOString() });
    return [404, { error: "등록된 번호가 아니에요. 990에 등록한 휴대폰 번호를 다시 확인해 주세요." }];
  }
  const tplCode = (await kakao()).code;
  if (!tplCode) return [503, { error: `${NOT_YET}. 센터에서 링크를 받아 주세요.` }];
  await db.from("member_codes").insert(row);
  await sendKakao(phone, tplCode, { "인증번호": code });
  return [200, { ok: true }];
}

async function verifyCode(b: any, c: Ctx) {
  const phone = digits(b.phone), code = digits(b.code);
  if (!isPhone(phone) || code.length !== 6) return [400, { error: "인증번호 6자리를 넣어 주세요" }];
  const { data: row } = await db.from("member_codes").select("id,code_hash,expires_at,tries,used_at,created_at").eq("phone", phone).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) return [400, { error: "인증번호가 지났어요. 다시 받아 주세요." }];
  if (row.tries >= CODE_TRIES) return [429, { error: `${LOCK_MIN}분 뒤에 다시 해 주세요` }];
  if (row.code_hash !== await codeHash(phone, code)) {
    await db.from("member_codes").update({ tries: row.tries + 1 }).eq("id", row.id);
    const left = CODE_TRIES - row.tries - 1;
    return [400, { error: left > 0 ? `인증번호가 맞지 않아요 (${left}번 남음)` : `${LOCK_MIN}분 뒤에 다시 해 주세요` }];
  }
  await db.from("member_codes").update({ used_at: new Date().toISOString() }).eq("id", row.id);
  // 한 번호에 가족 여러 명이 있을 수 있다 → 모두 열어 주고 화면에서 고르게
  const { data: ms } = await db.from("crm_members").select("id,name,stage").in("phone", phoneForms(phone)).order("created_at");
  if (!ms || !ms.length) return [404, { error: "이 번호로 등록된 회원을 찾지 못했어요. 센터에 말씀해 주세요." }];
  const accounts = [];
  for (const m of ms) {
    const d = await makeKey(m.id, "device", "sms", DEVICE_DAYS);
    await log(m.id, "login_sms", c, { key_id: d.id });
    accounts.push({ id: m.id, name: m.name, token: d.key });
  }
  return [200, { accounts }];
}

async function me(_b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const v = await memberView(k.member_id);
  if (!v) return [404, { error: "회원 정보를 찾지 못했어요" }];
  await log(k.member_id, "open", c, { key_id: k.id });
  return [200, v];
}

// 첫 화면: 내 정보와 출석 기록을 요청 한 번에 (예전엔 me → history 를 차례로 두 번)
async function home(b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const [v, h] = await Promise.all([memberView(k.member_id), history(b, c, k)]);
  if (!v) return [404, { error: "회원 정보를 찾지 못했어요" }];
  await log(k.member_id, "open", c, { key_id: k.id });
  return [200, { ...v, restore: await restoreInfo(k.member_id).catch(() => null), history: h[0] === 200 ? h[1] : null }];
}

async function lockerCode(b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  const no = Number(b.no);
  const { data: a } = await db.from("crm_locker_assignments").select("locker_no,lock_code").eq("member_id", k.member_id).eq("locker_no", no).in("status", ["사용 중", "예정", "홀딩"]).order("starts_on").limit(1).maybeSingle();
  if (!a) return [404, { error: "락커 정보를 찾지 못했어요" }];
  let code = a.lock_code;
  if (!code) { const { data: l } = await db.from("crm_lockers").select("lock_code").eq("number", no).maybeSingle(); code = l?.lock_code || null; }
  await log(k.member_id, "locker_code", c, { key_id: k.id });
  return [200, { no, code: code || null }];
}

async function logout(_b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (k) { await db.from("member_keys").update({ revoked_at: new Date().toISOString() }).eq("id", k.id); await log(k.member_id, "logout", c, { key_id: k.id }); }
  return [200, { ok: true }];
}

// ── 직원 쪽 요청 (990crm 로그인 그대로) ──
async function staffOf(c: Ctx) {
  if (!c.auth) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/crm`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.auth}` }, body: JSON.stringify({ action: "viewMe" }),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => null);
  if (!j || j.view) return null; // 보기 전용 계정은 링크를 만들거나 끊을 수 없다
  return { name: (b: any) => String(b.staff || j.name || "직원").slice(0, 20) };
}

async function staffLink(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data: m } = await db.from("crm_members").select("id,name,phone").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "회원을 찾지 못했어요" }];
  const by = s.name(b);
  // 새 링크를 만들면 예전 링크는 끊는다 (기기 기억은 그대로)
  await db.from("member_keys").update({ revoked_at: new Date().toISOString() }).eq("member_id", m.id).eq("kind", "link").is("revoked_at", null);
  const k = await makeKey(m.id, "link", by, LINK_DAYS);
  const url = `${PAGE}#k=${k.key}`;
  await log(m.id, "link_made", c, { key_id: k.id, by_staff: by });
  if (b.send) {
    const phone = digits(m.phone);
    if (!isPhone(phone)) return [400, { error: "이 회원의 휴대폰 번호가 없어요", url }];
    const tpl = (await kakao()).link;
    if (!tpl) return [503, { error: `${NOT_YET}. 링크를 복사해서 보내 주세요.`, url }];
    await sendKakao(phone, tpl, { "이름": m.name, "열쇠": k.key });
    await log(m.id, "link_sent", c, { key_id: k.id, by_staff: by });
  }
  return [200, { url, sent: !!b.send, expires_in_days: LINK_DAYS }];
}

async function staffRevoke(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data, error } = await db.from("member_keys").update({ revoked_at: new Date().toISOString() }).eq("member_id", b.member_id).is("revoked_at", null).select("id");
  if (error) throw error;
  await log(b.member_id, "revoked", c, { by_staff: s.name(b) });
  return [200, { revoked: (data || []).length }];
}

async function staffLog(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const now = new Date().toISOString();
  const [logs, keys] = await Promise.all([
    db.from("member_access_log").select("action,at,by_staff,ua").eq("member_id", b.member_id).order("at", { ascending: false }).limit(20),
    db.from("member_keys").select("kind,created_at,expires_at,last_used_at,created_by").eq("member_id", b.member_id).is("revoked_at", null).gt("expires_at", now),
  ]);
  if (logs.error) throw logs.error;
  const word: Record<string, string> = { open: "열어 봄", login_link: "링크로 들어옴", login_sms: "문자 인증으로 들어옴", locker_code: "락커 비밀번호 봄", logout: "로그아웃", link_made: "링크 만듦", link_sent: "링크 카톡 보냄", revoked: "모든 연결 끊음", qr_in: "QR로 입장", history: "출석 기록 봄", hold_request: "쉬어가기 신청", hold_cancel: "쉬어가기 신청 취소", hold_ok: "쉬어가기 확인", hold_no: "쉬어가기 거절" };
  return [200, {
    open_links: (keys.data || []).filter((k) => k.kind === "link").length,
    open_devices: (keys.data || []).filter((k) => k.kind === "device").length,
    log: (logs.data || []).map((l) => ({ at: l.at, what: word[l.action] || l.action, by: l.by_staff || null, phone_app: /iPhone|Android/i.test(l.ua || "") })),
  }];
}


// 990crm '오늘' 탭: 처리할 쉬어가기 신청
async function staffHolds(_b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data, error } = await db.from("member_hold_requests").select("id,member_id,kind,starts_on,days,reason,created_at").eq("status", "대기").order("created_at").limit(50);
  if (error) throw error;
  const ids = [...new Set((data || []).map((r) => r.member_id))];
  const ms = ids.length ? await db.from("crm_members").select("id,name,phone").in("id", ids) : { data: [] };
  const by = Object.fromEntries((ms.data || []).map((m: any) => [m.id, m]));
  return [200, { list: (data || []).map((r) => ({ ...r, name: by[r.member_id]?.name || "?", phone: by[r.member_id]?.phone || null })) }];
}
// 직원이 990crm에서 홀딩을 잡은 뒤(이용권) 또는 월구독 쉬어가기를 처리한 뒤 '승인', 아니면 '거절'
async function staffHoldDecide(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const ok = !!b.ok, by = s.name(b), note = String(b.note || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_hold_requests").update({ status: ok ? "승인" : "거절", decided_at: new Date().toISOString(), decided_by: by, note }).eq("id", b.id).eq("status", "대기").select("member_id,starts_on,days");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "이미 처리된 신청이에요" }];
  const r = data[0];
  await db.from("crm_events").insert({ member_id: r.member_id, kind: "쉬어가기 신청", body: ok ? `쉬어가기 신청 확인 (${r.days}일)` : `쉬어가기 신청 거절${note ? ` · ${note}` : ""}`, staff_name: by });
  await log(r.member_id, ok ? "hold_ok" : "hold_no", c, { by_staff: by });
  return [200, { ok: true }];
}

// ── 등록 때 자동 안내 ──
// 신규 등록·재등록(회원권이 새로 들어옴)이면 회원 페이지 안내 카톡을 한 번 보낸다.
// 빼는 것: 부가(락커 등)·체험·무효/환불, 월구독 매달 갱신, 30일 안에 이미 링크를 받은 회원, 번호 없는 회원.
// 켜는 법: member_kakao.link(템플릿 번호), auto=true, auto_from=켠 시각. 켠 뒤 등록한 회원만.
// 보내는 때(대표님 12/19): 아침 6시~밤 11시 30분 사이 등록은 바로(10분 안), 그 밖의 시간 등록은 다음 아침 9시.
const AUTO_BACK = 3;   // 며칠 전 등록까지 챙기나
const AUTO_MAX = 20;   // 한 번에 최대
const OPEN_MIN = 6 * 60, CLOSE_MIN = 23 * 60 + 30; // 한국 시각(분)
// 등록 시각 → 보내도 되는 시각. 문 연 시간 안이면 그대로, 밖이면 다음 아침 9시.
function dueAt(createdIso: string) {
  const t = Date.parse(createdIso);
  const k = new Date(t + 9 * 36e5);
  const min = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (min >= OPEN_MIN && min < CLOSE_MIN) return t;
  const day = k.toISOString().slice(0, 10);
  const d = min < OPEN_MIN ? day : addDays(day, 1);
  return Date.parse(d + "T09:00:00+09:00");
}
async function cronOk(key: unknown) {
  const { data } = await db.from("admin_settings").select("value").eq("key", "cron_secret").maybeSingle();
  const want = data?.value ? String((data.value as any).k || data.value) : "";
  return !!want && typeof key === "string" && sameStr(want, key);
}
// 복귀(대표님 12/19): 월구독 해지 뒤 다시 구독(어드민 복구·홈페이지 재가입), 또는 회원권 끝나고 15일 넘어 다시 등록.
// 복귀 회원은 '복귀 환영' 카톡 하나만(회원 페이지 버튼 포함). 결제 실패 뒤 재결제·쉬어가기 재시작은 아무것도 안 보냄.
const BACK_GAP = 14;   // 끝난 날부터 이 날수보다 더 지나서 등록하면 복귀
const RETURN_BACK = ["어드민 복구", "홈페이지 재가입"];
const RETURN_SKIP = ["결제실패 후 재개", "쉬어가기 후 재시작"];
async function autoTargets(today: string, startFrom: string) {
  const since = addDays(today, -AUTO_BACK);
  // 켠 뒤에 들어온 회원권만 (켜는 날 예전 등록 회원에게 몰아서 늦게 가지 않게)
  const backTo = new Date(Date.parse(since + "T00:00:00+09:00")).toISOString();
  const from = startFrom && startFrom > backTo ? startFrom : backTo;
  const { data: ps, error } = await db.from("crm_passes")
    .select("id,member_id,category,product_name,status,starts_on,registered_on,created_at")
    .gte("created_at", from)
    .gte("registered_on", since).lte("registered_on", today)
    .in("status", ["사용 중", "예정", "홀딩"])
    .not("category", "in", '("부가","체험","이전 상품")');
  if (error) throw error;
  const fresh = (ps || []).filter((p) => !/체험/.test(p.product_name || ""));
  const ids = [...new Set(fresh.map((p) => p.member_id))];
  if (!ids.length) return [];
  const evFrom = new Date(Date.parse(from) - DAY).toISOString();
  const [ms, olds, sent, evs] = await Promise.all([
    db.from("crm_members").select("id,name,phone").in("id", ids),
    db.from("crm_passes").select("id,member_id,category,product_name,ends_on,created_at").in("member_id", ids).not("category", "in", '("부가","체험")'),
    db.from("member_access_log").select("member_id").in("member_id", ids).eq("action", "link_sent").gte("at", new Date(Date.now() - LINK_DAYS * DAY).toISOString()),
    db.from("subscription_events").select("subscriber_id,note,occurred_at").eq("event_type", "return").gte("occurred_at", evFrom),
  ]);
  for (const r of [ms, olds, sent, evs]) if (r.error) throw r.error;
  // 월구독 복구 기록은 구독자 번호로 회원과 잇는다
  const subIds = [...new Set((evs.data || []).map((e) => e.subscriber_id))];
  const subs = subIds.length ? await db.from("subscribers").select("id,phone").in("id", subIds) : { data: [], error: null };
  if (subs.error) throw subs.error;
  const subPhone = new Map((subs.data || []).map((x: any) => [String(x.id), digits(x.phone)]));
  const got = new Set((sent.data || []).map((x) => x.member_id));
  const out: any[] = [];
  for (const m of ms.data || []) {
    if (got.has(m.id) || !isPhone(digits(m.phone))) continue;
    const mine = fresh.filter((p) => p.member_id === m.id);
    const firstAt = mine.map((p) => p.created_at).sort()[0];
    const firstDay = mine.map((p) => p.registered_on || p.starts_on).sort()[0];
    const t0 = Date.parse(firstAt);
    // 새 회원권 앞뒤로 남은 월구독 '다시 시작' 기록
    const ev = (evs.data || []).filter((e) => subPhone.get(String(e.subscriber_id)) === digits(m.phone)
      && Math.abs(Date.parse(e.occurred_at) - t0) < DAY).map((e) => e.note || "");
    if (ev.some((n) => RETURN_SKIP.includes(n)) && !ev.some((n) => RETURN_BACK.includes(n))) continue;
    let kind = "link";
    if (ev.some((n) => RETURN_BACK.includes(n))) kind = "back";
    else {
      const freshIds = new Set(mine.map((p) => p.id));
      const before = (olds.data || []).filter((o) => o.member_id === m.id && !freshIds.has(o.id) && o.created_at < firstAt && !/체험/.test(o.product_name || ""));
      const lastEnd = before.map((o) => o.ends_on).filter(Boolean).sort().pop();
      if (lastEnd) {
        const onlySub = mine.every((p) => p.category === "월구독");
        const firstStart = mine.map((p) => p.starts_on).sort()[0];
        // 월구독만 새로 생겼고, 그 전 월구독이 14일 안에 끝났으면 매달 갱신으로 본다
        const renew = onlySub && before.some((o) => o.category === "월구독" && o.ends_on && o.ends_on >= addDays(firstStart, -14) && o.ends_on < firstStart);
        if (renew) continue;
        if (lastEnd < addDays(firstDay, -BACK_GAP)) kind = "back";
      }
    }
    if (dueAt(firstAt) > Date.now()) continue; // 아직 보낼 때 아님(밤에 등록 → 아침 9시)
    out.push({ ...m, kind });
  }
  return out.slice(0, AUTO_MAX);
}
async function cron(b: any, c: Ctx) {
  if (!(await cronOk(b.key))) return [401, { error: "unauthorized" }];
  if (b.job !== "tick") return [400, { error: "알 수 없는 작업" }];
  const cfg = await kakao();
  if (!cfg.auto || !cfg.link || !cfg.auto_from) return [200, { skipped: "꺼짐" }];
  if (!seoul()) return [200, { skipped: "서울 서버 아님" }];
  const k = new Date(Date.now() + 9 * 36e5);
  const nowMin = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (nowMin < OPEN_MIN || nowMin >= CLOSE_MIN + 15) return [200, { skipped: "보내는 시간 아님" }];
  const list = await autoTargets(kstDate(), new Date(cfg.auto_from).toISOString());
  let sent = 0; const fail: string[] = [];
  for (const m of list) {
    try {
      await db.from("member_keys").update({ revoked_at: new Date().toISOString() }).eq("member_id", m.id).eq("kind", "link").is("revoked_at", null);
      const k = await makeKey(m.id, "link", "자동", LINK_DAYS);
      const tpl = m.kind === "back" && cfg.back ? cfg.back : cfg.link; // 복귀 템플릿 승인 전이면 회원 페이지 안내로
      await sendKakao(digits(m.phone), tpl, { "이름": m.name, "열쇠": k.key });
      await log(m.id, "link_sent", c, { key_id: k.id, by_staff: m.kind === "back" ? "자동(복귀)" : "자동(등록)" });
      sent++;
    } catch (e) { console.error("member auto", m.id, e); fail.push(m.id); }
  }
  return [200, { checked: list.length, sent, fail: fail.length }];
}

// ════════ 스탠다드 케어 (첫 달 4주 온보딩 + 월간 운동체크) ════════
// 대표님 결정(12/20): 월구독 스탠다드 회원만. 예약 없이 오시는 날 그날 있는 코치가 20분 챙긴다(원하는 코치가 있으면 그 코치).
// 직원은 990crm '오늘' 탭에서 적고(아래 staffCare*), 회원은 회원 앱에서 보기만 한다. 결제 서버는 부르지 않는다.
const CARE_PLAN = "스탠다드";
const CARE_WEEKS = [
  { n: 1, short: "내 몸 알기", title: "내 몸을 알아가는 시간", todo: ["인바디로 지금 몸 상태 확인", "헬스장 이용 가이드", "첫 운동 루틴 정하기", "편하게 시작할 방향 잡기"] },
  { n: 2, short: "제대로 배우기", title: "제대로 배우는 시간", todo: ["기본 운동 자세 익히기", "루틴에 맞춰 같이 연습", "궁금한 점 바로 풀기"] },
  { n: 3, short: "나에게 맞게 조정", title: "나에게 맞게 조정하는 시간", todo: ["운동 수행도 체크·피드백", "무게·횟수·세트 맞추기", "더 편한 방법 찾기"] },
  { n: 4, short: "습관으로 이어가기", title: "습관으로 이어가는 시간", todo: ["지금까지의 변화 같이 확인", "다음 달 목표와 루틴 정하기", "꾸준히 이어가게 응원"] },
];
const CARE_MONTH_TODO = ["인바디 측정·변화 체크", "자세 점검·운동 수행도 확인", "루틴 조정·다음 달 목표 정하기"];
const CARE_DAYS = 30; // 온보딩은 시작 후 한 달 안에 (못 한 주는 다음에 와서 이어서 한다)
const clip = (s: unknown, n: number) => { const t = String(s ?? "").trim(); return t ? t.slice(0, n) : null; };

// 스탠다드 구독 회원인지 + 온보딩 시작일
function careSub(s: any, today: string) {
  if (!s || s.plan !== CARE_PLAN) return null;
  const paused = s.status === "paused" || (s.status === "active" && s.paused_at && (!s.pause_from_date || String(s.pause_from_date).slice(0, 10) <= today));
  if (s.status !== "active" && s.status !== "paused") return null;
  const start = s.start_date ? String(s.start_date).slice(0, 10) : kstDate(Date.parse(s.created_at));
  return { start, paused };
}
// 한 회원의 케어 상태: 지금 할 일(주차 또는 이번 달 체크)
function careState(start: string, checks: any[], today: string) {
  const ob = (n: number) => checks.find((c) => c.kind === "온보딩" && c.week === n);
  const weeks = CARE_WEEKS.map((w) => ({ n: w.n, title: w.title, from: addDays(start, 7 * (w.n - 1)), done: ob(w.n)?.done_on || null }));
  const nextW = weeks.find((w) => !w.done) || null;
  const thisM = today.slice(0, 7);
  const w4 = ob(4);
  const monthly = !nextW;
  // 4주차를 끝낸 다음 달부터 매달 한 번
  const monthDue = monthly && w4 && String(w4.done_on).slice(0, 7) < thisM && !checks.some((c) => c.kind === "월간" && c.month === thisM);
  return { weeks, nextW, monthly, monthDue, until: addDays(start, CARE_DAYS - 1) };
}
async function careLoad(member_id: string) {
  const [ck, rt, pf] = await Promise.all([
    db.from("care_checks").select("id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,created_at").eq("member_id", member_id).order("done_on").order("created_at"),
    db.from("care_routines").select("days,coach,made_on").eq("member_id", member_id).maybeSingle(),
    db.from("care_prefs").select("coach").eq("member_id", member_id).maybeSingle(),
  ]);
  for (const r of [ck, rt, pf]) if (r.error) throw r.error;
  return { checks: ck.data || [], routine: rt.data || null, pref: pf.data?.coach || null };
}
const careLabel = (c: any) => c.kind === "월간" ? `${+String(c.month).slice(5)}월 운동체크` : `온보딩 ${c.week}주차 · ${CARE_WEEKS[c.week - 1].short}`;
const bodyOf = (b: any) => b && (b.w || b.m || b.f) ? b : null;

// 회원 앱 첫 화면에 붙는 것 (스탠다드가 아니고 기록도 없으면 null)
async function careView(member_id: string, subRow: any, today: string) {
  const cs = careSub(subRow, today);
  const L = await careLoad(member_id);
  if (!cs && !L.checks.length) return null;
  const st = cs ? careState(cs.start, L.checks, today) : null;
  const desc = [...L.checks].reverse();
  const last = desc.find((c) => c.comment);
  const goalC = desc.find((c) => c.goal);
  const thisM = today.slice(0, 7);
  const mc = L.checks.filter((c) => c.kind === "월간").pop() || null;
  const withBody = desc.filter((c) => bodyOf(c.body));
  const diff = (k: string) => { const a = withBody[0]?.body?.[k], b = withBody[1]?.body?.[k]; return a == null ? null : { v: +a, diff: b == null ? null : Math.round((+a - +b) * 10) / 10 }; };
  return {
    stage: st && !st.monthly ? "onboarding" : "monthly",
    active: !!cs, paused: !!cs?.paused,
    coach: L.pref,
    weeks: st ? st.weeks : [], until: st ? st.until : null,
    month_due: !!st?.monthDue,
    last: last ? { day: last.done_on, coach: last.coach, comment: last.comment, label: careLabel(last) } : null,
    goal: goalC ? { text: goalC.goal, day: goalC.done_on, label: careLabel(goalC) } : null,
    month: mc ? { month: mc.month, day: mc.done_on, coach: mc.coach, posture: mc.posture, workout: mc.workout, goal: mc.goal, this: mc.month === thisM } : null,
    body: withBody.length ? { day: withBody[0].done_on, w: diff("w"), m: diff("m"), f: diff("f") } : null,
    next_month: monthAdd(thisM, 1),
    routine: L.routine && Array.isArray(L.routine.days) && L.routine.days.length ? { made: L.routine.made_on, coach: L.routine.coach, days: L.routine.days } : null,
    history: desc.slice(0, 20).map((c) => ({ label: careLabel(c), day: c.done_on, coach: c.coach, comment: c.comment })),
  };
}
// 출석 달력: 그 달 코치 체크한 날
async function careDays(member_id: string, month: string) {
  const { data, error } = await db.from("care_checks").select("kind,week,month,done_on,coach,comment").eq("member_id", member_id).gte("done_on", `${month}-01`).lte("done_on", monthEnd(month));
  if (error) throw error;
  const out: Record<string, any> = {};
  for (const c of data || []) out[c.done_on] = { label: careLabel(c), coach: c.coach, comment: c.comment };
  return out;
}

// ── 직원 쪽 (990crm 로그인 그대로) ──
// 목록은 보기 전용 계정도 본다. 적기·지우기는 고칠 수 있는 계정만.
async function staffSee(c: Ctx) {
  if (!c.auth) return null;
  const r = await fetch(`${env("SUPABASE_URL")}/functions/v1/crm`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.auth}` }, body: JSON.stringify({ action: "viewMe" }) }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = await r.json().catch(() => null);
  return j ? { view: !!j.view } : null;
}
const COACH_RE = /트레이너|코치|대표|연습생|매니저/;
async function coaches() {
  const { data } = await db.from("crm_staff").select("name,role").eq("active", true).order("created_at");
  const all = (data || []).filter((s: any) => s.name);
  const co = all.filter((s: any) => COACH_RE.test(s.role || ""));
  return (co.length ? co : all).map((s: any) => ({ name: s.name, role: s.role || "" }));
}

// '오늘' 탭: 스탠다드 케어 할 일
async function staffCareList(_b: any, c: Ctx) {
  const s = await staffSee(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const today = kstDate();
  const subs = await db.from("subscribers").select("id,plan,status,start_date,created_at,paused_at,pause_from_date").eq("plan", CARE_PLAN).in("status", ["active", "paused"]);
  if (subs.error) throw subs.error;
  const sids = (subs.data || []).map((x: any) => x.id);
  const ms = sids.length ? await db.from("crm_members").select("id,name,phone,subscriber_id").in("subscriber_id", sids) : { data: [], error: null };
  if (ms.error) throw ms.error;
  const mids = (ms.data || []).map((m: any) => m.id);
  const dayStart = new Date(Date.parse(today + "T00:00:00+09:00")).toISOString();
  const [ck, pf, at, done] = await Promise.all([
    mids.length ? db.from("care_checks").select("member_id,kind,week,month,done_on").in("member_id", mids) : { data: [], error: null },
    mids.length ? db.from("care_prefs").select("member_id,coach").in("member_id", mids) : { data: [], error: null },
    mids.length ? db.from("crm_attendance").select("member_id,checked_at").in("member_id", mids).gte("checked_at", dayStart).order("checked_at") : { data: [], error: null },
    db.from("care_checks").select("id,member_id,kind,week,month,coach,staff,created_at").gte("created_at", dayStart).order("created_at"),
  ]);
  for (const r of [ck, pf, at, done] as any[]) if (r.error) throw r.error;
  const subBy = Object.fromEntries((subs.data || []).map((x: any) => [x.id, x]));
  const prefBy = Object.fromEntries((pf.data || []).map((x: any) => [x.member_id, x.coach]));
  const inBy: Record<string, string> = {};
  for (const a of at.data || []) inBy[a.member_id] = new Date(Date.parse(a.checked_at) + 9 * 36e5).toISOString().slice(11, 16);
  const items: any[] = [];
  for (const m of ms.data || []) {
    const cs = careSub(subBy[m.subscriber_id], today);
    if (!cs || cs.paused) continue;
    const st = careState(cs.start, (ck.data || []).filter((x: any) => x.member_id === m.id), today);
    let it: any = null;
    if (st.nextW && st.nextW.from <= today) {
      const late = Math.round((Date.parse(today) - Date.parse(st.nextW.from)) / DAY) - 6;
      it = { kind: "온보딩", week: st.nextW.n, title: `온보딩 ${st.nextW.n}주차 · ${CARE_WEEKS[st.nextW.n - 1].short}`, from: st.nextW.from, to: addDays(st.nextW.from, 6), until: st.until, late: late > 0 ? late : 0, bar: st.nextW.n - 1 };
    } else if (st.monthDue) {
      const left = Math.round((Date.parse(monthEnd(today.slice(0, 7))) - Date.parse(today)) / DAY);
      it = { kind: "월간", month: today.slice(0, 7), title: `${+today.slice(5, 7)}월 운동체크`, left, late: 0 };
    }
    if (!it) continue;
    items.push({ ...it, member_id: m.id, name: m.name, phone: m.phone, coach: prefBy[m.id] || null, in_gym: inBy[m.id] || null });
  }
  // 센터에 계신 분 먼저, 그다음 밀린 날 많은 순, 이번 달 체크는 남은 날 적은 순
  items.sort((a, b) => (b.in_gym ? 1 : 0) - (a.in_gym ? 1 : 0) || b.late - a.late || (a.left ?? 99) - (b.left ?? 99));
  const nameBy = Object.fromEntries((ms.data || []).map((m: any) => [m.id, m.name]));
  const doneMs = [...new Set((done.data || []).map((d: any) => d.member_id).filter((id: string) => !nameBy[id]))];
  if (doneMs.length) { const x = await db.from("crm_members").select("id,name").in("id", doneMs); for (const m of x.data || []) nameBy[m.id] = m.name; }
  return [200, {
    today, view: s.view, items,
    done: (done.data || []).map((d: any) => ({ id: d.id, member_id: d.member_id, name: nameBy[d.member_id] || "?", title: careLabel(d), coach: d.coach, at: new Date(Date.parse(d.created_at) + 9 * 36e5).toISOString().slice(11, 16) })),
  }];
}

// 기록 창 열 때: 이번 주차 할 일 목록, 지난 기록, 루틴표, 코치 명단
async function staffCareGet(b: any, c: Ctx) {
  const s = await staffSee(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data: m } = await db.from("crm_members").select("id,name,subscriber_id").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "회원을 찾지 못했어요" }];
  const L = await careLoad(m.id);
  const desc = [...L.checks].reverse();
  // 지난 기록 고치기: 그 기록 내용을 그대로 채워서 연다 (노션에서 옮긴 기록도)
  let edit: any = null;
  if (b.id) {
    const e = await db.from("care_checks").select("id,member_id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,edited_by,edited_at").eq("id", b.id).maybeSingle();
    if (e.error) throw e.error;
    if (!e.data || e.data.member_id !== m.id) return [404, { error: "기록을 찾지 못했어요" }];
    edit = e.data; b.kind = edit.kind; b.week = edit.week; b.month = edit.month;
  }
  const kind = b.kind === "월간" ? "월간" : "온보딩", week = Number(b.week) || null;
  const lastBody = desc.find((x) => bodyOf(x.body));
  return [200, {
    name: m.name, kind, week,
    title: kind === "월간" ? `${+String(b.month || kstDate()).slice(5, 7)}월 운동체크` : `온보딩 ${week}주차`,
    sub: kind === "월간" ? "월 1회 20분" : `${CARE_WEEKS[(week || 1) - 1].title} · 20분`,
    todo: kind === "월간" ? CARE_MONTH_TODO : CARE_WEEKS[(week || 1) - 1].todo,
    // 어떤 칸을 보여 줄지: 1주차·4주차·월간 = 인바디, 1·3·4주차·월간 = 루틴표, 4주차·월간 = 목표, 월간 = 자세·운동
    fields: { body: kind === "월간" || week === 1 || week === 4 || !!bodyOf(edit?.body), routine: !edit && (kind === "월간" || [1, 3, 4].includes(week || 0)), goal: kind === "월간" || week === 4 || !!edit?.goal, posture: kind === "월간" || !!edit?.posture, workout: kind === "월간" || !!edit?.workout },
    edit: edit ? { id: edit.id, done_on: edit.done_on, coach: edit.coach, todo: Array.isArray(edit.todo) ? edit.todo : [], comment: edit.comment, body: bodyOf(edit.body), posture: edit.posture, workout: edit.workout, goal: edit.goal, edited_by: edit.edited_by, edited_at: edit.edited_at } : null,
    last: desc[0] ? { label: careLabel(desc[0]), day: desc[0].done_on, coach: desc[0].coach } : null,
    last_body: lastBody ? { day: lastBody.done_on, ...lastBody.body } : null,
    routine: L.routine?.days || [],
    pref: L.pref, coaches: await coaches(),
    today: kstDate(), min_day: addDays(kstDate(), -365),
  }];
}

const num = (v: unknown) => { const n = Math.round(Number(v) * 10) / 10; return v === "" || v == null || !isFinite(n) || n <= 0 || n > 300 ? null : n; };
async function staffCareSave(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data: m } = await db.from("crm_members").select("id,name").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "회원을 찾지 못했어요" }];
  const kind = b.kind === "월간" ? "월간" : "온보딩";
  const week = kind === "온보딩" ? Math.round(Number(b.week)) : null;
  if (kind === "온보딩" && !(week! >= 1 && week! <= 4)) return [400, { error: "주차가 맞지 않아요" }];
  // 한 날: 기본 오늘, 지난 날짜만 (1년 안). 예전에 한 걸 채워 넣을 때 쓴다 (대표님 12/20)
  const today = kstDate();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.done_on || "")) ? String(b.done_on) : today;
  if (day > today) return [400, { error: "앞날짜는 고를 수 없어요" }];
  if (day < addDays(today, -365)) return [400, { error: "1년 안의 날짜만 고를 수 있어요" }];
  const month = kind === "월간" ? day.slice(0, 7) : null;
  const coach = clip(b.coach, 20);
  if (!coach) return [400, { error: "체크한 코치를 골라 주세요" }];
  let old: any = null;
  if (b.id) {
    const o = await db.from("care_checks").select("id,member_id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,edited_by,edited_at").eq("id", b.id).maybeSingle();
    if (o.error) throw o.error;
    if (!o.data || o.data.member_id !== m.id || o.data.kind !== kind || (kind === "온보딩" && o.data.week !== week)) return [404, { error: "기록을 찾지 못했어요" }];
    old = o.data;
  }
  // 고칠 때는 원래 적힌 코치(퇴사한 분 포함)는 그대로 둘 수 있다
  if (!(old && old.coach === coach)) {
    const ok = await db.from("crm_staff").select("id").eq("name", coach).eq("active", true).maybeSingle();
    if (!ok.data) return [400, { error: "직원 명단에 없는 이름이에요" }];
  }
  const bd = b.body || {};
  const body = { w: num(bd.w), m: num(bd.m), f: num(bd.f) };
  const todo = (Array.isArray(b.todo) ? b.todo : []).map((t: unknown) => clip(t, 60)).filter(Boolean).slice(0, 10);
  const row = {
    member_id: m.id, kind, week, month, done_on: day, coach, todo,
    comment: clip(b.comment, 300), body: bodyOf(body), posture: clip(b.posture, 300), workout: clip(b.workout, 500), goal: clip(b.goal, 60), staff: s.name(b),
  };
  let w: any;
  if (old) {
    // 다른 달로 옮겼는데 그 달 체크가 이미 있으면 막는다
    if (kind === "월간" && month !== old.month) { const dup = await db.from("care_checks").select("id").eq("member_id", m.id).eq("kind", "월간").eq("month", month).maybeSingle(); if (dup.data) return [400, { error: `${+String(month).slice(5)}월 체크가 이미 있어요` }]; }
    const { staff: _s, ...upd } = row as any; // 처음 적은 사람은 그대로, 고친 사람·때를 따로 남긴다
    // 고치기 바로 전 내용 하나를 보관 (화면엔 안 보임, 잘못 고쳤을 때 되살리기용)
    const { id: _i, member_id: _m, ...before } = old;
    w = await db.from("care_checks").update({ ...upd, edited_by: s.name(b), edited_at: new Date().toISOString(), prev: before }).eq("id", old.id).select("id").single();
  } else {
    const prev = await db.from("care_checks").select("id").eq("member_id", m.id).eq("kind", kind).eq(kind === "월간" ? "month" : "week", kind === "월간" ? month : week).maybeSingle();
    w = prev.data ? await db.from("care_checks").update(row).eq("id", prev.data.id).select("id").single() : await db.from("care_checks").insert(row).select("id").single();
  }
  if (w.error) throw w.error;
  // 루틴표: 보냈을 때만 고친다 (운동 이름 있는 줄만)
  if (Array.isArray(b.routine)) {
    const days = b.routine.slice(0, 6).map((d: any) => ({ name: clip(d?.name, 20) || "루틴", items: (Array.isArray(d?.items) ? d.items : []).slice(0, 15).map((x: any) => ({ ex: clip(x?.ex, 30), set: clip(x?.set, 30) || "", tip: clip(x?.tip, 60) || "" })).filter((x: any) => x.ex) })).filter((d: any) => d.items.length);
    if (days.length) { const r = await db.from("care_routines").upsert({ member_id: m.id, days, coach, made_on: day, updated_at: new Date().toISOString() }); if (r.error) throw r.error; }
  }
  if (b.pref !== undefined) await db.from("care_prefs").upsert({ member_id: m.id, coach: clip(b.pref, 20), updated_by: s.name(b), updated_at: new Date().toISOString() });
  await db.from("crm_events").insert({ member_id: m.id, kind: "스탠다드 케어", body: `${careLabel(row)}${old ? " 기록 고침" : ""} · ${coach} 코치${row.goal ? ` · 목표: ${row.goal}` : ""}${row.comment ? ` · ${row.comment}` : ""}`.slice(0, 500), staff_name: s.name(b) });
  return [200, { ok: true, id: w.data.id }];
}
// 같은 날 적은 것만 지울 수 있다 (잘못 눌렀을 때)
async function staffCareUndo(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const dayStart = new Date(Date.parse(kstDate() + "T00:00:00+09:00")).toISOString();
  const { data, error } = await db.from("care_checks").delete().eq("id", b.id).gte("created_at", dayStart).select("member_id,kind,week,month");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "오늘 적은 기록만 되돌릴 수 있어요" }];
  await db.from("crm_events").insert({ member_id: data[0].member_id, kind: "스탠다드 케어", body: `${careLabel(data[0])} 기록을 되돌렸어요`, staff_name: s.name(b) });
  return [200, { ok: true }];
}

// 990crm 회원 창 '스탠다드 케어' 칸: 회원 앱 케어 화면과 같은 내용 + 체크 하나하나의 자세한 기록 (직원만, 990crm 로그인)
// care-block.ts 의 careSub·careState·careLoad·careView·careLabel·bodyOf·staffSee 를 그대로 쓴다. ACTIONS 에 staffCareView 추가.
async function staffCareView(b: any, c: Ctx) {
  const s = await staffSee(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data: m } = await db.from("crm_members").select("id,name,subscriber_id").eq("id", b.member_id).maybeSingle();
  if (!m) return [404, { error: "회원을 찾지 못했어요" }];
  const sub = m.subscriber_id ? (await db.from("subscribers").select("id,plan,status,start_date,created_at,paused_at,pause_from_date").eq("id", m.subscriber_id).maybeSingle()).data : null;
  const today = kstDate();
  const v = await careView(m.id, sub, today);
  if (!v) return [200, { care: null }]; // 스탠다드도 아니고 기록도 없으면 칸을 안 그린다
  const { data: rows, error } = await db.from("care_checks").select("id,kind,week,month,done_on,coach,todo,comment,body,posture,workout,goal,staff,created_at,edited_by,edited_at").eq("member_id", m.id).order("done_on", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw error;
  const cs = careSub(sub, today);
  const st = cs ? careState(cs.start, rows || [], today) : null;
  let due: any = null; // 지금 할 차례 (오늘 탭과 같은 기준)
  if (cs && !cs.paused && st) {
    if (st.nextW && st.nextW.from <= today) due = { kind: "온보딩", week: st.nextW.n, title: `온보딩 ${st.nextW.n}주차 · ${CARE_WEEKS[st.nextW.n - 1].short}`, from: st.nextW.from, to: addDays(st.nextW.from, 6), until: st.until };
    else if (st.monthDue) due = { kind: "월간", month: today.slice(0, 7), title: `${+today.slice(5, 7)}월 운동체크` };
  }
  // 시작 전이거나 다음 주차가 아직이면: 언제부터인지 (예: 1주차 · 12.26부터)
  const upcoming = cs && !cs.paused && st && !due && st.nextW && st.nextW.from > today ? { week: st.nextW.n, from: st.nextW.from } : null;
  const doneWeeks = (rows || []).filter((x: any) => x.kind === "온보딩").length;
  return [200, { view: s.view, today, care: { ...v, due, upcoming, done_weeks: doneWeeks, checks: (rows || []).map((x: any) => ({
    id: x.id, label: careLabel(x), kind: x.kind, week: x.week, month: x.month, day: x.done_on, coach: x.coach, comment: x.comment,
    todo: Array.isArray(x.todo) ? x.todo : [], body: bodyOf(x.body), posture: x.posture, workout: x.workout, goal: x.goal, from_notion: x.staff === "노션 옮김", edited_by: x.edited_by || null, edited_at: x.edited_at || null,
  })) } }];
}


// ── 해지한 월구독 '예전 카드로 복구 요청' (대표님 12/21) ──
// 회원은 요청만 하고, 직원이 구독 관리 페이지(admin.html)에서 지금처럼 '복구'를 누른다(예전 카드로 바로 한 달 결제). 결제 서버는 부르지 않는다.
async function restoreInfo(member_id: string) {
  const { data } = await db.from("member_restore_requests").select("status,note,created_at,decided_at,plan,addons").eq("member_id", member_id).order("created_at", { ascending: false }).limit(1);
  const r = (data || [])[0];
  if (!r) return null;
  if (r.status === "대기") return { status: "대기", at: r.created_at, plan: r.plan, addons: r.addons || [] };
  // 처리된 건 14일 동안만 보여 준다
  if (r.decided_at && Date.now() - Date.parse(r.decided_at) < 14 * 864e5 && r.status === "안 됨") return { status: "안 됨", note: r.note, at: r.decided_at };
  return null;
}
const RESTORE_ADDONS = { "베이직": ["locker", "wear"], "스탠다드": ["locker"], "프리미엄": ["locker"] };
async function restoreRequest(b: any, c: Ctx) {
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
async function restoreCancel(_b: any, c: Ctx) {
  const k = await findKey(c.auth, "device");
  if (!k) return [401, { error: "다시 들어와 주세요" }];
  await db.from("member_restore_requests").update({ status: "취소", decided_at: new Date().toISOString(), decided_by: "회원" }).eq("member_id", k.member_id).eq("status", "대기");
  return [200, { ok: true }];
}
// 990crm '오늘' 탭: 처리할 복구 요청
async function staffRestores(_b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const { data, error } = await db.from("member_restore_requests").select("id,member_id,subscriber_id,plan,addons,created_at").eq("status", "대기").order("created_at").limit(50);
  if (error) throw error;
  const ids = [...new Set((data || []).map((r: any) => r.member_id))];
  const sids = [...new Set((data || []).map((r: any) => r.subscriber_id).filter(Boolean))];
  const ms = ids.length ? await db.from("crm_members").select("id,name,phone").in("id", ids) : { data: [] as any[] };
  const ss = sids.length ? await db.from("subscribers").select("id,status,plan,addons").in("id", sids) : { data: [] as any[] };
  const by: Record<string, any> = Object.fromEntries((ms.data || []).map((m: any) => [m.id, m]));
  const st: Record<string, any> = Object.fromEntries((ss.data || []).map((x) => [x.id, x]));
  return [200, { list: (data || []).map((r: any) => ({ ...r, name: by[r.member_id]?.name || "?", phone: by[r.member_id]?.phone || null, sub_status: st[r.subscriber_id]?.status || null, sub_plan: st[r.subscriber_id]?.plan || null, sub_addons: st[r.subscriber_id]?.addons || [] })) }];
}
// 직원이 구독 관리에서 복구한 뒤 '완료', 카드가 안 되거나 못 하면 '안 됨'(이유는 회원 앱에 보임)
async function staffRestoreDecide(b: any, c: Ctx) {
  const s = await staffOf(c); if (!s) return [401, { error: "990crm 로그인이 필요해요" }];
  const ok = !!b.ok, by = s.name(b), note = String(b.note || "").trim().slice(0, 100) || null;
  const { data, error } = await db.from("member_restore_requests").update({ status: ok ? "완료" : "안 됨", decided_at: new Date().toISOString(), decided_by: by, note }).eq("id", b.id).eq("status", "대기").select("member_id");
  if (error) throw error;
  if (!data || !data.length) return [400, { error: "이미 처리된 요청이에요" }];
  await db.from("crm_events").insert({ member_id: data[0].member_id, kind: "복구 요청", body: ok ? "예전 카드로 월구독 복구 완료" : `복구 요청 처리 안 됨${note ? ` · ${note}` : ""}`, staff_name: by });
  await log(data[0].member_id, ok ? "restore_ok" : "restore_no", c, { by_staff: by });
  return [200, { ok: true }];
}

// ── 결제 실패 회원 '새 카드 등록하기' (대표님 12/25) ──
// 결제 앞뒤로 지금 구독 상태만 알려 준다. 결제 서버는 부르지 않는다.
// 쉬어가기 끝나는 날 결제가 실패했던 분은 쉬어가기 표시(paused_at)가 남아 새 카드로 결제해도 '쉬어가기'로 보인다 → 결제된 뒤 그 표시만 지운다.
async function cardCheck(_b: any, c: Ctx) {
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

const ACTIONS: Record<string, (b: any, c: Ctx) => Promise<any[]>> = {
  restoreRequest, restoreCancel, staffRestores, staffRestoreDecide, cardCheck,
  linkLogin, sendCode, verifyCode, me, lockerCode, logout, staffLink, staffRevoke, staffLog,
  home, qr, qrFind, history, holdInfo, holdRequest, holdCancel, staffHolds, staffHoldDecide, cron,
  staffCareList, staffCareGet, staffCareSave, staffCareUndo, staffCareView,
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
    "Content-Type": "application/json; charset=utf-8",
  });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST만 받아요" }), { status: 405, headers: h });
  let b: any = {};
  try { b = await req.json(); } catch { /* 빈 요청 */ }
  const fn = ACTIONS[b.action];
  if (!fn) return new Response(JSON.stringify({ error: "알 수 없는 요청" }), { status: 400, headers: h });
  const a = req.headers.get("authorization") || "";
  const c: Ctx = {
    ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?",
    ua: req.headers.get("user-agent") || "",
    // 회원 화면은 열쇠를 본문(_t)에 담아 보낸다: 그래야 브라우저가 매번 사전 확인 요청을 안 보낸다
    auth: a.startsWith("Bearer ") ? a.slice(7) : typeof b._t === "string" && b._t ? b._t : null,
  };
  try {
    const [status, body] = await fn(b, c);
    return new Response(JSON.stringify(body), { status, headers: h });
  } catch (e) {
    console.error("member", b.action, e);
    return new Response(JSON.stringify({ error: "잠시 뒤에 다시 해 주세요" }), { status: 500, headers: h });
  }
});
