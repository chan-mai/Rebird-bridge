import type { FediverseAccount } from './fediverse-account.ts';

export type MirroredPostReference = { proxyActorId: string; twitterPostId: string };

export type IncomingNote = {
	objectId: string;
	actorId: string;
	text: string;
	// toにas:Public含む場合のみ, unlisted除外
	isPublic: boolean;
	isReply: boolean;
	// 返信先がBridgeの転送投稿の場合のみ
	replyTarget: MirroredPostReference | null;
	isQuote: boolean;
	hasAttachments: boolean;
	// Bridge外宛てのみ, Twitter上での別人宛て回避
	hasExternalMentions: boolean;
	publishedAt: Temporal.Instant | null;
};

type CommonSkipReason = 'not_public' | 'quote' | 'attachments' | 'mentions' | 'empty';
export type ReplySkipReason = CommonSkipReason;
export type ForwardSkipReason = CommonSkipReason | 'forwarding_disabled' | 'reply' | 'published_before_forwarding';

function getCommonSkipReason(note: IncomingNote): CommonSkipReason | null {
	if (!note.isPublic) return 'not_public';
	if (note.isQuote) return 'quote';
	if (note.hasAttachments) return 'attachments';
	if (note.hasExternalMentions) return 'mentions';
	if (note.text.trim() === '') return 'empty';
	return null;
}

export function getReplySkipReason(note: IncomingNote): ReplySkipReason | null {
	return getCommonSkipReason(note);
}

export function getForwardSkipReason(note: IncomingNote, account: FediverseAccount): ForwardSkipReason | null {
	if (!account.forwardPosts || account.forwardStartedAt === null) return 'forwarding_disabled';
	if (note.isReply) return 'reply';
	const common = getCommonSkipReason(note);
	if (common !== null) return common;
	if (note.publishedAt === null || Temporal.Instant.compare(note.publishedAt, account.forwardStartedAt) < 0) {
		return 'published_before_forwarding';
	}
	return null;
}

// 返信時に自動付与される宛先表記
export function stripLeadingMentions(text: string, mentions: readonly string[]): string {
	const targets = new Set(mentions.map(mention => mention.toLowerCase()));
	let rest = text.trimStart();
	for (;;) {
		const match = /^(@\S+)\s*/.exec(rest);
		if (match?.[1] === undefined || !targets.has(match[1].toLowerCase())) return rest.trim();
		rest = rest.slice(match[0].length);
	}
}
