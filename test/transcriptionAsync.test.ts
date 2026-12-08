import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPaths, initializeHome, loadConfig } from "../dist/config.js";
import { createRecording, saveManifest, publishRecording, saveInterval, initializeParticipants } from "../dist/recording.js";
import { transcriptionMutation } from "../dist/transcriptionCallbacks.js";
import { databaseCall, databasePathFor } from "../dist/storage.js";
import { getTranscript } from "../dist/history.js";
import { TranscriptionWorker } from "../dist/transcription.js";

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "guildscribe-async-"));
  const paths = getPaths(home);
  const hook = path.join(home, "accept");
  await writeFile(hook, '#!/bin/sh\ntest -n "$GUILDSCRIBE_TRANSCRIPTION_ATTEMPT"\n');
  await chmod(hook, 0o700);
  await initializeHome(paths, { discordToken: "test-token", voiceChannelIDs: ["111111111111111111"], transcriptionHook: hook, transcriptionMode: "async" }, false);
  const active = await createRecording(paths, "111111111111111111", "222222222222222222");
  const intervalID = "55555555-5555-4555-8555-555555555555";
  await initializeParticipants(active.location, active.manifest.recordingID, [{ userID: "333333333333333333", username: "speaker", displayName: "Speaker" }], active.manifest.startedAt);
  await writeFile(path.join(active.location.intervalsDirectory, `${intervalID}.pcm`), Buffer.alloc(192000));
  await saveInterval(active.location, { schemaVersion: 1, intervalID, recordingID: active.manifest.recordingID, kind: "speaking", userID: "333333333333333333", startOffsetMs: 0, endOffsetMs: 1000, incomplete: false });
  await writeFile(path.join(active.location.directory, "audio.mp3"), Buffer.alloc(10));
  active.manifest.status = "complete";
  active.manifest.durationMs = 1000;
  active.manifest.endedAt = new Date(Date.parse(active.manifest.startedAt) + 1000).toISOString();
  await saveManifest(active.location, active.manifest);
  const location = await publishRecording(paths, active.location, active.manifest);
  const id = active.manifest.recordingID;
  return { home, paths, id, location, intervalID, config: await loadConfig(paths), cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("async acceptance survives restart; callbacks are atomic, ordered and attempt guarded", async () => {
  const f = await fixture();
  try {
    const change = (action: string, extra = {}, dry = false) => transcriptionMutation(f.paths, action, { recordingID: f.id, ...extra }, dry);
    assert.equal((await change("enqueue", {}, true)).changed, true);
    const [before] = await databaseCall(databasePathFor(f.home), [{ sql: "SELECT count(*) n FROM transcripts", mode: "get" }]);
    assert.equal(before.n, 0);
    await change("enqueue");
    assert.equal((await change("enqueue")).changed, false);
    const worker = new TranscriptionWorker(f.paths, f.config);
    await worker.pollPending(); await worker.waitForIdle();
    assert.equal((await getTranscript(f.paths, f.id)).status, "running");
    await new TranscriptionWorker(f.paths, f.config).recover();
    const [receipt] = await databaseCall(databasePathFor(f.home), [{ sql: "SELECT submission_state,attempts FROM transcripts", mode: "get" }]);
    assert.equal(receipt.submission_state, "accepted"); assert.equal(receipt.attempts, 1);
    const late = { attempt: 1, segmentID: "late", startOffsetMs: 500, endOffsetMs: 1000, text: "second", sourceIntervalID: f.intervalID };
    const early = { ...late, segmentID: "early", startOffsetMs: 0, endOffsetMs: 500, text: "first" };
    await Promise.all([change("segment", late), change("segment", early)]);
    assert.equal((await change("segment", early)).changed, false);
    await assert.rejects(change("segment", { ...early, text: "changed" }), /conflict/i);
    const partial = await getTranscript(f.paths, f.id, { includeSegments: true });
    assert.deepEqual(partial.segments.map(s => s.text), ["first", "second"]);
    assert.equal(partial.segments[0].speakerUserID, "333333333333333333");
    await change("fail", { attempt: 1, error: "test failure" });
    assert.equal((await getTranscript(f.paths, f.id)).segmentCount, 2);
    await change("retry");
    await assert.rejects(change("complete", { attempt: 1, language: null }), /conflict/i);
    await worker.pollPending(); await worker.waitForIdle();
    assert.equal((await change("segment", { ...early, attempt: 2 })).changed, false);
    await change("complete", { attempt: 2, language: "en" });
    assert.equal((await change("complete", { attempt: 2, language: "en" })).changed, false);
    await assert.rejects(change("fail", { attempt: 2, error: "late" }), /conflict/i);
    assert.equal((await getTranscript(f.paths, f.id)).status, "complete");
  } finally { await f.cleanup(); }
});
