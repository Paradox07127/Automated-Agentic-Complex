-- How many reports of a failure came in on a day, and up to 5 of them. A signature is app/electron/src/common/report.ts signatureOf.
CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, signature TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, signature)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS samples (id INTEGER PRIMARY KEY, day TEXT NOT NULL, signature TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS samples_failure ON samples (day, signature);
