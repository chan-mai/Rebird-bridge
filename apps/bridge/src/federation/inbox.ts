import { randomUUID } from 'node:crypto';
import {
	Accept,
	Create,
	Delete,
	EmojiReact,
	Follow,
	Like,
	Mention,
	Note,
	PUBLIC_COLLECTION,
	Reject,
	Undo,
	getActorHandle,
} from '@fedify/vocab';
import { getLogger } from '@logtape/logtape';
import { stripLeadingMentions } from '../entities/fediverse-note.ts';
import { systemActorIdentifier } from './federation.ts';
import { htmlToText } from './note-content.ts';

import type { IncomingNote, MirroredPostReference } from '../entities/fediverse-note.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { FediverseAccountService } from '../services/fediverse-account-service.ts';
import type { FediverseToTwitterService } from '../services/fediverse-to-twitter-service.ts';
import type { FollowDecision, ProxyActorFollowService } from '../services/proxy-actor-follow-service.ts';
import type { BridgeInboxListeners } from './federation.ts';
import type { Context } from '@fedify/fedify';

const logger = getLogger(['rebird', 'inbox']);

export type InboxDependencies = {
	followers: FollowerRepository;
	proxyActorFollows: Pick<ProxyActorFollowService, 'decide' | 'inviteToSignUp'>;
	fediverseAccounts: Pick<FediverseAccountService, 'recordFollowResponse'>;
	fediverseToTwitter: Pick<FediverseToTwitterService, 'handleNote' | 'handleDelete' | 'handleReaction' | 'handleUndoReaction'>;
};

// 署名と送信者Actor一致はFedify側で検証済み
export function registerInboxListeners(inboxListeners: BridgeInboxListeners, deps: InboxDependencies): void {
	inboxListeners
		.on(Follow, async (ctx, follow) => {
			if (follow.id === null || follow.actorId === null) return;
			const target = ctx.parseUri(follow.objectId);
			if (target?.type !== 'actor') return;
			const follower = await follow.getActor(ctx);
			if (follower === null || follower.id?.href !== follow.actorId.href || follower.inboxId === null) return;

			const actorUri = ctx.getActorUri(target.identifier);
			const decision: FollowDecision =
				target.identifier === systemActorIdentifier
					? { outcome: 'rejected', reason: 'unknown_proxy_actor' }
					: deps.proxyActorFollows.decide({
							proxyActorId: target.identifier,
							actorId: follower.id.href,
							inboxUrl: follower.inboxId.href,
							sharedInboxUrl: follower.endpoints?.sharedInbox?.href ?? null,
							followActivityId: follow.id.href,
						});
			if (decision.outcome === 'accepted') {
				await ctx.sendActivity(
					{ identifier: target.identifier },
					follower,
					new Accept({ id: new URL(`#accepts/${randomUUID()}`, actorUri), actor: actorUri, object: follow }),
				);
				return;
			}
			if (decision.reason === 'unknown_proxy_actor' && target.identifier !== systemActorIdentifier) return;
			await ctx.sendActivity(
				{ identifier: target.identifier },
				follower,
				new Reject({ id: new URL(`#rejects/${randomUUID()}`, actorUri), actor: actorUri, object: follow }),
			);
			if (decision.reason !== 'not_linked') return;
			let handle: string;
			try {
				handle = await getActorHandle(follower);
			} catch (error) {
				logger.warn('Could not resolve the handle of {actorId}: {error}', { actorId: follower.id.href, error });
				return;
			}
			await deps.proxyActorFollows.inviteToSignUp({ id: follower.id.href, handle, inboxUrl: follower.inboxId.href });
		})
		.on(Undo, async (ctx, undo) => {
			const actorId = undo.actorId;
			if (actorId === null) return;
			const object = await undo.getObject(ctx);
			if (object instanceof Follow) {
				if (object.actorId?.href !== actorId.href) return;
				const target = ctx.parseUri(object.objectId);
				if (target?.type === 'actor') deps.followers.remove(target.identifier, actorId.href);
			} else if (object instanceof Like || object instanceof EmojiReact) {
				if (object.id === null || object.actorId?.href !== actorId.href) return;
				await deps.fediverseToTwitter.handleUndoReaction(object.id.href, actorId.href);
			}
		})
		.on(Accept, (_ctx, accept) => {
			if (accept.actorId === null || accept.objectId === null) return;
			deps.fediverseAccounts.recordFollowResponse(accept.objectId.href, accept.actorId.href, true);
		})
		.on(Reject, (_ctx, reject) => {
			if (reject.actorId === null || reject.objectId === null) return;
			deps.fediverseAccounts.recordFollowResponse(reject.objectId.href, reject.actorId.href, false);
		})
		.on(Create, async (ctx, create) => {
			const actorId = create.actorId;
			if (actorId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
			const object = await create.getObject(ctx);
			if (!(object instanceof Note) || object.id === null) return;
			// Object IDのオリジンか作成者が送信者と不一致時は除外
			if (object.id.origin !== actorId.origin || object.attributionId?.href !== actorId.href) return;

			const note = await toIncomingNote(ctx, actorId, object);
			const result = await deps.fediverseToTwitter.handleNote(note);
			logger.debug('Handled note {objectId}: {outcome}', { objectId: note.objectId, outcome: result.outcome });
		})
		.on(Delete, async (ctx, deletion) => {
			const actorId = deletion.actorId;
			const objectId = deletion.objectId;
			if (actorId === null || objectId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
			// 送信者と別オリジンのObjectは除外
			if (objectId.origin !== actorId.origin) return;
			await deps.fediverseToTwitter.handleDelete(objectId.href, actorId.href);
		})
		.on(Like, (ctx, like) => handleReaction(ctx, like, deps))
		.on(EmojiReact, (ctx, reaction) => handleReaction(ctx, reaction, deps))
		.onError((_ctx, error) => {
			logger.error('Failed to process an inbox activity: {error}', { error });
		});
}

async function handleReaction(ctx: Context<void>, reaction: Like | EmojiReact, deps: InboxDependencies): Promise<void> {
	const actorId = reaction.actorId;
	if (reaction.id === null || actorId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
	const target = toMirroredPostReference(ctx, reaction.objectId);
	if (target === null) return;
	const result = await deps.fediverseToTwitter.handleReaction({ activityId: reaction.id.href, actorId: actorId.href, target });
	logger.debug('Handled reaction {activityId}: {outcome}', { activityId: reaction.id.href, outcome: result.outcome });
}

function toMirroredPostReference(ctx: Context<void>, uri: URL | null): MirroredPostReference | null {
	const parsed = ctx.parseUri(uri);
	if (parsed?.type !== 'object' || parsed.class !== Note) return null;
	const { identifier, twitterPostId } = parsed.values;
	if (identifier === undefined || twitterPostId === undefined) return null;
	return { proxyActorId: identifier, twitterPostId };
}

async function toIncomingNote(ctx: Context<void>, actorId: URL, note: Note): Promise<IncomingNote> {
	let hasAttachments = false;
	for await (const _attachment of note.getAttachments({ documentLoader: ctx.documentLoader, suppressError: true })) {
		hasAttachments = true;
		break;
	}
	const localOrigin = new URL(ctx.canonicalOrigin).origin;
	let hasExternalMentions = false;
	// 返信時に本文先頭へ付く宛先表記の候補
	const localMentions: string[] = [];
	for await (const tag of note.getTags({ documentLoader: ctx.documentLoader, suppressError: true })) {
		if (!(tag instanceof Mention)) continue;
		if (tag.href?.origin === localOrigin) {
			if (tag.name !== null) {
				const name = tag.name.toString();
				localMentions.push(name, name.replace(/^(@[^@]+)@.+$/, '$1'));
			}
		} else {
			hasExternalMentions = true;
		}
	}
	const content = note.content;
	const text = content === null ? '' : htmlToText(content.toString());
	return {
		objectId: note.id?.href ?? '',
		actorId: actorId.href,
		text: stripLeadingMentions(text, localMentions),
		isPublic: note.toIds.some(id => id.href === PUBLIC_COLLECTION.href),
		isReply: note.replyTargetId !== null,
		replyTarget: toMirroredPostReference(ctx, note.replyTargetId),
		isQuote: note.quoteId !== null || note.quoteUrl !== null,
		hasAttachments,
		hasExternalMentions,
		publishedAt: note.published,
	};
}
