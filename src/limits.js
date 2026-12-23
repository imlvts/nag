// All limits are computed from the event log, so restarts can't reset them.
const ago = ms => new Date(Date.now() - ms).toISOString();
const DAY = 86400_000, HOUR = 3600_000;

export function usage(store) {
  const day = store.events({ since: ago(DAY), filter: e => e.type === 'run.start' || e.type === 'run.end' || e.type === 'notify.sent' });
  const hr = ago(HOUR), starts = day.filter(e => e.type === 'run.start');
  const nags = day.filter(e => e.type === 'notify.sent' && ['nag', 'proposal'].includes(e.kind) && !e.exact);
  return {
    chatRunsPerDay: starts.filter(e => e.class === 'chat').length,
    autoRunsPerDay: starts.filter(e => e.class === 'auto').length,
    mailRunsPerDay: starts.filter(e => e.class === 'mail').length,
    watchRunsPerDay: starts.filter(e => e.class === 'watch').length,
    runsPerHour: starts.filter(e => e.ts >= hr).length,
    usdPerDay: Math.round(day.filter(e => e.type === 'run.end').reduce((s, e) => s + (e.cost ?? 0), 0) * 1e4) / 1e4,
    nagsPerDay: nags.length,
    nagsPerHour: nags.filter(e => e.ts >= hr).length,
  };
}
// kind: chat | auto | watch | mail | summary | nag. Returns null, or the reason it is not allowed right now.
export function overLimit(store, kind) {
  const u = usage(store), l = store.config().limits;
  const keys = { chat: ['chatRunsPerDay', 'runsPerHour', 'usdPerDay'], auto: ['autoRunsPerDay', 'runsPerHour', 'usdPerDay'], watch: ['watchRunsPerDay', 'runsPerHour', 'usdPerDay'], mail: ['mailRunsPerDay', 'runsPerHour', 'usdPerDay'], summary: ['runsPerHour', 'usdPerDay'], nag: ['nagsPerDay', 'nagsPerHour'] }[kind];
  const hit = keys.find(k => u[k] >= l[k]);
  return hit ? `limits.${hit} reached (${u[hit]}/${l[hit]})` : null;
}
