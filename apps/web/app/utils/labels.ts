import type { ErrorCode, FediverseAccount, FollowState, MirroredPost, TwitterAccount, TwitterAction } from '@rebird/contracts';

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
type Label = { label: string; tone: Tone };

export const fediverseAccountStatusLabels: Record<FediverseAccount['status'], Label> = {
	pending_verification: { label: '認証待ち', tone: 'warning' },
	verified: { label: '認証済み', tone: 'success' },
};

export const twitterAccountStatusLabels: Record<TwitterAccount['status'], Label> = {
	active: { label: 'ログイン中', tone: 'success' },
	expired: { label: '再ログインが必要', tone: 'danger' },
};

export const followStateLabels: Record<FollowState, Label> = {
	none: { label: '未フォロー', tone: 'neutral' },
	requested: { label: '承認待ち', tone: 'warning' },
	accepted: { label: 'フォロー済み', tone: 'success' },
	rejected: { label: '拒否', tone: 'danger' },
};

export const mirroredPostStatusLabels: Record<MirroredPost['status'], Label> = {
	pending: { label: '配送待ち', tone: 'info' },
	delivered: { label: '配送済み', tone: 'success' },
};

export const twitterActionKindLabels: Record<TwitterAction['kind'], string> = {
	post: '投稿',
	reply: '返信',
	like: 'いいね',
	repost: 'リポスト',
	edit: '編集',
};

export const twitterActionStatusLabels: Record<TwitterAction['status'], Label> = {
	in_progress: { label: '処理中', tone: 'info' },
	succeeded: { label: '完了', tone: 'success' },
	failed: { label: '失敗', tone: 'danger' },
	unknown: { label: '結果不明', tone: 'warning' },
	undone: { label: '取り消し済み', tone: 'neutral' },
};

export const errorCodeMessages: Record<ErrorCode, string> = {
	invalid_request: '入力内容に誤りがあります',
	unauthorized: 'サインインが必要です',
	not_found: '対象が見つかりません',
	conflict: '既に他のアカウントで使用されています',
	invalid_state: '現在の状態ではこの操作を実行できません',
	verification_failed: '認証コードが正しくないか、有効期限が切れています',
	too_many_requests: '操作の間隔が短すぎます。しばらく待ってから再度実行してください',
	fediverse_lookup_failed: 'Fediverseアカウントを取得できません',
	twitter_unavailable: 'Twitterに接続できません',
	twitter_session_invalid: 'CookieでTwitterへのログインを確認できませんでした',
	internal_error: 'Bridge Serverでエラーが発生しました',
};
