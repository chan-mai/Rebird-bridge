import type { FediverseAccount } from './fediverse-account.ts';

export type MirroredPostReference = { proxyActorId: string; twitterPostId: string };

export type IncomingAttachment = { url: string; mediaType: string | null; description: string | null };

// mirroredは引用先がBridgeの転送投稿の場合のみ
export type IncomingQuote = { objectId: string; mirrored: MirroredPostReference | null };

// Twitterへアップロード可能な形式と上限
export const maxAttachments = 4;
const attachmentSizeLimits = new Map([
	['image/jpeg', 5 * 1024 * 1024],
	['image/png', 5 * 1024 * 1024],
	['image/webp', 5 * 1024 * 1024],
	['image/gif', 15 * 1024 * 1024],
	['video/mp4', 64 * 1024 * 1024],
	['video/quicktime', 64 * 1024 * 1024],
]);
export const maxAttachmentSize = Math.max(...attachmentSizeLimits.values());

// 非対応の形式はundefined
export function attachmentSizeLimit(mediaType: string): number | undefined {
	return attachmentSizeLimits.get(normalizeMediaType(mediaType));
}

export function normalizeMediaType(mediaType: string): string {
	return mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
}

export type IncomingNote = {
	objectId: string;
	actorId: string;
	text: string;
	// toにas:Public含む場合のみ, unlisted除外
	isPublic: boolean;
	isReply: boolean;
	// 返信先がBridgeの転送投稿の場合のみ
	replyTarget: MirroredPostReference | null;
	quote: IncomingQuote | null;
	attachments: IncomingAttachment[];
	// URLを持たない添付など取得不可の添付
	hasUnsupportedAttachments: boolean;
	sensitive: boolean;
	// Bridge外宛てのみ, Twitter上での別人宛て回避
	hasExternalMentions: boolean;
	publishedAt: Temporal.Instant | null;
	updatedAt: Temporal.Instant | null;
};

type CommonSkipReason = 'not_public' | 'attachments' | 'mentions' | 'empty';
export type ReplySkipReason = CommonSkipReason;
export type EditSkipReason = CommonSkipReason;
export type ForwardSkipReason = CommonSkipReason | 'forwarding_disabled' | 'reply' | 'published_before_forwarding';

function getCommonSkipReason(note: IncomingNote): CommonSkipReason | null {
	if (!note.isPublic) return 'not_public';
	if (!hasSupportedAttachments(note)) return 'attachments';
	if (note.hasExternalMentions) return 'mentions';
	if (note.text.trim() === '' && note.attachments.length === 0 && note.quote === null) return 'empty';
	return null;
}

// 形式未宣言の添付は取得後に判定
function hasSupportedAttachments(note: IncomingNote): boolean {
	if (note.hasUnsupportedAttachments || note.attachments.length > maxAttachments) return false;
	return note.attachments.every(attachment => attachment.mediaType === null || attachmentSizeLimit(attachment.mediaType) !== undefined);
}

export function getReplySkipReason(note: IncomingNote): ReplySkipReason | null {
	return getCommonSkipReason(note);
}

export function getEditSkipReason(note: IncomingNote): EditSkipReason | null {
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
