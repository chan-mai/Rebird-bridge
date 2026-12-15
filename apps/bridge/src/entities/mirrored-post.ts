import type { mirroredPosts } from '../db/schema.ts';

export type MirroredPost = typeof mirroredPosts.$inferSelect;
