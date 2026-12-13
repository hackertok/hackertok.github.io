CREATE TABLE IF NOT EXISTS subscriptions (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notified_stories (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  score INTEGER NOT NULL,
  notified_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notified_stories_notified_at
  ON notified_stories (notified_at);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO meta (key, value) VALUES ('subscription_count', '0');
