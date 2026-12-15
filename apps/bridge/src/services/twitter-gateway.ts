import type { TwitterPost, TwitterProfile, TwitterUser } from '../entities/twitter-post.ts';
import type { TwitterSessionCookies } from '../entities/twitter-session-cookies.ts';

// 操作前に照合するログイン中アカウント
export type TwitterSessionRef = { accountId: string; twitterUserId: string };

export type CreatedPost = { id: string; authorId: string };

// listLikersの取得上限, 先頭ページのみ
export const likersPageSize = 100;

// Playwright依存の分離境界
export interface TwitterGateway {
	findUserByScreenName(session: TwitterSessionRef, screenName: string): Promise<TwitterProfile | null>;
	listUserPosts(session: TwitterSessionRef, userId: string): Promise<TwitterPost[]>;
	// 直接の返信のみ
	listReplies(session: TwitterSessionRef, postId: string): Promise<TwitterPost[]>;
	// 閲覧可能なのは自分の投稿のいいねのみ
	listLikers(session: TwitterSessionRef, postId: string): Promise<TwitterProfile[]>;
	createPost(session: TwitterSessionRef, input: { text: string; inReplyToPostId: string | null }): Promise<CreatedPost>;
	// 削除済みの投稿は成功扱い
	deletePost(session: TwitterSessionRef, postId: string): Promise<void>;
	favoritePost(session: TwitterSessionRef, postId: string): Promise<void>;
	unfavoritePost(session: TwitterSessionRef, postId: string): Promise<void>;
	// ログイン情報含めブラウザプロファイルを削除
	removeProfile(accountId: string): Promise<void>;
	// 検証かcommitの失敗時は取り込み前のCookieへ復元
	importSession(accountId: string, cookies: TwitterSessionCookies, commit: (viewer: TwitterUser) => Promise<void>): Promise<TwitterUser>;
}

export type TwitterLoginState =
	| { status: 'waiting' }
	| { status: 'verifying' }
	| { status: 'completed' }
	| { status: 'failed'; error: string }
	| { status: 'cancelled' };

export type TwitterLoginFrame = { data: string; width: number; height: number };

export type TwitterLoginEvent = { type: 'state'; state: TwitterLoginState } | { type: 'frame'; frame: TwitterLoginFrame };

export type TwitterLoginInput =
	| { type: 'click'; x: number; y: number }
	| { type: 'scroll'; x: number; y: number; deltaY: number }
	| { type: 'text'; text: string }
	| { type: 'key'; key: TwitterLoginKey };

export type TwitterLoginKey = 'Enter' | 'Backspace' | 'Delete' | 'Tab' | 'Escape' | 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

export interface TwitterLogin {
	readonly accountId: string;
	state(): TwitterLoginState;
	// 戻り値はリスナー解除関数
	subscribe(listener: (event: TwitterLoginEvent) => void): () => void;
	input(input: TwitterLoginInput): Promise<void>;
	cancel(): Promise<void>;
}

export type TwitterLoginHandlers = {
	// 例外時はログイン失敗扱い
	onSignedIn: (viewer: TwitterUser) => Promise<void>;
	onClosed: (state: TwitterLoginState) => Promise<void>;
};

export interface TwitterLoginGateway {
	// 実行中のログインがあれば再利用
	start(accountId: string, handlers: TwitterLoginHandlers): TwitterLogin;
	find(accountId: string): TwitterLogin | undefined;
}
