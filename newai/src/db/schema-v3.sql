-- v3: 작업 종류에 release(릴리스 준비) 추가, 작업별 부가 정보(meta, JSON)
CREATE TABLE jobs_v3 (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('chat','pipeline','server-check','batch','release')),
  request TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_decision','suspended','done','needs_human','failed','cancelled')),
  after_job_id TEXT, session_id TEXT, pipeline_stage TEXT, attempt INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  conversation_id TEXT, meta TEXT
);
INSERT INTO jobs_v3 (id, project_id, kind, request, status, after_job_id, session_id, pipeline_stage, attempt, cost_usd, created_at, started_at, finished_at, conversation_id)
  SELECT id, project_id, kind, request, status, after_job_id, session_id, pipeline_stage, attempt, cost_usd, created_at, started_at, finished_at, conversation_id FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_v3 RENAME TO jobs;
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
