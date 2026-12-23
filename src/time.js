// Time zone aware helpers and a small cron matcher. No dependencies.
const fmtCache = new Map();
function formatter(tz) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short',
  }));
  return fmtCache.get(tz);
}
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function parts(date, tz) {
  const o = {};
  for (const p of formatter(tz).formatToParts(date)) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, dow: DOW[o.weekday], wd: o.weekday };
}
const p2 = n => String(n).padStart(2, '0');
export function fmt(date, tz) {
  if (!date) return '';
  const p = parts(new Date(date), tz);
  return `${p.wd} ${p.y}-${p2(p.mo)}-${p2(p.d)} ${p2(p.h)}:${p2(p.mi)}`;
}
export function validTz(tz) { try { formatter(tz); return true; } catch { return false; } }

export function localToUtc(y, mo, d, h, mi, tz) {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(new Date(t), tz);
    const diff = want - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    if (!diff) break;
    t += diff;
  }
  return new Date(t);
}

// Accepts: ISO with offset, local "YYYY-MM-DD[ T]HH:MM", "YYYY-MM-DD" (09:00),
// "HH:MM" (next occurrence), "tomorrow [HH:MM]", "today HH:MM", "+2h" / "in 30m" / "in 3 days".
export function parseTime(str, tz, now = new Date()) {
  const s = String(str).trim();
  let m;
  const bad = () => { throw new Error(`can't understand time "${str}" (try "2026-01-31 15:00", "tomorrow 9:00", "in 2h")`); };
  const make = (y, mo, d, h, mi) => {
    if (h > 23 || mi > 59) bad();
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) bad();
    return localToUtc(y, mo, d, h, mi, tz);
  };
  if ((m = /^(?:\+|in\s+)(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hours?|d|days?|w|weeks?)$/i.exec(s))) {
    const mult = { m: 1, h: 60, d: 1440, w: 10080 }[m[2][0].toLowerCase()];
    return new Date(now.getTime() + m[1] * mult * 60_000);
  }
  if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)$/i.test(s)) {
    const d = new Date(s.replace(' ', 'T').replace(/\s/g, ''));
    return Number.isNaN(+d) ? bad() : d;
  }
  if ((m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d{1,2}):(\d\d)(?::\d\d(?:\.\d+)?)?)?$/.exec(s)))
    return make(+m[1], +m[2], +m[3], m[4] === undefined ? 9 : +m[4], +(m[5] ?? 0));
  if ((m = /^(?:(today|tomorrow)\s*)?(?:(\d{1,2}):(\d\d))?$/i.exec(s)) && (m[1] || m[2])) {
    const day = m[1]?.toLowerCase();
    if (day === 'today' && !m[2]) bad();
    const p = parts(now, tz), h = +(m[2] ?? 9), mi = +(m[3] ?? 0);
    const on = add => { const d = new Date(Date.UTC(p.y, p.mo - 1, p.d + add)); return make(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, mi); };
    if (day) return on(day === 'tomorrow' ? 1 : 0);
    const t = on(0);
    return t > now ? t : on(1);
  }
  return bad();
}

const hm = s => { const m = /^(\d{1,2}):(\d\d)$/.exec(s); if (!m) throw new Error(`bad HH:MM "${s}"`); return m[1] * 60 + +m[2]; };
export function inQuietHours(date, { from, to }, tz) {
  if (!from || !to || from === to) return false;
  const p = parts(date, tz), t = p.h * 60 + p.mi, a = hm(from), b = hm(to);
  return a < b ? t >= a && t < b : t >= a || t < b;
}

const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
export function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`bad cron "${expr}": need 5 fields (min hour day month weekday)`);
  const sets = f.map((field, i) => {
    const [lo, hi] = FIELDS[i], set = new Set();
    for (const part of field.split(',')) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
      if (!m) throw new Error(`bad cron field "${part}" in "${expr}"`);
      const step = +(m[4] ?? 1);
      const a = m[1] === '*' ? lo : +m[2];
      const b = m[1] === '*' ? hi : m[3] !== undefined ? +m[3] : m[4] ? hi : a;
      if (a < lo || b > hi || a > b || !step) throw new Error(`cron field "${part}" out of range in "${expr}"`);
      for (let v = a; v <= b; v += step) set.add(i === 4 ? v % 7 : v);
    }
    return set;
  });
  return { sets, domStar: f[2] === '*', dowStar: f[4] === '*' };
}

export function cronNext(expr, after, tz) {
  const { sets: [mi, h, dom, mo, dow], domStar, dowStar } = parseCron(expr);
  let t = Math.floor(+new Date(after) / 60_000) * 60_000 + 60_000;
  const end = t + 366 * 4 * 86400_000;
  while (t < end) {
    const p = parts(new Date(t), tz);
    const d1 = dom.has(p.d), d2 = dow.has(p.dow);
    const dayOk = domStar || dowStar ? d1 && d2 : d1 || d2; // standard cron OR rule
    if (!mo.has(p.mo) || !dayOk || !h.has(p.h)) { t += (60 - p.mi) * 60_000; continue; }
    if (mi.has(p.mi)) return new Date(t);
    t += 60_000;
  }
  return null;
}
