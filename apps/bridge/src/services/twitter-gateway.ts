import type { TwitterPost, TwitterProfile, TwitterUser } from '../entities/twitter-post.ts';
import type { TwitterSessionCookies } from '../entities/twitter-session-cookies.ts';

// 操作前に照合するログイン中アカウント
export type TwitterSessionRef = { accountId: string; twitterUserId: string };

export type CreatedPost = { id: string; authorId: string };

export type MediaUpload = { data: Uint8Array; mediaType: string; description: string | null };

export type NewTwitterPost = {
	text: string;
	inReplyToPostId: string | null;
	media: readonly MediaUpload[];
	sensitive: boolean;
	quotePostUrl: string | null;
	// 編集時の直前の版のID
	editOfPostId: string | null;
};

// likerIdsはscreen name不明含む全ユーザーID, completeは最終ページまで取得済みかID不明なし
export type Likers = { likers: TwitterProfile[]; likerIds: string[]; complete: boolean };

// Playwright依存の分離境界
export interface TwitterGateway {
	findUserByScreenName(session: TwitterSessionRef, screenName: string): Promise<TwitterProfile | null>;
	listUserPosts(session: TwitterSessionRef, userId: string): Promise<TwitterPost[]>;
	// 直接の返信のみ, versionsは返信先として扱う編集前の版
	listReplies(session: TwitterSessionRef, postId: string, versions?: readonly string[]): Promise<TwitterPost[]>;
	// 閲覧可能なのは自分の投稿のいいねのみ
	listLikers(session: TwitterSessionRef, postId: string): Promise<Likers>;
	listReposters(session: TwitterSessionRef, postId: string): Promise<TwitterProfile[]>;
	// メディアのアップロード失敗時は未投稿確定
	createPost(session: TwitterSessionRef, input: NewTwitterPost): Promise<CreatedPost>;
	// リポスト済みは成功扱い
	repostPost(session: TwitterSessionRef, postId: string): Promise<void>;
	unrepostPost(session: TwitterSessionRef, postId: string): Promise<void>;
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
