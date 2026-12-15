import { Mention, Note, PUBLIC_COLLECTION } from '@fedify/vocab';
import { mentionHtml, textToHtml } from './note-content.ts';

import type { MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { Context } from '@fedify/fedify';

// limited投稿はフォロワーコレクションを含めず, 共有inbox経由の配布防止
export function buildNote(ctx: Context<void>, actor: ProxyActor, post: MirroredPost, recipients: readonly string[]): Note {
	const replyTo = toReplyTarget(post);
	const addressing =
		post.audience === 'limited'
			? { tos: recipients.map(recipient => new URL(recipient)) }
			: { to: PUBLIC_COLLECTION, ccs: [ctx.getFollowersUri(actor.id), ...(replyTo === null ? [] : [new URL(replyTo.actorId)])] };
	const content = textToHtml(post.text);
	return new Note({
		id: ctx.getObjectUri(Note, { identifier: actor.id, twitterPostId: post.twitterPostId }),
		attribution: ctx.getActorUri(actor.id),
		...addressing,
		...(replyTo === null
			? { content }
			: {
					replyTarget: new URL(replyTo.objectId),
					tags: [new Mention({ href: new URL(replyTo.actorId), name: replyTo.handle })],
					content: content.replace(/^<p>/, `<p>${mentionHtml(replyTo.actorId, replyTo.handle)} `),
				}),
		mediaType: 'text/html',
		url: new URL(`https://x.com/i/status/${encodeURIComponent(post.twitterPostId)}`),
		published: post.publishedAt,
	});
}

function toReplyTarget(post: MirroredPost): { objectId: string; actorId: string; handle: string } | null {
	if (post.replyToObjectId === null || post.replyToActorId === null || post.replyToActorHandle === null) return null;
	return { objectId: post.replyToObjectId, actorId: post.replyToActorId, handle: post.replyToActorHandle };
}
