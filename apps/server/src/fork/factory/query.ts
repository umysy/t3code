// The only parameter is a bound JSON array of visible run ids. Match the shell's current run,
// including lists first written by an earlier run and subsequently updated by this one.
export const progressQuery = `
WITH active AS MATERIALIZED (
 SELECT r.run_id, r.thread_id FROM json_each(?) AS wanted
 CROSS JOIN orchestration_v2_projection_runs AS r ON r.run_id = wanted.value
 WHERE r.status IN ('preparing','queued','starting','running','waiting')
), selected AS MATERIALIZED (
 SELECT a.thread_id, a.run_id, COALESCE(
   (SELECT p.plan_id FROM orchestration_v2_projection_plans p
    WHERE p.run_id = a.run_id AND p.thread_id = a.thread_id
      AND p.kind = 'todo_list' AND p.status <> 'superseded'
    -- Only replacements within a run need turn order. Plan ids are not chronological.
    ORDER BY CASE WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_plans other
      WHERE other.run_id = a.run_id AND other.plan_id <> p.plan_id
        AND other.kind = 'todo_list' AND other.status <> 'superseded'
    ) THEN (SELECT i.ordinal FROM orchestration_v2_projection_turn_items i
              WHERE i.run_id = a.run_id AND i.type = 'todo_list'
                AND json_extract(i.payload_json,'$.planId') = p.plan_id
              ORDER BY i.ordinal DESC LIMIT 1) END DESC, p.plan_id DESC LIMIT 1),
   (SELECT p.plan_id FROM orchestration_v2_projection_plans p
    JOIN orchestration_v2_projection_runs owner ON owner.run_id = p.run_id
    WHERE p.thread_id = a.thread_id AND p.kind = 'todo_list' AND p.status <> 'superseded'
    ORDER BY owner.ordinal DESC, p.plan_id DESC LIMIT 1)
 ) AS plan_id FROM active a
)
SELECT s.thread_id AS threadId, s.run_id AS runId,
 sum(json_extract(step.value, '$.status') = 'completed') AS done, count(*) AS total
FROM selected s
CROSS JOIN orchestration_v2_projection_plans p ON p.plan_id = s.plan_id
CROSS JOIN json_each(p.payload_json, '$.steps') step
WHERE coalesce(json_extract(p.payload_json, '$.reportedByRunId'),p.run_id) = s.run_id
GROUP BY s.thread_id, s.run_id ORDER BY s.thread_id, s.run_id
`;
