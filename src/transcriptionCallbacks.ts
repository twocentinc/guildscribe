import { z } from "zod";
import type { GuildscribePaths } from "./config.js";
import { loadConfig } from "./config.js";
import { databaseCall, databasePathFor } from "./storage.js";
import { findRecording, loadIntervals, readParticipants, readManifest } from "./recording.js";
import { GuildscribeError, sanitizeError } from "./protocol.js";
import { invokeHook } from "./hooks.js";
import type { Action, Mutation } from "./transcriptionMutation.js";

export { enqueueSchema, segmentSchema, completeSchema, failSchema } from "./transcriptionSchemas.js";
import { mutationResultSchema } from "./transcriptionSchemas.js";

export async function transcriptionMutation(paths: GuildscribePaths, action: Action, input: Omit<Mutation, "action" | "dryRun">, dryRun = false) {
  const config = await loadConfig(paths);
  if (config.transcriptionMode !== "async" || !config.transcriptionHook) throw new GuildscribeError("configuration_transcription_disabled", "An asynchronous transcription hook is required");
  const { location } = await findRecording(paths, input.recordingID);
  const m: Mutation = { ...input, action, dryRun };
  if (action === "segment" && input.sourceIntervalID) {
    const interval = (await loadIntervals(location)).find(i => i.intervalID === input.sourceIntervalID);
    if (!interval || interval.kind !== "speaking" || interval.startOffsetMs >= input.endOffsetMs! || interval.endOffsetMs <= input.startOffsetMs!) throw new GuildscribeError("invalid_transcript_segment", "Invalid source interval or segment range");
    const person = (await readParticipants(location))?.participants.find(p => p.userID === interval.userID);
    m.speakerUserID = interval.userID;
    m.speakerUsername = person?.username ?? null;
    m.speakerDisplayName = person?.displayName ?? null;
  }
  if (m.error) m.error = sanitizeError(new Error(m.error)).slice(0, 1000);
  try {
    const [result] = await databaseCall(databasePathFor(paths.home), [], true, undefined, false, m);
    const value = mutationResultSchema.parse(result);
    if (value.changed && !dryRun && (action === "complete" || action === "fail")) {
      await invokeHook(paths, config, action === "complete" ? "transcription.completed" : "transcription.failed", location, await readManifest(location), { transcription: { status: value.status, databasePath: databasePathFor(paths.home) } });
    }
    return value;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("transcript_")) throw new GuildscribeError(e.message, "Transcription state conflict or invalid request");
    throw e;
  }
}
