import type Database from "better-sqlite3";

export type Action = "enqueue" | "retry" | "segment" | "complete" | "fail" | "begin" | "accepted";
export interface Mutation {
  action: Action; recordingID: string; attempt?: number; dryRun: boolean;
  segmentID?: string; startOffsetMs?: number; endOffsetMs?: number; text?: string;
  sourceIntervalID?: string; speakerUserID?: string | null; speakerUsername?: string | null;
  speakerDisplayName?: string | null; language?: string | null; error?: string;
}
interface Transcript { status: string; attempts: number; language: string | null; error: string | null; submission_state: string }
// Called only by the SQLite worker inside an IMMEDIATE transaction. State checks,
// idempotency and every write share the same lock, including concurrent callbacks.
export function mutateTranscript(db: Database.Database, m: Mutation) {
  const recording = db.prepare("SELECT status,duration_ms FROM recordings WHERE recording_id=?").get(m.recordingID) as { status: string; duration_ms: number } | undefined;
  if (!recording || recording.status !== "complete") throw Error("transcript_recording_not_complete");
  let row = db.prepare("SELECT * FROM transcripts WHERE recording_id=?").get(m.recordingID) as Transcript | undefined;
  let changed = false;
  const now = Date.now();
  const result = () => ({ recordingID: m.recordingID, changed, dryRun: m.dryRun, status: row!.status, attempts: row!.attempts });
  const run = (sql: string, ...args: (string | number | null)[]) => { if (!m.dryRun) db.prepare(sql).run(...args); changed = true; };
  if (m.action === "enqueue") {
    if (!row) {
      run("INSERT INTO transcripts(recording_id,status,attempts,queued_at,submission_state) VALUES (?,'pending',1,?,'pending')", m.recordingID, now);
      row = { status: "pending", attempts: 1, language: null, error: null, submission_state: "pending" };
    }
    return result();
  }
  if (!row) throw Error("transcript_not_found");
  if (m.action === "retry") {
    if (row.status === "complete") throw Error("transcript_conflict");
    // A pending retry has not been submitted yet; repeated enqueue/retry is safe.
    if (row.status !== "pending") {
      run("UPDATE transcripts SET status='pending',attempts=attempts+1,queued_at=?,started_at=NULL,finished_at=NULL,error=NULL,language=NULL,submission_state='pending' WHERE recording_id=?", now, m.recordingID);
      row = { ...row, status: "pending", attempts: row.attempts + 1 };
    }
    return result();
  }
  if (m.attempt !== row.attempts) throw Error("transcript_stale_attempt");
  if (m.action === "begin") {
    if (row.status === "pending") {
      run("UPDATE transcripts SET status='running',started_at=? WHERE recording_id=?", now, m.recordingID);
      row.status = "running";
    } else if (row.status !== "running") throw Error("transcript_conflict");
    return result();
  }
  if (m.action === "accepted") {
    if (row.submission_state !== "accepted") run("UPDATE transcripts SET submission_state='accepted' WHERE recording_id=?", m.recordingID);
    return result();
  }
  if (m.action === "segment") {
    const old = db.prepare("SELECT * FROM transcript_segments WHERE recording_id=? AND external_segment_id=?").get(m.recordingID, m.segmentID!) as Record<string, unknown> | undefined;
    const fields = { start_offset_ms: m.startOffsetMs!, end_offset_ms: m.endOffsetMs!, text: m.text!, source_interval_id: m.sourceIntervalID ?? null };
    if (old) {
      if (Object.entries(fields).some(([k, v]) => old[k] !== v)) throw Error("transcript_segment_conflict");
      return result();
    }
    if (row.status !== "running") throw Error("transcript_conflict");
    if (m.endOffsetMs! > recording.duration_ms) throw Error("transcript_segment_out_of_range");
    run("INSERT INTO transcript_segments(recording_id,external_segment_id,segment_index,start_offset_ms,end_offset_ms,text,source_interval_id,speaker_user_id,speaker_username,speaker_display_name) VALUES (?,?,(SELECT count(*) FROM transcript_segments WHERE recording_id=?),?,?,?,?,?,?,?)",
      m.recordingID, m.segmentID!, m.recordingID, m.startOffsetMs!, m.endOffsetMs!, m.text!, m.sourceIntervalID ?? null, m.speakerUserID ?? null, m.speakerUsername ?? null, m.speakerDisplayName ?? null);
    if (!m.dryRun) {
      // Move indices outside their old range first to preserve the unique index.
      db.prepare("UPDATE transcript_segments SET segment_index=-segment_index-1 WHERE recording_id=?").run(m.recordingID);
      const ordered = db.prepare("SELECT segment_id FROM transcript_segments WHERE recording_id=? ORDER BY start_offset_ms,end_offset_ms,coalesce(external_segment_id,''),segment_id").all(m.recordingID) as { segment_id: number }[];
      ordered.forEach((s, i) => db.prepare("UPDATE transcript_segments SET segment_index=? WHERE segment_id=?").run(i, s.segment_id));
    }
    return result();
  }
  const terminal = m.action === "complete" ? "complete" : "failed";
  if (row.status === terminal) {
    if (terminal === "complete" ? row.language !== (m.language ?? null) : row.error !== m.error) throw Error("transcript_conflict");
    return result();
  }
  if (row.status !== "running") throw Error("transcript_conflict");
  run("UPDATE transcripts SET status=?,finished_at=?,error=?,language=? WHERE recording_id=?", terminal, now, terminal === "failed" ? m.error! : null, terminal === "complete" ? (m.language ?? null) : null, m.recordingID);
  row.status = terminal;
  return result();
}
