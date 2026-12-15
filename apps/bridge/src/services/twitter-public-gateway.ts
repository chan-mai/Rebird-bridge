import type { TwitterPost, TwitterPublicProfile } from '../entities/twitter-post.ts';

// ログイン不要の取得経路, fxtwitter依存の分離境界
export interface TwitterPublicGateway {
	// 存在しないアカウントはnull
	findProfile(twitterUserId: string): Promise<TwitterPublicProfile | null>;
	findProfileByScreenName(screenName: string): Promise<TwitterPublicProfile | null>;
	// 対象アカウント以外が作成した投稿は除外
	listPosts(profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): Promise<TwitterPost[]>;
}
