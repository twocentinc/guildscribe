import { z } from "zod";
const identity = { recordingID: z.uuid(), attempt: z.number().int().positive() };
export const enqueueSchema = z.object({ recordingID: z.uuid() }).strict();
export const segmentSchema = z.object({ ...identity, segmentID: z.string().min(1).max(256), startOffsetMs: z.number().int().nonnegative(), endOffsetMs: z.number().int().positive(), text: z.string().trim().min(1).max(100000), sourceIntervalID: z.uuid().optional() }).strict().refine(s => s.endOffsetMs > s.startOffsetMs, "Invalid segment range");
export const completeSchema = z.object({ ...identity, language: z.string().min(1).refine(v => { try { Intl.getCanonicalLocales(v); return true; } catch { return false; } }).nullable().default(null) }).strict();
export const failSchema = z.object({ ...identity, error: z.string().min(1).max(4000) }).strict();
export const mutationResultSchema = z.object({ recordingID: z.uuid(), changed: z.boolean(), dryRun: z.boolean(), status: z.enum(["pending", "running", "complete", "failed"]), attempts: z.number().int() });

