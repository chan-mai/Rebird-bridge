import type { MirroredMedia } from './mirrored-post.ts';

export type TwitterPost = {
	// fxtwitterのリポストはリポスト元のID
	id: string;
	// 編集済みは初版のID, 未編集はidと同一
	initialPostId: string;
	authorId: string;
	authorProtected: boolean;
	text: string;
	createdAt: Temporal.Instant;
	isReply: boolean;
	media: MirroredMedia[];
	sensitive: boolean;
	quote: TwitterQuote | null;
	repost: TwitterRepost | null;
};

// 引用先を取得できない時はpostがnull
export type TwitterQuote = { id: string; post: TwitterPost | null };

// リポスト元を取得できない時はpostがnull, IDも不明な時はidがnull, fxtwitterはリポスト時刻不明
export type TwitterRepost = { id: string | null; post: TwitterPost | null; repostedAt: Temporal.Instant | null };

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

export type TwitterPostSkipReason = 'not_author' | 'protected' | 'reply' | 'repost' | 'empty' | 'published_before_sync';

export function getMirrorSkipReason(
	post: TwitterPost,
	twitterUserId: string,
	syncStartedAt: Temporal.Instant | null,
	audience: PostAudience,
): TwitterPostSkipReason | null {
	if (post.authorId !== twitterUserId) return 'not_author';
	if (post.authorProtected && audience === 'public') return 'protected';
	if (post.repost !== null) return 'repost';
	if (post.isReply) return 'reply';
	if (!hasContent(post.text, post)) return 'empty';
	// 編集後の版は初版の投稿時刻で判定
	const publishedAt = post.initialPostId === post.id ? post.createdAt : twitterPostIdInstant(post.initialPostId);
	if (syncStartedAt === null || Temporal.Instant.compare(publishedAt, syncStartedAt) < 0) return 'published_before_sync';
	return null;
}

export function hasContent(text: string, post: Pick<TwitterPost, 'media' | 'quote'>): boolean {
	return text.trim() !== '' || post.media.length > 0 || post.quote !== null;
}

const snowflakeEpochMs = 1288834974657n;

// Snowflake ID形式, 64ビット符号なし整数の範囲
export function isTwitterPostId(id: string): boolean {
	return /^[0-9]{1,20}$/.test(id) && BigInt(id) <= 0xffff_ffff_ffff_ffffn;
}

// Snowflake ID上位ビットの作成時刻
export function twitterPostIdInstant(id: string): Temporal.Instant {
	return Temporal.Instant.fromEpochMilliseconds(Number((BigInt(id) >> 22n) + snowflakeEpochMs));
}

// 引用時のattachment_urlとして使用可能な形式
export function twitterStatusUrl(screenName: string | null, twitterPostId: string): string {
	const id = encodeURIComponent(twitterPostId);
	return screenName === null ? `https://x.com/i/web/status/${id}` : `https://x.com/${encodeURIComponent(screenName)}/status/${id}`;
}

export function normalizePostText(text: string): string {
	return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

// 返信先として自動付与される先頭の宛先表記
export function stripReplyMentions(text: string): string {
	return text.replace(/^(?:@\w{1,15}(?:\s+|$))+/, '').trim();
}
