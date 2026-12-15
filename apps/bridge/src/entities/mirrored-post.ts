import type { mirroredPostDeliveryTargets, mirroredPosts } from '../db/schema.ts';

export type MirroredPost = typeof mirroredPosts.$inferSelect;

export type DeliveryTarget = Omit<typeof mirroredPostDeliveryTargets.$inferSelect, 'mirroredPostId'>;
