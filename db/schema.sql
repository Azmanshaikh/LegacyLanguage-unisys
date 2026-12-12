CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS project_files (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    embedding vector(64),
    PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS business_rules (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    rule_id TEXT NOT NULL,
    name TEXT NOT NULL,
    rule_text TEXT NOT NULL,
    mandatory BOOLEAN NOT NULL DEFAULT false,
    embedding vector(64),
    PRIMARY KEY (project_id, rule_id)
);
ALTER TABLE business_rules ADD COLUMN IF NOT EXISTS embedding vector(64);

CREATE TABLE IF NOT EXISTS project_tests (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    test_id TEXT NOT NULL,
    name TEXT NOT NULL,
    balance NUMERIC NOT NULL,
    rate NUMERIC NOT NULL,
    expected_rate NUMERIC,
    expected_interest NUMERIC,
    PRIMARY KEY (project_id, test_id)
);

CREATE TABLE IF NOT EXISTS loan_records (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    loan_id TEXT NOT NULL,
    balance NUMERIC NOT NULL,
    rate NUMERIC NOT NULL,
    PRIMARY KEY (project_id, loan_id)
);

CREATE TABLE IF NOT EXISTS audit_events (
    id BIGSERIAL PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    event_type TEXT NOT NULL,
    details JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
