import { Image, Mention, Note, PUBLIC_COLLECTION, Video } from '@fedify/vocab';
import { escapeHtml, mentionHtml, textToHtml } from './note-content.ts';

import type { MirroredMedia, MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { Context } from '@fedify/fedify';

// limited投稿はフォロワーコレクションを含めず, 共有inbox経由の配布防止
export function buildNote(ctx: Context<void>, actor: ProxyActor, post: MirroredPost, recipients: readonly string[]): Note {
	const replyTo = toReplyTarget(post);
	const addressing =
		post.audience === 'limited'
			? { tos: recipients.map(recipient => new URL(recipient)) }
			: { to: PUBLIC_COLLECTION, ccs: [ctx.getFollowersUri(actor.id), ...(replyTo === null ? [] : [new URL(replyTo.actorId)])] };
	let content = post.text === '' ? '' : textToHtml(post.text);
	if (replyTo !== null) {
		const mention = mentionHtml(replyTo.actorId, replyTo.handle);
		content = content === '' ? `<p>${mention}</p>` : content.replace(/^<p>/, `<p>${mention} `);
	}
	if (post.quoteTwitterPostId !== null) content += quoteInlineHtml(twitterPostUrl(post.quoteTwitterPostId).href);
	const quote = post.quoteObjectId === null ? null : new URL(post.quoteObjectId);
	return new Note({
		id: ctx.getObjectUri(Note, { identifier: actor.id, twitterPostId: post.twitterPostId }),
		attribution: ctx.getActorUri(actor.id),
		...addressing,
		...(replyTo === null
			? {}
			: {
					replyTarget: new URL(replyTo.objectId),
					tags: [new Mention({ href: new URL(replyTo.actorId), name: replyTo.handle })],
				}),
		content,
		mediaType: 'text/html',
		attachments: post.media.map(toAttachment),
		sensitive: post.sensitive,
		quote,
		quoteUrl: quote,
		url: twitterPostUrl(post.latestTwitterPostId ?? post.twitterPostId),
		published: post.publishedAt,
		updated: post.editedAt,
	});
}

export function twitterPostUrl(twitterPostId: string): URL {
	return new URL(`https://x.com/i/status/${encodeURIComponent(twitterPostId)}`);
}

// 引用非対応の実装向けの表示, 対応実装はquote-inlineを非表示
function quoteInlineHtml(url: string): string {
	const escaped = escapeHtml(url);
	return `<p class="quote-inline">RE: <a href="${escaped}" rel="nofollow noopener noreferrer" target="_blank">${escaped}</a></p>`;
}

function toAttachment(media: MirroredMedia): Image | Video {
	const values = {
		url: new URL(media.url),
		mediaType: media.mediaType,
		name: media.description,
		width: media.width,
		height: media.height,
	};
	return media.type === 'image' ? new Image(values) : new Video(values);
}

function toReplyTarget(post: MirroredPost): { objectId: string; actorId: string; handle: string } | null {
	if (post.replyToObjectId === null || post.replyToActorId === null || post.replyToActorHandle === null) return null;
	return { objectId: post.replyToObjectId, actorId: post.replyToActorId, handle: post.replyToActorHandle };
}
