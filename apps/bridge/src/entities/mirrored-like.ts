import type { mirroredLikes } from '../db/schema.ts';

export type MirroredLike = typeof mirroredLikes.$inferSelect;
