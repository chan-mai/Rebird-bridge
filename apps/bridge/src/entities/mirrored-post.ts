import type { mirroredPosts, mirroredReposts } from '../db/schema.ts';

export type MirroredPost = typeof mirroredPosts.$inferSelect;
export type MirroredRepost = typeof mirroredReposts.$inferSelect;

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

// Fediverseから取得可能な状態
export function isFetchable(post: Pick<MirroredPost, 'status'>): boolean {
	return post.status === 'delivered' || post.status === 'update_pending' || post.status === 'referenced';
}
