import { randomUUID } from 'node:crypto';
import {
	Accept,
	Announce,
	Create,
	Delete,
	Document,
	EmojiReact,
	Follow,
	Like,
	Link,
	Mention,
	Note,
	PUBLIC_COLLECTION,
	Reject,
	Undo,
	Update,
	getActorHandle,
} from '@fedify/vocab';
import { getLogger } from '@logtape/logtape';
import { maxAttachments, stripLeadingMentions } from '../entities/fediverse-note.ts';
import { systemActorIdentifier } from './federation.ts';
import { htmlToText, removeQuoteInline } from './note-content.ts';

import type { IncomingAttachment, IncomingNote, MirroredPostReference } from '../entities/fediverse-note.ts';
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
	fediverseToTwitter: Pick<
		FediverseToTwitterService,
		| 'handleNote'
		| 'handleNoteUpdate'
		| 'isEditTarget'
		| 'handleDelete'
		| 'handleReaction'
		| 'handleUndoReaction'
		| 'handleRepost'
		| 'handleUndoRepost'
	>;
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
			let object: Awaited<ReturnType<Undo['getObject']>>;
			try {
				object = await undo.getObject(ctx);
			} catch (error) {
				logger.debug('Could not resolve the object of an Undo: {error}', { error });
				object = null;
			}
			await handleUndo(ctx, deps, actorId, object, undo.objectId);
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
			// 公開投稿のみ同期対象, 添付の外部参照解決前に判定
			if (!isPublicNote(object)) return;

			const note = await toIncomingNote(ctx, actorId, object);
			const result = await deps.fediverseToTwitter.handleNote(note);
			logger.debug('Handled note {objectId}: {outcome}', { objectId: note.objectId, outcome: result.outcome });
		})
		.on(Update, async (ctx, update) => {
			const actorId = update.actorId;
			if (actorId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
			const object = await update.getObject(ctx);
			if (!(object instanceof Note) || object.id === null) return;
			if (object.id.origin !== actorId.origin || object.attributionId?.href !== actorId.href) return;
			await handleNoteUpdate(ctx, deps, actorId, object, update.id);
		})
		.on(Announce, async (ctx, announce) => {
			const actorId = announce.actorId;
			const objectId = announce.objectId;
			if (announce.id === null || actorId === null || objectId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
			const result = await deps.fediverseToTwitter.handleRepost({
				activityId: announce.id.href,
				actorId: actorId.href,
				objectId: objectId.href,
				target: toMirroredPostReference(ctx, objectId),
				isPublic: announce.toIds.some(id => id.href === PUBLIC_COLLECTION.href),
			});
			logger.debug('Handled repost {activityId}: {outcome}', { activityId: announce.id.href, outcome: result.outcome });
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

// 公開範囲と編集同期対象の判定後に添付を解決
export async function handleNoteUpdate(
	ctx: Pick<Context<void>, 'documentLoader' | 'canonicalOrigin' | 'parseUri'>,
	deps: Pick<InboxDependencies, 'fediverseToTwitter'>,
	actorId: URL,
	object: Note,
	updateId: URL | null,
): Promise<void> {
	if (object.id === null || !isPublicNote(object) || !deps.fediverseToTwitter.isEditTarget(object.id.href, actorId.href)) return;
	const note = await toIncomingNote(ctx, actorId, object);
	// IDのないUpdateは編集時刻で識別
	const activityId = updateId?.href ?? `${note.objectId}#updates/${object.updated?.epochMilliseconds ?? 0}`;
	const result = await deps.fediverseToTwitter.handleNoteUpdate(note, activityId);
	logger.debug('Handled note update {objectId}: {outcome}', { objectId: note.objectId, outcome: result.outcome });
}

function isPublicNote(note: Note): boolean {
	return note.toIds.some(id => id.href === PUBLIC_COLLECTION.href);
}

// 取得できない元のActivityは参照先IDと送信者で保存済みの操作と照合
export async function handleUndo(
	ctx: Pick<Context<void>, 'parseUri'>,
	deps: Pick<InboxDependencies, 'followers' | 'fediverseToTwitter'>,
	actorId: URL,
	object: unknown,
	objectId: URL | null,
): Promise<void> {
	if (object instanceof Follow) {
		if (object.actorId?.href !== actorId.href) return;
		const target = ctx.parseUri(object.objectId);
		if (target?.type === 'actor') deps.followers.remove(target.identifier, actorId.href);
	} else if (object instanceof Like || object instanceof EmojiReact) {
		if (object.id === null || object.actorId?.href !== actorId.href) return;
		await deps.fediverseToTwitter.handleUndoReaction(object.id.href, actorId.href);
	} else if (object instanceof Announce) {
		if (object.id === null || object.actorId?.href !== actorId.href) return;
		await deps.fediverseToTwitter.handleUndoRepost(object.id.href, actorId.href);
	} else if (object === null && objectId !== null && objectId.origin === actorId.origin) {
		deps.followers.removeByFollowActivity(actorId.href, objectId.href);
		// 操作の種類と利用者の一致はサービス側で確認
		await deps.fediverseToTwitter.handleUndoReaction(objectId.href, actorId.href);
		await deps.fediverseToTwitter.handleUndoRepost(objectId.href, actorId.href);
	}
}

async function handleReaction(ctx: Context<void>, reaction: Like | EmojiReact, deps: InboxDependencies): Promise<void> {
	const actorId = reaction.actorId;
	if (reaction.id === null || actorId === null || actorId.origin === new URL(ctx.canonicalOrigin).origin) return;
	const target = toMirroredPostReference(ctx, reaction.objectId);
	if (target === null) return;
	const result = await deps.fediverseToTwitter.handleReaction({ activityId: reaction.id.href, actorId: actorId.href, target });
	logger.debug('Handled reaction {activityId}: {outcome}', { activityId: reaction.id.href, outcome: result.outcome });
}

function toMirroredPostReference(ctx: Pick<Context<void>, 'parseUri'>, uri: URL | null): MirroredPostReference | null {
	const parsed = ctx.parseUri(uri);
	if (parsed?.type !== 'object' || parsed.class !== Note) return null;
	const { identifier, twitterPostId } = parsed.values;
	if (identifier === undefined || twitterPostId === undefined) return null;
	return { proxyActorId: identifier, twitterPostId };
}

export async function toIncomingNote(
	ctx: Pick<Context<void>, 'documentLoader' | 'canonicalOrigin' | 'parseUri'>,
	actorId: URL,
	note: Note,
): Promise<IncomingNote> {
	const attachments: IncomingAttachment[] = [];
	// 上限超過時は外部取得せず同期対象外
	const references = await countAttachmentReferences(note);
	let hasUnsupportedAttachments = references > maxAttachments;
	if (!hasUnsupportedAttachments && references > 0) {
		let resolved = 0;
		for await (const attachment of note.getAttachments({ documentLoader: ctx.documentLoader, suppressError: true })) {
			resolved++;
			const url = attachment instanceof Document ? toUrl(attachment.url) : null;
			if (!(attachment instanceof Document) || url?.protocol !== 'https:') {
				hasUnsupportedAttachments = true;
				continue;
			}
			const description = attachment.name?.toString().trim() ?? '';
			attachments.push({ url: url.href, mediaType: attachment.mediaType, description: description === '' ? null : description });
		}
		// 取得に失敗した参照
		if (resolved < references) hasUnsupportedAttachments = true;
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
	const quoteId = note.quoteId ?? note.quoteUrl;
	const content = note.content;
	// 引用非対応実装向けの引用先表示を除去
	const html = content === null ? '' : quoteId === null ? content.toString() : removeQuoteInline(content.toString());
	return {
		objectId: note.id?.href ?? '',
		actorId: actorId.href,
		text: stripLeadingMentions(htmlToText(html), localMentions),
		isPublic: isPublicNote(note),
		isReply: note.replyTargetId !== null,
		replyTarget: toMirroredPostReference(ctx, note.replyTargetId),
		quote: quoteId === null ? null : { objectId: quoteId.href, mirrored: toMirroredPostReference(ctx, quoteId) },
		attachments,
		hasUnsupportedAttachments,
		sensitive: note.sensitive === true,
		hasExternalMentions,
		publishedAt: note.published,
		updatedAt: note.updated,
	};
}

// 埋め込みとURL参照を含む添付の件数, 外部取得なし
async function countAttachmentReferences(note: Note): Promise<number> {
	const [expanded] = (await note.toJsonLd({ format: 'expand' })) as Record<string, unknown>[];
	const values = expanded?.[attachmentPropertyIri];
	return Array.isArray(values) ? values.length : 0;
}

const attachmentPropertyIri = 'https://www.w3.org/ns/activitystreams#attachment';

function toUrl(value: URL | Link | null): URL | null {
	if (value instanceof Link) return value.href;
	return value;
}
