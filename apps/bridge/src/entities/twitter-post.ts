export type TwitterPost = {
	id: string;
	authorId: string;
	authorProtected: boolean;
	text: string;
	createdAt: Temporal.Instant;
	isReply: boolean;
	isRepost: boolean;
	isQuote: boolean;
	hasMedia: boolean;
};

export type TwitterUser = {
	id: string;
	screenName: string;
};

export type TwitterProfile = TwitterUser & { protected: boolean };

// プロキシアクターへ反映するプロフィール
export type TwitterPublicProfile = TwitterProfile & {
	name: string;
	description: string;
	avatarUrl: string | null;
	bannerUrl: string | null;
};

// limitedは閲覧権限のある購読者のみ宛先
export type PostAudience = 'public' | 'limited';

export function compareTwitterPostIds(a: string, b: string): number {
	const left = BigInt(a);
	const right = BigInt(b);
	return left < right ? -1 : left > right ? 1 : 0;
}

export type TwitterPostSkipReason = 'not_author' | 'protected' | 'reply' | 'repost' | 'quote' | 'media' | 'empty' | 'published_before_sync';

export function getMirrorSkipReason(
	post: TwitterPost,
	twitterUserId: string,
	syncStartedAt: Temporal.Instant | null,
	audience: PostAudience,
): TwitterPostSkipReason | null {
	if (post.authorId !== twitterUserId) return 'not_author';
	if (post.authorProtected && audience === 'public') return 'protected';
	if (post.isRepost) return 'repost';
	if (post.isReply) return 'reply';
	if (post.isQuote) return 'quote';
	if (post.hasMedia) return 'media';
	if (post.text.trim() === '') return 'empty';
	if (syncStartedAt === null || Temporal.Instant.compare(post.createdAt, syncStartedAt) < 0) return 'published_before_sync';
	return null;
}

export function normalizePostText(text: string): string {
	return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

// 返信先として自動付与される先頭の宛先表記
export function stripReplyMentions(text: string): string {
	return text.replace(/^(?:@\w{1,15}\s+)+/, '').trim();
}
