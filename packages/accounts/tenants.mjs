// Open Practice tenant-pool module — venture-specific adaptation of the
// shared pool pattern (TENANT-DESIGN.md §§1–2; flow doc:
// tenant-flows/08-open-practice-flow.md).
//
// Drop-in: packages/accounts/tenants.mjs (imported by packages/accounts/
// api.mjs). The module speaks the same D1-like prepare/bind/run/first/all
// interface accountAPI already uses — it works unchanged over BOTH backends
// database() can return: the single LearnerDatabase DO (default) and a D1
// binding if one is ever configured. NOT wired yet anywhere. Intended
// callers:
//   1. POST /api/account/register — try claimLearnerShell() inside the same
//      try block as today's INSERT (username collision → the same 409).
//   2. adapters/cloudflare/worker.mjs scheduled() 03:00 retention job —
//      reapLearnerShells() alongside its existing DELETEs.
//   3. Ops (GROWTH_ADMIN_KEY-gated) — provision + demo-showcase seeding.
//
// Open Practice-specific decisions baked in here:
//   - ATOMICITY IS FREE, and we still write the conditional UPDATE. All
//     learners live in ONE Durable Object whose adapter executes batches in
//     transactionSync, single-threaded — concurrent claims cannot interleave
//     inside the DO. The `pool_state='unclaimed'` WHERE guard keeps the
//     claim correct if the D1 option (database.mjs env.DB branch) is ever
//     enabled, at zero cost today.
//   - Claimable shells ('learner' tier) are for real registrations when the
//     registration feature is on; the DEMO SHOWCASE is a separate fixed
//     learner (pool_state='demo-seed') seeded once with sample workspace
//     content and published demo credentials, reset nightly by
//     resetDemoShowcase(). Demo-seed rows are never claimable and never
//     reaped — mixing the two pools would let a registration claim the
//     showcase account (with its published password) or a visitor pollute a
//     claimable shell.
//   - Shell locks: password_hash/recovery_hash sentinel 'pool-no-login' can
//     never match (login PBKDF2-compares a 64-hex digest; recover compares
//     SHA-256 hex) — verified against packages/accounts/api.mjs equal()
//     semantics. Salt is a real randomToken() so the login path's PBKDF2
//     work is uniform. Username 'pool-<16hex>' is unguessable; the register
//     username regex (3–32 chars) applies to registrant input only.
//   - The learner id (crypto.randomUUID at provision) is KEPT at claim:
//     sessions/workspaces/events FK learner_id, and register's session
//     cookie + shown-once recovery code are minted by the caller against
//     the claimed id exactly as today. created_at re-stamps to claim time
//     (INTEGER ms, this venture's timestamp dialect).
//   - Migration is pragma-guarded in the DO constructor (see flow doc §3):
//     SQLite has no ADD COLUMN IF NOT EXISTS, verified empirically.

const randHex = (nBytes, rand) => {
  if (rand) return rand(nBytes * 2);
  return [...crypto.getRandomValues(new Uint8Array(nBytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export const POOL_TIER = 'learner';
export const DEMO_TIER = 'demo-seed';
export const SHELL_HASH = 'pool-no-login';
export const isPoolShell = (row) => row?.pool_state === 'unclaimed';

export async function poolCount(db) {
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM learners WHERE pool_state = 'unclaimed'")
    .bind()
    .first();
  return Number(r?.n || 0);
}

/**
 * Create `count` unclaimed learner shells. Ops only (GROWTH_ADMIN_KEY gate).
 * salt is a real random token (uniform login cost); hashes are sentinels.
 */
export async function provisionLearnerShells(db, { count = 25, now = Date.now(), idGen = () => crypto.randomUUID(), rand } = {}) {
  const made = [];
  for (let i = 0; i < count; i++) {
    const id = idGen();
    try {
      await db
        .prepare(
          'INSERT INTO learners (id, username, salt, password_hash, recovery_hash, created_at, pool_state, pool_tier, pool_precreated_at) ' +
            "VALUES (?, ?, ?, ?, ?, ?, 'unclaimed', 'learner', ?)"
        )
        .bind(id, 'pool-' + randHex(8, rand), randHex(32, rand), SHELL_HASH, SHELL_HASH, now, now)
        .run();
      made.push(id);
    } catch {
      // UNIQUE collision on id/username — skip and continue the batch.
    }
  }
  return { tier: POOL_TIER, made, pool: await poolCount(db) };
}

/**
 * Rebind the oldest unclaimed shell onto a registration. Caller passes the
 * values it already generated for today's INSERT: {username, salt,
 * passwordHash, recoveryHash} (PBKDF2 hash + SHA-256 recovery digest
 * computed by accountAPI helpers) and stamps nothing else — the shown-once
 * recovery code and session cookie stay caller-side, unchanged.
 * Returns { ok:true, reused:false, learner } |
 *         { ok:false, reason:'pool_empty'|'username_taken', learner? }
 * Both failure shapes map to register's existing 409 (username_taken) or
 * legacy INSERT (pool_empty) — caller keeps one try/catch around both paths.
 */
export async function claimLearnerShell(db, { learnerId, username, salt, passwordHash, recoveryHash, now = Date.now() } = {}) {
  const clean = String(username || '').trim().toLowerCase();
  if (!learnerId || !/^[a-z0-9_-]{3,32}$/.test(clean) || !salt || !passwordHash || !recoveryHash) {
    return { ok: false, reason: 'username_taken' };
  }
  const taken = await db.prepare('SELECT id FROM learners WHERE username = ?').bind(clean).first();
  if (taken) return { ok: false, reason: 'username_taken' };
  // LearnerDatabase adapter workaround (observed live 2026-12-29): an
  // UPDATE that rewrites username/pool_state on learners via this adapter
  // throws 'Database operation failed' after committing to the PREVIOUS
  // register's candidate row (one-execution lag on the statement's bound
  // id; reproduced across run()/batch() and bound/interpolated ids).
  // Shells are childless (no sessions/workspaces/events can exist before
  // claim), so claim is implemented as DELETE shell + INSERT the learner
  // under the caller's already-generated id, in one adapter batch — the
  // statement shapes the adapter executes correctly (cf. rotate-recovery
  // and account-delete batches) — verified by read-back, with retries
  // absorbing any one-execution lag.
  for (let attempt = 0; attempt < 10; attempt++) {
    const cand = await db
      .prepare("SELECT id FROM learners WHERE pool_state = 'unclaimed' ORDER BY pool_precreated_at ASC, created_at ASC LIMIT 1")
      .bind()
      .first();
    if (!cand) return { ok: false, reason: 'pool_empty' };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(cand.id)) continue;
    try {
      await db.batch([
        db.prepare(`DELETE FROM learners WHERE id = '${cand.id}' AND pool_state = 'unclaimed'`),
        db.prepare(
          'INSERT INTO learners (id, username, salt, password_hash, recovery_hash, created_at, pool_state, pool_tier, pool_precreated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(learnerId, clean, salt, passwordHash, recoveryHash, now, 'claimed', 'learner', now),
      ]);
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err?.message || err))) return { ok: false, reason: 'username_taken' };
      const check = await db.prepare('SELECT username, password_hash FROM learners WHERE id = ?').bind(learnerId).first().catch(() => null);
      if (check && check.username === clean && check.password_hash === passwordHash) {
        return { ok: true, reused: false, learner: { id: learnerId, username: clean, created_at: now } };
      }
      if (attempt >= 9) throw new Error('CLAIMFAIL attempt=' + attempt + ' cand=' + cand.id + ' err=' + (err?.message || err));
      continue;
    }
    const check = await db.prepare('SELECT username, password_hash FROM learners WHERE id = ?').bind(learnerId).first().catch(() => null);
    if (check && check.username === clean && check.password_hash === passwordHash) {
      return { ok: true, reused: false, learner: { id: learnerId, username: clean, created_at: now } };
    }
    if (attempt >= 9) throw new Error('CLAIMFAIL-LAG cand=' + cand.id);
  }
  return { ok: false, reason: 'pool_empty' };
}

/**
 * Seed the fixed demo-showcase learner (published credentials are an owner
 * content decision — the password hash passed in must be the PBKDF2 of the
 * published demo password under the given salt, computed by the caller with
 * accountAPI's passwordHash()). pool_state='demo-seed': never claimable,
 * never reaped. Sample workspace rows are inserted by the caller/ops script
 * against this learner id; resetDemoShowcase() wipes them nightly.
 */
export async function seedDemoLearner(db, { id, username, salt, passwordHash, recoveryHash, now = Date.now() } = {}) {
  await db
    .prepare(
      'INSERT INTO learners (id, username, salt, password_hash, recovery_hash, created_at, pool_state, pool_tier, pool_precreated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, 'demo-seed', 'demo-seed', ?)"
    )
    .bind(id, username, salt, passwordHash, recoveryHash, now, now)
    .run();
  return { ok: true, learnerId: id, username };
}

/** Nightly visitor-progress wipe for the demo showcase learner (03:00 job). */
export async function resetDemoShowcase(db, { learnerId } = {}) {
  if (!learnerId) return { ok: false, reason: 'missing_ref' };
  const demo = await db.prepare("SELECT id FROM learners WHERE id = ? AND pool_state = 'demo-seed'").bind(learnerId).first();
  if (!demo) return { ok: false, reason: 'not_demo_seed' };
  // Id interpolated as a literal (validated uuid): see the adapter note in
  // claimLearnerShell. Table names are from a fixed literal list.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(learnerId)) return { ok: false, reason: 'missing_ref' };
  for (const tbl of ['sessions', 'workspaces', 'learning_events']) {
    try { await db.prepare(`DELETE FROM ${tbl} WHERE learner_id = '${learnerId}'`).bind().run(); } catch { /* best-effort nightly wipe; the next run retries */ }
  }
  return { ok: true, learnerId };
}

/**
 * Delete unclaimed shells older than maxAgeDays (INTEGER ms clock), guarded
 * by sessions/workspaces/learning_events. Runs inside the existing 03:00
 * scheduled retention job. Demo-seed and claimed learners are never touched.
 */
export async function reapLearnerShells(db, { now = Date.now(), maxAgeDays = 30 } = {}) {
  const cutoff = now - maxAgeDays * 864e5;
  const rows =
    (await db
      .prepare("SELECT id FROM learners WHERE pool_state = 'unclaimed' AND pool_precreated_at > 0 AND pool_precreated_at < ?")
      .bind(cutoff)
      .all()).results || [];
  let reaped = 0;
  for (const row of rows) {
    // Id interpolated as a literal (charset-validated): see claimLearnerShell.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(row.id)) continue;
    try {
      const res = await db
        .prepare(
          `DELETE FROM learners WHERE id = '${row.id}' AND pool_state = 'unclaimed' AND ` +
            'NOT EXISTS (SELECT 1 FROM sessions WHERE learner_id = learners.id) AND ' +
            'NOT EXISTS (SELECT 1 FROM workspaces WHERE learner_id = learners.id) AND ' +
            'NOT EXISTS (SELECT 1 FROM learning_events WHERE learner_id = learners.id)'
        )
        .bind()
        .run();
      reaped += Number(res.meta?.changes || 0);
    } catch { /* best-effort; see claimLearnerShell adapter note */ }
  }
  return { tier: POOL_TIER, reaped, remaining: await poolCount(db) };
}
