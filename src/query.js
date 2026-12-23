// Read-only SQL over everything, built in memory from the files on demand.
export async function sql(store, query) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const load = (table, cols, rows) => {
    db.exec(`CREATE TABLE ${table} (${cols.join(', ')}, data)`);
    const st = db.prepare(`INSERT INTO ${table} VALUES (${cols.map(() => '?').join(',')}, ?)`);
    db.exec('BEGIN');
    for (const r of rows) st.run(...cols.map(c => { const v = r[c]; return v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v; }), JSON.stringify(r));
    db.exec('COMMIT');
  };
  load('events', EVENT_COLS, store.events());
  load('tasks', TASK_COLS, store.tasks({ all: true }));
  load('proposals', ['id', 'kind', 'status', 'goal', 'why', 'created', 'decided', 'run'], store.proposals({ all: true }));
  load('goals', ['id', 'title', 'status', '"check"', 'body'], store.goals().map(g => ({ ...g, '"check"': g.check })));
  db.exec('PRAGMA query_only = 1');
  return db.prepare(query).all();
}
const EVENT_COLS = ['id', 'ts', 'type', 'host', 'actor', 'via', 'goal', 'task', 'notif', 'run', 'proposal', 'cause', 'why', 'text', 'title', 'cost', 'ok', 'error'];
const TASK_COLS = ['id', 'title', 'goal', 'status', 'due', 'remindAt', 'nagCount', 'notes', 'createdBy', 'created', 'updated', 'closed'];
export const SQL_HELP = `events(${EVENT_COLS.join(', ')}, data)
tasks(${TASK_COLS.join(', ')}, data)
proposals(id, kind, status, goal, why, created, decided, run, data)
goals(id, title, status, "check", body, data)
"data" is the full JSON: json_extract(data, '$.label')`;
