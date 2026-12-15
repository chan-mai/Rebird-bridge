import type { twitterActions } from '../db/schema.ts';

export type TwitterAction = typeof twitterActions.$inferSelect;
export type TwitterActionKind = TwitterAction['kind'];
