ALTER TABLE projects ADD COLUMN active integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_messages ADD COLUMN session_id text NOT NULL DEFAULT 'default';
--> statement-breakpoint
CREATE TABLE balance_snapshot (
  id integer PRIMARY KEY AUTOINCREMENT,
  weekly_used_percent integer,
  weekly_reset_label text,
  additional_left_label text,
  additional_used_percent integer,
  has_subscription integer NOT NULL DEFAULT 0,
  updated_at integer NOT NULL
);
