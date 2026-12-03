import { DatabaseSync } from "node:sqlite";

const MAX_EVENTS = 1000;
const MAX_DELIVERIES = 10000;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const PHASES = new Set(["queued", "dispatching", "waiting-checks", "ready-remediation",
  "owner-review", "owner-review-ready", "terminal", "closed", "attention", "superseded"]);
function validRepo(repo) {
  if (!REPO.test(repo || "")) throw new Error("Invalid task repository");
  return repo;
}
function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid task number");
  return value;
}
function validHead(head) {
  if (!SHA.test(head || "")) throw new Error("Invalid task head");
  return head;
}

// Durable operational projection, not a source of authorization. Signed PR state is canonical.
export function openTaskStore(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, received INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS check_events (repository TEXT NOT NULL, head TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repository,head)); CREATE TABLE IF NOT EXISTS tasks (repository TEXT NOT NULL, pull INTEGER NOT NULL, issue INTEGER, mode TEXT NOT NULL, model TEXT, phase TEXT NOT NULL, head TEXT, iteration INTEGER, updated INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(repository,pull));");
  const now = () => Date.now();
  return {
    seen(id) {
      return Boolean(id && db.prepare("SELECT 1 FROM deliveries WHERE id=?").get(String(id)));
    },
    remember(id) {
      if (!id || String(id).length > 200) return;
      db.prepare("INSERT OR IGNORE INTO deliveries VALUES (?,?)").run(String(id), now());
      db.prepare("DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries ORDER BY received DESC LIMIT -1 OFFSET ?)").run(MAX_DELIVERIES);
    },
    enqueue({ repository, head }, delayMs = 1000) {
      validRepo(repository); validHead(head);
      const count = db.prepare("SELECT COUNT(*) AS n FROM check_events").get().n;
      const existing = db.prepare("SELECT 1 FROM check_events WHERE repository=? AND head=?").get(repository, head);
      if (!existing && count >= MAX_EVENTS) return false;
      // Coalesce repeated provider events without deferring the first one indefinitely.
      db.prepare("INSERT INTO check_events (repository,head,due,attempts) VALUES (?,?,?,0) ON CONFLICT(repository,head) DO UPDATE SET due=MIN(check_events.due,excluded.due),generation=check_events.generation+1").run(repository, head, now() + delayMs);
      return true;
    },
    next() {
      return db.prepare("SELECT repository,head,due,attempts,generation FROM check_events WHERE due<=? ORDER BY due LIMIT 1").get(now()) || null;
    },
    complete(event) {
      db.prepare("DELETE FROM check_events WHERE repository=? AND head=? AND generation=?").run(event.repository,event.head,event.generation);
    },
    retry(event) {
      // Bounded API recovery. A later provider event or reconciliation can retry the task.
      if (event.attempts >= 4) { this.complete(event); return false; }
      db.prepare("UPDATE check_events SET due=?,attempts=attempts+1 WHERE repository=? AND head=? AND generation=?").run(now() + Math.min(300000, 10000 * 2 ** event.attempts),event.repository,event.head,event.generation);
      return true;
    },
    record({repository,pull,issue=null,mode="maintenance",model=null,phase,head=null,iteration=null}) {
      validRepo(repository); positive(pull);
      if (issue !== null) positive(issue);
      if (!PHASES.has(phase)) throw new Error("Invalid task phase");
      if (head !== null) validHead(head);
      if (iteration !== null && (!Number.isInteger(iteration) || iteration < 0 || iteration > 8)) throw new Error("Invalid task iteration");
      db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repository,pull) DO UPDATE SET issue=COALESCE(excluded.issue,tasks.issue),mode=excluded.mode,model=COALESCE(excluded.model,tasks.model),phase=excluded.phase,head=COALESCE(excluded.head,tasks.head),iteration=COALESCE(excluded.iteration,tasks.iteration),updated=excluded.updated").run(repository,pull,issue,mode,model,phase,head,iteration,now(),now());
    },
    hasCampaigns(repository) {
      validRepo(repository);
      return Boolean(db.prepare("SELECT 1 FROM tasks WHERE repository=? AND phase NOT IN (\x27closed\x27,\x27terminal\x27) AND created>? LIMIT 1").get(repository,now()-86400000));
    },
    task(repository,pull) { return db.prepare("SELECT * FROM tasks WHERE repository=? AND pull=?").get(repository,pull) || null; },
    tasks(limit=100) {
      return db.prepare("SELECT * FROM tasks ORDER BY updated DESC LIMIT ?").all(Math.max(1,Math.min(200,Number(limit)||100)));
    },
    unsettled(limit=10) {
      return db.prepare("SELECT * FROM tasks WHERE phase IN ('queued','dispatching','waiting-checks','ready-remediation') AND issue IS NOT NULL AND created>? ORDER BY updated ASC LIMIT ?").all(now()-86400000,limit);
    },
    snapshot() {
      return { tasks:this.tasks(), totals:db.prepare("SELECT phase,COUNT(*) AS count FROM tasks GROUP BY phase").all(), pendingEvents:db.prepare("SELECT COUNT(*) AS n FROM check_events").get().n, observedAt:new Date().toISOString() };
    },
    close() { db.close(); },
  };
}
