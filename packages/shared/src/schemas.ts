import { z } from "zod";
import { sanitizeSlug } from "./slug.ts";

export const TaskStatusSchema = z.enum([
  "queued",
  "preparing",
  "running",
  "paused_offline",
  "paused_guardrail",
  "human_active",
  "waiting_review",
  "merging",
  "merge_conflict",
  "merged",
  "cancelling",
  "cancelled",
  "failed",
]);

export const DelegateTaskInputSchema = z.object({
  slug: z.string().min(1).max(80).transform(sanitizeSlug),
  brief: z.string().min(1).max(32_000),
  provider_id: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(160).optional(),
  skills: z.array(z.string().min(1).max(120)).max(20).optional(),
});

export const ResumeTaskInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  feedback: z.string().min(1).max(32_000),
});

export const GetTaskResultInputSchema = z.object({
  task_id: z.string().min(1).max(128),
});

export const ListTasksInputSchema = z.object({
  status: TaskStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const CancelTaskInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  reason: z.string().min(1).max(2000),
});

export type DelegateTaskInput = z.infer<typeof DelegateTaskInputSchema>;
export type ResumeTaskInput = z.infer<typeof ResumeTaskInputSchema>;
export type GetTaskResultInput = z.infer<typeof GetTaskResultInputSchema>;
export type ListTasksInput = z.infer<typeof ListTasksInputSchema>;
export type CancelTaskInput = z.infer<typeof CancelTaskInputSchema>;
