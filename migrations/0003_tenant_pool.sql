-- Open Practice tenant pool (additive columns on the LearnerDatabase DO SQLite).
-- TIMESTAMPS ARE INTEGER epoch-ms here (learners.created_at is INTEGER), unlike
-- the ISO-text ventures. pool_state: '' legacy, 'unclaimed' claimable shell,
-- 'claimed', 'demo-seed' (the fixed showcase learner — never claimable/reaped).
--
-- DO MIGRATION WARNING: adapters/cloudflare/database.mjs runs its schema on
-- every Durable Object (re)activation, and SQLite has no
-- ALTER TABLE ADD COLUMN IF NOT EXISTS (verified against node:sqlite), so a
-- naive ALTER in that string throws on the second activation and kills the
-- DO. Apply via a pragma-guarded block in the constructor instead, e.g.:
--   const cols = this.sql.exec("PRAGMA table_info(learners)").toArray().map(r=>r.name);
--   for (const [name, ddl] of POOL_ALTERS) if (!cols.includes(name)) this.sql.exec(ddl);
-- This file is the canonical DDL list for that guard (and for the D1 option,
-- where it can be applied directly with wrangler d1 execute).
-- See tenant-flows/08-open-practice-flow.md.

ALTER TABLE learners ADD COLUMN pool_state TEXT NOT NULL DEFAULT '';
ALTER TABLE learners ADD COLUMN pool_tier TEXT NOT NULL DEFAULT '';
ALTER TABLE learners ADD COLUMN pool_precreated_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_learners_pool
  ON learners(pool_state, pool_tier, created_at);
