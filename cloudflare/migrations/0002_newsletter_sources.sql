-- Anti-recyclage newsletter (décision Cap, 18 déc. 2026) : titres et URL
-- des sources utilisées à chaque numéro, exclus des 4 numéros suivants.
-- Le Worker crée aussi cette table si besoin (CREATE TABLE IF NOT EXISTS),
-- cette migration documente le schéma dans le dépôt.
CREATE TABLE IF NOT EXISTS newsletter_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue INTEGER NOT NULL,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  url TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  source TEXT,
  published_at TEXT,
  used_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_newsletter_sources_issue
  ON newsletter_sources (issue);
