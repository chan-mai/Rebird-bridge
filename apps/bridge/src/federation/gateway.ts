import { randomUUID } from 'node:crypto';
import {
	Announce,
	Create,
	Follow,
	Like,
	Mention,
	Note,
	PUBLIC_COLLECTION,
	Reject,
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
import type { MirroredPost, MirroredRepost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type {
	FediverseGateway,
	LimitedRecipients,
	ProxyActorReference,
	RemoteActor,
	RemoteFollower,
} from '../services/fediverse-gateway.ts';
import type { BridgeFederation } from './federation.ts';
import type { Context } from '@fedify/fedify';

type Recipient = Pick<RemoteActor, 'id' | 'inboxUrl'>;

export class FedifyGateway implements FediverseGateway {
	readonly #federation: BridgeFederation;
	readonly #origin: URL;

	constructor(federation: BridgeFederation, origin: string) {
		this.#federation = federation;
		this.#origin = new URL(origin);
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
		return this.#sendNote(
			proxyActor,
			post,
			recipients,
			(note, noteId, addressing) =>
				new Create({ id: new URL(`${noteId.href}#create`), ...addressing, object: note, published: note.published }),
		);
	}

	publishPostUpdate(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void> {
		const revision = post.editedAt?.epochMilliseconds ?? 0;
		return this.#sendNote(
			proxyActor,
			post,
			recipients,
			(note, noteId, addressing) =>
				new Update({ id: new URL(`${noteId.href}#updates/${revision}`), ...addressing, object: note, updated: note.updated }),
		);
	}

	async #sendNote(
		proxyActor: ProxyActor,
		post: MirroredPost,
		recipients: LimitedRecipients | undefined,
		wrap: (note: Note, noteId: URL, addressing: { actor: URL; tos: URL[]; ccs: URL[] }) => Create | Update,
	): Promise<void> {
		const ctx = this.#context();
		const actor = ctx.getActorUri(proxyActor.id);
		if (post.audience === 'limited') {
			if (recipients === undefined) throw new Error('Limited posts require recipients');
			const note = buildNote(ctx, proxyActor, post, recipients.addressees);
			const noteId = note.id;
			if (noteId === null) throw new Error('Built note has no ID');
			if (recipients.inboxes.length === 0) return;
			// 共有inbox不使用, 同一サーバの他フォロワーへの配布防止
			await ctx.sendActivity(
				{ identifier: proxyActor.id },
				recipients.inboxes.map(inbox => toRecipient({ id: inbox.actorId, inboxUrl: inbox.inboxUrl })),
				wrap(note, noteId, { actor, tos: note.toIds, ccs: [] }),
			);
			return;
		}
		const note = buildNote(ctx, proxyActor, post, []);
		const noteId = note.id;
		if (noteId === null) {
			throw new Error('Built note has no ID');
		}
		const activity = wrap(note, noteId, { actor, tos: [PUBLIC_COLLECTION], ccs: note.ccIds });
		await ctx.sendActivity({ identifier: proxyActor.id }, 'followers', activity, { preferSharedInbox: true });
		if (post.replyToActorId !== null && post.replyToInboxUrl !== null) {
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
		if (notify !== null) await ctx.sendActivity({ identifier: proxyActor.id }, toRecipient(notify), announce);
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
			new Like({
				id: new URL(`#likes/${like.id}`, actorUri),
				actor: actorUri,
				object: new URL(like.targetObjectId),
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

function toRecipient(target: Recipient): { id: URL; inboxId: URL } {
	return { id: new URL(target.id), inboxId: new URL(target.inboxUrl) };
}
