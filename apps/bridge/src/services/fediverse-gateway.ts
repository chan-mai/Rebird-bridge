import type { MirroredLike } from '../entities/mirrored-like.ts';
import type { DeliveryTarget, MirroredPost, MirroredRepost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';

export type RemoteActor = {
	id: string;
	handle: string;
	inboxUrl: string;
};

export type RemoteFollower = { actorId: string; inboxUrl: string; followActivityId: string };

export type ProxyActorReference = { actorId: string; handle: string };

// limited投稿の宛先, 配送先は宛先のうちフォロー中のアクター
export type LimitedRecipients = { addressees: readonly string[]; inboxes: readonly Pick<RemoteFollower, 'actorId' | 'inboxUrl'>[] };

// addresseesはlimited投稿の宛先, targets未指定時は現在のフォロワーへ配送
export type DeletionDelivery = { addressees: readonly string[]; targets: readonly DeliveryTarget[] | undefined };

// Fedify依存の分離境界
export interface FediverseGateway {
	resolveActor(handle: string): Promise<RemoteActor>;
	// システムアクタから送信
	sendDirectMessage(target: RemoteActor, text: string): Promise<void>;
	// 戻り値はFollowのActivity ID
	follow(target: Pick<RemoteActor, 'id' | 'inboxUrl'>): Promise<string>;
	unfollow(target: Pick<RemoteActor, 'id' | 'inboxUrl'>, followActivityId: string): Promise<void>;
	// limited投稿はrecipients必須
	publishPost(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void>;
	// 編集後の内容をCreateと同じ宛先へ送信
	publishPostUpdate(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void>;
	// limitedのリポストはrecipients必須
	publishRepost(proxyActor: ProxyActor, repost: MirroredRepost, recipients?: LimitedRecipients): Promise<void>;
	// Proxy Actorが配送する投稿のNote ID
	postObjectId(proxyActorId: string, twitterPostId: string): string;
	// 返信は返信先の投稿者へも送信
	deletePost(proxyActor: ProxyActor, post: MirroredPost, delivery: DeletionDelivery): Promise<void>;
	// Bridge経由の投稿へのいいね, 投稿者のみへ送信
	publishLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void>;
	undoLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void>;
	// プロフィール変更をフォロワーへ通知
	updateProxyActor(proxyActor: ProxyActor): Promise<void>;
	rejectFollower(proxyActor: ProxyActor, follower: RemoteFollower): Promise<void>;
	describeProxyActor(proxyActor: ProxyActor): ProxyActorReference;
	// Proxy Actorハンドルの@以降
	handleHost(): string;
}
