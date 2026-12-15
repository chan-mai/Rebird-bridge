import type { TwitterPost, TwitterPublicProfile } from '../entities/twitter-post.ts';

// restrictedは非公開等で閲覧不可, 削除有無は不明
export type PostAvailability = 'available' | 'not_found' | 'restricted';

// ログイン不要の取得経路, fxtwitter依存の分離境界
export interface TwitterPublicGateway {
	// 存在しないアカウントはnull
	findProfile(twitterUserId: string): Promise<TwitterPublicProfile | null>;
	findProfileByScreenName(screenName: string): Promise<TwitterPublicProfile | null>;
	// 対象アカウント以外が作成した投稿は除外
	listPosts(profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): Promise<TwitterPost[]>;
	// 取得失敗時は例外
	checkPost(postId: string): Promise<PostAvailability>;
}
