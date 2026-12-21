import { z } from "zod";

export const ClarificationFormCardSchema = z.object({
  cardType: z.literal("clarification_form"),
  title: z.string().min(1),
  description: z.string().optional(),
  questions: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      type: z.enum(["single", "multi", "text"]),
      options: z.array(z.string()).optional(),
    })
  ).min(1),
});

export const ReportSummaryCardSchema = z.object({
  cardType: z.literal("report_summary"),
  title: z.string().min(1),
  status: z.enum(["pass", "warn", "fail"]),
  metrics: z.array(z.object({ label: z.string(), value: z.string() })),
  notes: z.string().optional(),
});

export const ParamApprovalCardSchema = z.object({
  cardType: z.literal("param_approval"),
  title: z.string().min(1),
  action: z.string().min(1),
  params: z.record(z.string(), z.string()),
  risk: z.enum(["low", "medium", "high"]).default("medium"),
});

export const StructuredCardSchema = z.discriminatedUnion("cardType", [
  ClarificationFormCardSchema,
  ReportSummaryCardSchema,
  ParamApprovalCardSchema,
]);

export type StructuredCard = z.infer<typeof StructuredCardSchema>;
