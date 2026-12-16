import type { mirroredPostDeliveryTargets, mirroredPosts, mirroredReposts } from '../db/schema.ts';

export type MirroredPost = typeof mirroredPosts.$inferSelect;
export type MirroredRepost = typeof mirroredReposts.$inferSelect;

export type DeliveryTarget = Omit<typeof mirroredPostDeliveryTargets.$inferSelect, 'mirroredPostId'>;

export type MirroredMedia = {
	type: 'image' | 'video' | 'gif';
	url: string;
	mediaType: string;
	width: number | null;
	height: number | null;
	description: string | null;
};

// Noteへ反映する投稿内容
export type MirroredPostContent = Pick<MirroredPost, 'text' | 'media' | 'sensitive' | 'quoteTwitterPostId' | 'quoteObjectId'>;

// Fediverseから取得可能な状態, 削除済みは除外
export function isFetchable(post: Pick<MirroredPost, 'status' | 'deletedAt'>): boolean {
	if (post.deletedAt !== null) return false;
	return post.status === 'delivered' || post.status === 'update_pending' || post.status === 'referenced';
}
