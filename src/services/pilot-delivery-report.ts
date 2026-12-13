import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../db/client.ts';

/**
 * Closed Beijing cohorts only. Keep a full day on either side of the 28 days
 * inside the ledger's 30-day retention. Do not infer first turns from later
 * activity, or count the rollout day when measurement may have begun mid-day.
 */
export async function pilotDeliveryReport(db: DbExecutor, now = new Date()) {
  const result = await db.execute(sql`
    WITH bounds AS (
      SELECT date_trunc('day', ${now.toISOString()}::timestamptz, 'Asia/Shanghai') AS today,
        date_trunc('day', min(started_at), 'Asia/Shanghai') AS rollout
      FROM tracking_turn_runs WHERE pilot_external IS NOT NULL
    ), starts AS (
      SELECT account_id, workspace_id, chat_id, min(started_at) AS start_at
      FROM tracking_turn_runs CROSS JOIN bounds
      WHERE pilot_external AND turn_index = 1 AND account_id IS NOT NULL
        AND started_at >= today - 29 * interval '24 hours' AND started_at < today - interval '24 hours'
        AND started_at >= rollout + interval '24 hours'
      GROUP BY account_id, workspace_id, chat_id
    ), sessions AS (
      SELECT (s.start_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
        extract(epoch FROM min(t.delivered_at) - s.start_at) * 1000 AS elapsed,
        array_agg(DISTINCT k.kind) FILTER (WHERE k.kind IS NOT NULL) AS kinds
      FROM starts s LEFT JOIN tracking_turn_runs t
        ON t.chat_id = s.chat_id AND t.account_id = s.account_id
        AND t.workspace_id IS NOT DISTINCT FROM s.workspace_id
        AND t.pilot_external AND cardinality(t.delivery_kinds) > 0
        AND t.delivered_at >= s.start_at AND t.delivered_at < s.start_at + interval '24 hours'
      LEFT JOIN LATERAL unnest(t.delivery_kinds) k(kind) ON true
      GROUP BY s.account_id, s.workspace_id, s.chat_id, s.start_at
    ), by_kind AS (
      SELECT day, kind, count(*) AS n FROM sessions, unnest(kinds) k(kind) GROUP BY day, kind
    )
    SELECT to_char(s.day, 'YYYY-MM-DD') AS day, count(*)::int AS sessions,
      count(elapsed)::int AS delivered,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY elapsed) AS "p50Ms",
      percentile_cont(0.9) WITHIN GROUP (ORDER BY elapsed) AS "p90Ms",
      coalesce((SELECT jsonb_object_agg(kind, n) FROM by_kind b WHERE b.day = s.day), '{}') AS "byKind"
    FROM sessions s GROUP BY s.day ORDER BY s.day
  `);
  return { daily: result.rows };
}
