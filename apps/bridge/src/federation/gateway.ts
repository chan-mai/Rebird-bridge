import { randomUUID } from 'node:crypto';
import {
	Announce,
	Create,
	Delete,
	Follow,
	Like,
	Mention,
	Note,
	PUBLIC_COLLECTION,
	Reject,
	Tombstone,
	Undo,
	Update,
	getActorHandle,
	isActor,
} from '@fedify/vocab';
import { ServiceError } from '../services/errors.ts';
import { buildProxyActor, systemActorIdentifier } from './federation.ts';
import { escapeHtml, mentionHtml } from './note-content.ts';
import { buildNote } from './notes.ts';

import type { MirroredLike } from '../entities/mirrored-like.ts';
import type { DeliveryTarget, MirroredPost, MirroredRepost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type {
	DeletionDelivery,
	FediverseGateway,
	LimitedRecipients,
	ProxyActorReference,
	RemoteActor,
	RemoteFollower,
} from '../services/fediverse-gateway.ts';
import type { BridgeFederation } from './federation.ts';
import type { Context } from '@fedify/fedify';
import type { Activity } from '@fedify/vocab';

type Recipient = Pick<RemoteActor, 'id' | 'inboxUrl'>;

export class FedifyGateway implements FediverseGateway {
	readonly #federation: BridgeFederation;
	readonly #origin: URL;
	readonly #followers: Pick<FollowerRepository, 'find'>;

	constructor(federation: BridgeFederation, origin: string, followers: Pick<FollowerRepository, 'find'>) {
		this.#federation = federation;
		this.#origin = new URL(origin);
		this.#followers = followers;
	}

	async resolveActor(handle: string): Promise<RemoteActor> {
		const ctx = this.#context();
		const normalized = handle.startsWith('@') ? handle : `@${handle}`;
		let object: Awaited<ReturnType<Context<void>['lookupObject']>>;
		try {
			object = await ctx.lookupObject(normalized);
		} catch (error) {
			throw new ServiceError('fediverse_lookup_failed', 'Could not look up the fediverse account', { cause: error });
		}
		if (!isActor(object) || object.id === null || object.inboxId === null) {
			throw new ServiceError('fediverse_lookup_failed', 'The handle does not refer to an ActivityPub actor');
		}
		if (object.id.origin === this.#origin.origin) {
			throw new ServiceError('fediverse_lookup_failed', 'Actors managed by this bridge cannot be linked');
		}
		return {
			id: object.id.href,
			handle: await getActorHandle(object),
			inboxUrl: object.inboxId.href,
		};
	}

	// DM扱い, 宛先以外に非公開
	async sendDirectMessage(target: RemoteActor, text: string): Promise<void> {
		const ctx = this.#context();
		const sender = ctx.getActorUri(systemActorIdentifier);
		const recipient = new URL(target.id);
		const noteId = new URL(`${sender.href}/messages/${randomUUID()}`);
		const published = Temporal.Now.instant();
		const mention = mentionHtml(target.id, target.handle);
		const body = text.split('\n').map(escapeHtml).join('<br>');
		const note = new Note({
			id: noteId,
			attribution: sender,
			to: recipient,
			tags: [new Mention({ href: recipient, name: target.handle })],
			content: `<p>${mention} ${body}</p>`,
			mediaType: 'text/html',
			published,
		});
		await ctx.sendActivity(
			{ identifier: systemActorIdentifier },
			toRecipient(target),
			new Create({ id: new URL(`${noteId.href}/activity`), actor: sender, object: note, to: recipient, published }),
		);
	}

	async follow(target: Recipient): Promise<string> {
		const ctx = this.#context();
		const actorUri = ctx.getActorUri(systemActorIdentifier);
		const followId = new URL(`#follows/${randomUUID()}`, actorUri);
		await ctx.sendActivity(
			{ identifier: systemActorIdentifier },
			toRecipient(target),
			new Follow({ id: followId, actor: actorUri, object: new URL(target.id) }),
		);
		return followId.href;
	}

	async unfollow(target: Recipient, followActivityId: string): Promise<void> {
		const ctx = this.#context();
		const actorUri = ctx.getActorUri(systemActorIdentifier);
		await ctx.sendActivity(
			{ identifier: systemActorIdentifier },
			toRecipient(target),
			new Undo({
				id: new URL(`#undo/${randomUUID()}`, actorUri),
				actor: actorUri,
				object: new Follow({ id: new URL(followActivityId), actor: actorUri, object: new URL(target.id) }),
			}),
		);
	}

	publishPost(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void> {
		return this.#sendNoteActivity(
			proxyActor,
			post,
			recipients?.addressees ?? [],
			currentTargets(post, recipients),
			(note, noteId, actorUri) =>
				new Create({
					id: new URL(`${noteId.href}#create`),
					actor: actorUri,
					object: note,
					tos: note.toIds,
					ccs: note.ccIds,
					published: note.published,
				}),
		);
	}

	publishPostUpdate(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void> {
		const revision = post.editedAt?.epochMilliseconds ?? 0;
		return this.#sendNoteActivity(
			proxyActor,
			post,
			recipients?.addressees ?? [],
			currentTargets(post, recipients),
			(note, noteId, actorUri) =>
				new Update({
					id: new URL(`${noteId.href}#updates/${revision}`),
					actor: actorUri,
					object: note,
					tos: note.toIds,
					ccs: note.ccIds,
					updated: note.updated,
				}),
		);
	}

	deletePost(proxyActor: ProxyActor, post: MirroredPost, delivery: DeletionDelivery): Promise<void> {
		return this.#sendNoteActivity(
			proxyActor,
			post,
			delivery.addressees,
			delivery.targets ?? (post.audience === 'limited' ? [] : 'followers'),
			(note, noteId, actorUri) =>
				new Delete({
					id: new URL(`${noteId.href}#delete`),
					actor: actorUri,
					object: new Tombstone({ id: noteId }),
					tos: note.toIds,
					ccs: note.ccIds,
				}),
		);
	}

	// targetsは配送先, followers指定時は現在のフォロワー
	async #sendNoteActivity(
		proxyActor: ProxyActor,
		post: MirroredPost,
		addressees: readonly string[],
		targets: readonly DeliveryTarget[] | 'followers',
		buildActivity: (note: Note, noteId: URL, actorUri: URL) => Activity,
	): Promise<void> {
		const ctx = this.#context();
		const note = buildNote(ctx, proxyActor, post, addressees);
		const noteId = note.id;
		if (noteId === null) throw new Error('Built note has no ID');
		const activity = buildActivity(note, noteId, ctx.getActorUri(proxyActor.id));
		if (post.audience === 'limited') {
			if (targets === 'followers' || targets.length === 0) return;
			// 共有inbox不使用, 同一サーバの他フォロワーへの配布防止
			await ctx.sendActivity(
				{ identifier: proxyActor.id },
				targets.map(target => toRecipient({ id: target.actorId, inboxUrl: target.inboxUrl })),
				activity,
			);
			return;
		}
		if (targets === 'followers') {
			await ctx.sendActivity({ identifier: proxyActor.id }, 'followers', activity, { preferSharedInbox: true });
		} else if (targets.length > 0) {
			await ctx.sendActivity(
				{ identifier: proxyActor.id },
				targets.map(target => ({
					...toRecipient({ id: target.actorId, inboxUrl: target.inboxUrl }),
					endpoints: { sharedInbox: target.sharedInboxUrl === null ? null : new URL(target.sharedInboxUrl) },
				})),
				activity,
				{ preferSharedInbox: true },
			);
		}
		const isFollower = (actorId: string) => this.#followers.find(proxyActor.id, actorId) !== undefined;
		if (
			post.replyToActorId !== null &&
			post.replyToInboxUrl !== null &&
			!isReachedByFollowerDelivery(post.replyToActorId, targets, isFollower)
		) {
			await ctx.sendActivity(
				{ identifier: proxyActor.id },
				toRecipient({ id: post.replyToActorId, inboxUrl: post.replyToInboxUrl }),
				activity,
			);
		}
	}

	async publishRepost(proxyActor: ProxyActor, repost: MirroredRepost, recipients?: LimitedRecipients): Promise<void> {
		if (repost.objectId === null) throw new Error('Skipped reposts have no object');
		const ctx = this.#context();
		const actor = ctx.getActorUri(proxyActor.id);
		const base = { id: new URL(`#announces/${repost.id}`, actor), actor, object: new URL(repost.objectId), published: repost.createdAt };
		if (repost.audience === 'limited') {
			if (recipients === undefined) throw new Error('Limited reposts require recipients');
			if (recipients.inboxes.length === 0) return;
			await ctx.sendActivity(
				{ identifier: proxyActor.id },
				recipients.inboxes.map(inbox => toRecipient({ id: inbox.actorId, inboxUrl: inbox.inboxUrl })),
				new Announce({ ...base, tos: recipients.addressees.map(addressee => new URL(addressee)) }),
			);
			return;
		}
		const notify =
			repost.notifyActorId === null || repost.notifyInboxUrl === null
				? null
				: { id: repost.notifyActorId, inboxUrl: repost.notifyInboxUrl };
		const announce = new Announce({
			...base,
			to: PUBLIC_COLLECTION,
			ccs: [ctx.getFollowersUri(proxyActor.id), ...(notify === null ? [] : [new URL(notify.id)])],
		});
		await ctx.sendActivity({ identifier: proxyActor.id }, 'followers', announce, { preferSharedInbox: true });
		const isFollower = (actorId: string) => this.#followers.find(proxyActor.id, actorId) !== undefined;
		if (notify !== null && !isReachedByFollowerDelivery(notify.id, 'followers', isFollower)) {
			await ctx.sendActivity({ identifier: proxyActor.id }, toRecipient(notify), announce);
		}
	}

	postObjectId(proxyActorId: string, twitterPostId: string): string {
		return this.#context().getObjectUri(Note, { identifier: proxyActorId, twitterPostId }).href;
	}

	async publishLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		const ctx = this.#context();
		const actorUri = ctx.getActorUri(proxyActor.id);
		await ctx.sendActivity(
			{ identifier: proxyActor.id },
			toRecipient({ id: like.targetActorId, inboxUrl: like.targetInboxUrl }),
			buildLike(actorUri, like),
		);
	}

	async undoLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		const ctx = this.#context();
		const actorUri = ctx.getActorUri(proxyActor.id);
		await ctx.sendActivity(
			{ identifier: proxyActor.id },
			toRecipient({ id: like.targetActorId, inboxUrl: like.targetInboxUrl }),
			new Undo({
				id: new URL(`#likes/${like.id}/undo`, actorUri),
				actor: actorUri,
				object: buildLike(actorUri, like),
				to: new URL(like.targetActorId),
			}),
		);
	}

	async updateProxyActor(proxyActor: ProxyActor): Promise<void> {
		const ctx = this.#context();
		const actor = await buildProxyActor(ctx, proxyActor);
		const actorUri = ctx.getActorUri(proxyActor.id);
		await ctx.sendActivity(
			{ identifier: proxyActor.id },
			'followers',
			new Update({ id: new URL(`#updates/${randomUUID()}`, actorUri), actor: actorUri, object: actor, to: PUBLIC_COLLECTION }),
			{ preferSharedInbox: true },
		);
	}

	// 承認済みFollowのRejectによるフォロー解除
	async rejectFollower(proxyActor: ProxyActor, follower: RemoteFollower): Promise<void> {
		const ctx = this.#context();
		const actorUri = ctx.getActorUri(proxyActor.id);
		await ctx.sendActivity(
			{ identifier: proxyActor.id },
			{ id: new URL(follower.actorId), inboxId: new URL(follower.inboxUrl) },
			new Reject({
				id: new URL(`#rejects/${randomUUID()}`, actorUri),
				actor: actorUri,
				object: new Follow({ id: new URL(follower.followActivityId), actor: new URL(follower.actorId), object: actorUri }),
			}),
		);
	}

	describeProxyActor(proxyActor: ProxyActor): ProxyActorReference {
		const ctx = this.#context();
		return { actorId: ctx.getActorUri(proxyActor.id).href, handle: `@${proxyActor.username}@${ctx.host}` };
	}

	handleHost(): string {
		return this.#context().host;
	}

	#context(): Context<void> {
		return this.#federation.createContext(this.#origin, undefined);
	}
}

// CreateとUpdateの配送先, limited投稿は宛先のうちフォロー中のアクター
function currentTargets(post: MirroredPost, recipients: LimitedRecipients | undefined): readonly DeliveryTarget[] | 'followers' {
	if (post.audience !== 'limited') return 'followers';
	if (recipients === undefined) throw new Error('Limited posts require recipients');
	return recipients.inboxes.map(inbox => ({ ...inbox, sharedInboxUrl: null }));
}

// 返信先や通知先がフォロワー配送に含まれるか, 重複配送防止用
export function isReachedByFollowerDelivery(
	actorId: string,
	targets: readonly DeliveryTarget[] | 'followers',
	isFollower: (actorId: string) => boolean,
): boolean {
	return targets === 'followers' ? isFollower(actorId) : targets.some(target => target.actorId === actorId);
}

function toRecipient(target: Recipient): { id: URL; inboxId: URL } {
	return { id: new URL(target.id), inboxId: new URL(target.inboxUrl) };
}

function buildLike(actorUri: URL, like: MirroredLike): Like {
	return new Like({
		id: new URL(`#likes/${like.id}`, actorUri),
		actor: actorUri,
		object: new URL(like.targetObjectId),
		to: new URL(like.targetActorId),
	});
}
