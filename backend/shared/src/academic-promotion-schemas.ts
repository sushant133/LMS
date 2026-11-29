import { z } from "zod";
import { academicYearSchema, objectIdSchema } from "./schemas.js";

/** Promotion runs one batch + one year at a time. */
export const academicPromotionExecuteSchema = z.object({
  academicSessionBs: academicYearSchema,
  batchId: objectIdSchema,
  yearId: objectIdSchema,
  remarks: z.string().max(1000).optional().or(z.literal(""))
});

export const academicPromotionRollbackSchema = z.object({
  /** Specific promotion to roll back; defaults to the most recent completed one. */
  promotionId: objectIdSchema.optional(),
  remarks: z.string().max(1000).optional().or(z.literal(""))
});

export type AcademicPromotionExecuteInput = z.infer<typeof academicPromotionExecuteSchema>;
export type AcademicPromotionRollbackInput = z.infer<typeof academicPromotionRollbackSchema>;
