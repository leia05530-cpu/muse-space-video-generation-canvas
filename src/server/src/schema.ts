import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().default("未命名项目"),
  canvasJson: text("canvas_json").notNull().default("{}"),
  version: integer("version").notNull().default(1),
  active: integer("active").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  sessionId: text("session_id").notNull().default("default"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const usageLog = sqliteTable("usage_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  label: text("label").notNull(),
  cost: integer("cost").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const balanceSnapshot = sqliteTable("balance_snapshot", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weeklyUsedPercent: integer("weekly_used_percent"),
  weeklyResetLabel: text("weekly_reset_label"),
  additionalLeftLabel: text("additional_left_label"),
  additionalUsedPercent: integer("additional_used_percent"),
  hasSubscription: integer("has_subscription").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
