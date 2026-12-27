CREATE TABLE versions (
  id INTEGER PRIMARY KEY, artifact TEXT NOT NULL, version INTEGER NOT NULL,
  body TEXT, ref TEXT, author TEXT NOT NULL, reason TEXT NOT NULL, eval_ref TEXT,
  state TEXT NOT NULL CHECK (state IN ('proposed','canary','live','retired')),
  created_at TEXT NOT NULL,
  UNIQUE (artifact, version)
);
CREATE UNIQUE INDEX versions_one_live ON versions(artifact) WHERE state = 'live';
CREATE UNIQUE INDEX versions_one_canary ON versions(artifact) WHERE state = 'canary';
