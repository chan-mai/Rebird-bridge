import type { twitterAccounts } from '../db/schema.ts';

export type TwitterAccount = typeof twitterAccounts.$inferSelect;
