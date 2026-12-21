import type { Database } from "bun:sqlite";
import type { TaskRow } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";

/**
 * Atomic Claim with machine slot accounting (v5.4 §6.1 & §10.1):
 * Active slot = status IN ('preparing','running','merging')
 *            OR (status = 'human_active' AND runtime_id IS NOT NULL)
 */
export function claimNextQueuedTask(
  db: Database,
  machineId: string,
  now = Date.now()
): TaskRow | null {
  return withImmediateTransaction(db, () => {
    const machine = db
      .query("SELECT status, max_slots FROM machines WHERE machine_id = ?")
      .get(machineId) as { status: string; max_slots: number } | null;
    if (!machine || machine.status !== "online") return null;

    const activeRow = db
      .query(
        `SELECT COUNT(*) AS c FROM tasks
         WHERE machine_id = ?
           AND (status IN ('preparing', 'running', 'merging')
                OR (status = 'human_active' AND runtime_id IS NOT NULL))`
      )
      .get(machineId) as { c: number };

    if (activeRow.c >= machine.max_slots) return null;

    const task = db
      .query(
        "SELECT * FROM tasks WHERE machine_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1"
      )
      .get(machineId) as TaskRow | null;
    if (!task) return null;

    const nextStatus =
      task.resume_mode === "prepare"
        ? "preparing"
        : task.human_intervened === 1
          ? "human_active"
          : "running";

    db.query(
      "UPDATE tasks SET status = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ? AND status = 'queued'"
    ).run(nextStatus, now, now, task.task_id);

    return { ...task, status: nextStatus, status_changed_at: now, updated_at: now };
  });
}
