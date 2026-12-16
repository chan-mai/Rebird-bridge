import * as v from 'valibot';
import { isTwitterPostId } from '../../entities/twitter-post.ts';
import { toImageMedia, toVideoMedia } from '../twitter-media.ts';

import type { MirroredMedia } from '../../entities/mirrored-post.ts';
import type { TwitterPost } from '../../entities/twitter-post.ts';

// twitter-openapi準拠, 利用フィールドのみ検証

export const graphqlErrorsSchema = v.array(
	v.looseObject({
		message: v.string(),
		code: v.optional(v.number()),
	}),
);
export type GraphqlErrors = v.InferOutput<typeof graphqlErrorsSchema>;

const userResultSchema = v.looseObject({
	__typename: v.literal('User'),
	rest_id: v.string(),
	core: v.optional(v.looseObject({ screen_name: v.optional(v.string()) })),
	legacy: v.optional(v.looseObject({ screen_name: v.optional(v.string()), protected: v.optional(v.boolean()) })),
	privacy: v.optional(v.looseObject({ protected: v.optional(v.boolean()) })),
});

export const userByScreenNameSchema = v.looseObject({
	data: v.looseObject({
		user: v.optional(v.looseObject({ result: v.optional(v.unknown()) })),
	}),
});

const urlEntitySchema = v.looseObject({
	url: v.string(),
	expanded_url: v.optional(v.string()),
});

const mediaEntitySchema = v.looseObject({
	type: v.string(),
	// 本文末尾のt.co
	url: v.optional(v.string()),
	media_url_https: v.string(),
	ext_alt_text: v.nullish(v.string()),
	original_info: v.optional(v.looseObject({ width: v.number(), height: v.number() })),
	video_info: v.optional(
		v.looseObject({
			variants: v.array(v.looseObject({ content_type: v.string(), url: v.string(), bitrate: v.optional(v.number()) })),
		}),
	),
});

const resultSchema = v.looseObject({ result: v.optional(v.unknown()) });

const tweetSchema = v.looseObject({
	__typename: v.optional(v.literal('Tweet')),
	rest_id: v.string(),
	core: v.optional(v.looseObject({ user_results: resultSchema })),
	note_tweet: v.optional(
		v.looseObject({
			note_tweet_results: v.looseObject({
				result: v.looseObject({
					text: v.optional(v.string()),
					entity_set: v.optional(v.looseObject({ urls: v.optional(v.array(urlEntitySchema)) })),
				}),
			}),
		}),
	),
	edit_control: v.optional(
		v.looseObject({
			edit_tweet_ids: v.optional(v.array(v.string())),
			initial_tweet_id: v.optional(v.string()),
			edit_control_initial: v.optional(v.looseObject({ edit_tweet_ids: v.optional(v.array(v.string())) })),
		}),
	),
	quoted_status_result: v.optional(resultSchema),
	legacy: v.looseObject({
		full_text: v.string(),
		created_at: v.string(),
		user_id_str: v.string(),
		in_reply_to_status_id_str: v.nullish(v.string()),
		is_quote_status: v.optional(v.boolean()),
		quoted_status_id_str: v.optional(v.string()),
		quoted_status_permalink: v.optional(v.looseObject({ url: v.optional(v.string()), expanded: v.optional(v.string()) })),
		retweeted_status_id_str: v.optional(v.string()),
		retweeted_status_result: v.optional(resultSchema),
		retweeted_status_results: v.optional(v.looseObject({ result: v.optional(v.unknown()), rest_id: v.optional(v.string()) })),
		possibly_sensitive: v.optional(v.boolean()),
		entities: v.optional(
			v.looseObject({
				urls: v.optional(v.array(urlEntitySchema)),
				media: v.optional(v.array(v.looseObject({ url: v.optional(v.string()) }))),
			}),
		),
		extended_entities: v.optional(v.looseObject({ media: v.optional(v.array(v.unknown())) })),
	}),
});

export const createTweetSchema = v.looseObject({
	data: v.looseObject({
		create_tweet: v.optional(
			v.looseObject({
				tweet_results: v.looseObject({ result: v.optional(v.unknown()) }),
			}),
		),
	}),
});

const timelineSchema = v.looseObject({
	timeline: v.looseObject({
		instructions: v.array(
			v.looseObject({
				type: v.string(),
				entries: v.optional(v.array(v.unknown())),
			}),
		),
	}),
});

export const userTweetsSchema = v.looseObject({
	data: v.looseObject({
		user: v.optional(
			v.looseObject({
				result: v.optional(
					v.looseObject({
						timeline: v.optional(timelineSchema),
						timeline_v2: v.optional(timelineSchema),
					}),
				),
			}),
		),
	}),
});

// TweetDetailの会話スレッド
export const tweetDetailSchema = v.looseObject({
	data: v.looseObject({
		threaded_conversation_with_injections_v2: v.optional(
			v.looseObject({
				instructions: v.array(v.looseObject({ type: v.string(), entries: v.optional(v.array(v.unknown())) })),
			}),
		),
	}),
});

export const favoritersSchema = v.looseObject({
	data: v.looseObject({
		favoriters_timeline: v.optional(timelineSchema),
	}),
});

export const retweetersSchema = v.looseObject({
	data: v.looseObject({
		retweeters_timeline: v.optional(timelineSchema),
	}),
});

const timelineUserSchema = v.looseObject({
	itemType: v.literal('TimelineUser'),
	user_results: v.looseObject({ result: v.optional(v.unknown()) }),
});

const tweetEntrySchema = v.looseObject({
	content: v.looseObject({
		itemContent: v.optional(v.unknown()),
		items: v.optional(v.array(v.looseObject({ item: v.looseObject({ itemContent: v.optional(v.unknown()) }) }))),
	}),
});

const timelineTweetSchema = v.looseObject({
	itemType: v.literal('TimelineTweet'),
	tweet_results: v.looseObject({ result: v.optional(v.unknown()) }),
	promotedMetadata: v.optional(v.unknown()),
});

const visibilityWrapperSchema = v.looseObject({
	__typename: v.literal('TweetWithVisibilityResults'),
	tweet: v.unknown(),
});

export type ParsedUser = { id: string; screenName: string | undefined; protected: boolean };

export function parseUserResult(value: unknown): ParsedUser | undefined {
	const user = v.safeParse(userResultSchema, value);
	if (!user.success) return undefined;
	const { output } = user;
	return {
		id: output.rest_id,
		screenName: output.core?.screen_name ?? output.legacy?.screen_name,
		protected: output.privacy?.protected ?? output.legacy?.protected ?? false,
	};
}

// 取得できないTweet(TweetTombstone等)はundefined
export function parseTweetResult(value: unknown): TwitterPost | undefined {
	return parseTweet(value)?.post;
}

function parseTweet(value: unknown): { post: TwitterPost; inReplyToPostId: string | null } | undefined {
	const unwrapped = v.is(visibilityWrapperSchema, value) ? value.tweet : value;
	const parsed = v.safeParse(tweetSchema, unwrapped);
	if (!parsed.success) return undefined;
	const tweet = parsed.output;
	// created_atはRFC 2822形式, Temporalで解析不可
	const createdAtMs = Date.parse(tweet.legacy.created_at);
	if (Number.isNaN(createdAtMs)) return undefined;
	const createdAt = Temporal.Instant.fromEpochMilliseconds(createdAtMs);
	const author = parseUserResult(tweet.core?.user_results.result);
	const { legacy } = tweet;
	const note = tweet.note_tweet?.note_tweet_results.result;
	const expanded =
		note?.text !== undefined
			? expandUrls(note.text, note.entity_set?.urls)
			: expandUrls(decodeLegacyText(legacy.full_text), legacy.entities?.urls);
	const quotedPostId = legacy.is_quote_status === true ? legacy.quoted_status_id_str : undefined;
	const retweeted = legacy.retweeted_status_result?.result ?? legacy.retweeted_status_results?.result;
	const original = retweeted === undefined ? undefined : parseTweet(retweeted)?.post;
	// 元投稿を解析できないリポストも通常の投稿扱いにしない
	const isRepost =
		legacy.retweeted_status_result !== undefined ||
		legacy.retweeted_status_results !== undefined ||
		legacy.retweeted_status_id_str !== undefined;
	const repostedPostId = original?.id ?? legacy.retweeted_status_results?.rest_id ?? legacy.retweeted_status_id_str ?? null;
	const editControl = tweet.edit_control;
	const initialPostId =
		editControl?.initial_tweet_id ??
		editControl?.edit_control_initial?.edit_tweet_ids?.[0] ??
		editControl?.edit_tweet_ids?.[0] ??
		tweet.rest_id;
	// 不正な編集履歴の投稿は解析対象外
	if (!isTwitterPostId(initialPostId)) return undefined;
	const attachments = convertAttachments(legacy.extended_entities?.media ?? legacy.entities?.media ?? [], legacy.entities?.media?.[0]?.url);
	const post: TwitterPost = {
		id: tweet.rest_id,
		initialPostId,
		authorId: legacy.user_id_str,
		// 作成者を解析不可時は非公開扱い
		authorProtected: author?.protected ?? true,
		// 引用先ID不明時は引用リンクを本文に残す
		text: removeAttachmentUrls(
			expanded,
			attachments.convertedUrls,
			quotedPostId === undefined ? undefined : legacy.quoted_status_permalink,
		),
		createdAt,
		isReply: legacy.in_reply_to_status_id_str !== undefined && legacy.in_reply_to_status_id_str !== null,
		media: attachments.media,
		sensitive: legacy.possibly_sensitive === true,
		quote: quotedPostId === undefined ? null : { id: quotedPostId, post: parseTweet(tweet.quoted_status_result?.result)?.post ?? null },
		repost: isRepost ? { id: repostedPostId, post: original ?? null, repostedAt: createdAt } : null,
	};
	return { post, inReplyToPostId: legacy.in_reply_to_status_id_str ?? null };
}

// convertedUrlsは全添付を変換できた本文中のURL, url欠落時は共通のt.coで照合
function convertAttachments(
	entities: readonly unknown[],
	sharedUrl: string | undefined,
): { media: MirroredMedia[]; convertedUrls: string[] } {
	const media: MirroredMedia[] = [];
	const converted = new Set<string>();
	const failed = new Set<string>();
	for (const entity of entities) {
		const parsed = parseMedia(entity);
		if (parsed !== undefined) media.push(parsed);
		const url = v.safeParse(v.looseObject({ url: v.string() }), entity);
		const text = url.success ? url.output.url : sharedUrl;
		if (text !== undefined) (parsed === undefined ? failed : converted).add(text);
	}
	return { media, convertedUrls: [...converted].filter(url => !failed.has(url)) };
}

function parseMedia(value: unknown): MirroredMedia | undefined {
	const parsed = v.safeParse(mediaEntitySchema, value);
	if (!parsed.success) return undefined;
	const media = parsed.output;
	const size = { width: media.original_info?.width ?? null, height: media.original_info?.height ?? null };
	const description = media.ext_alt_text ?? null;
	if (media.type === 'photo') return toImageMedia(media.media_url_https, size, description);
	if (media.type !== 'video' && media.type !== 'animated_gif') return undefined;
	const variants = (media.video_info?.variants ?? []).map(variant => ({
		url: variant.url,
		mediaType: variant.content_type,
		bitrate: variant.bitrate ?? null,
	}));
	return toVideoMedia(media.type === 'video' ? 'video' : 'gif', variants, size, description);
}

// 本文に含まれる添付メディアと引用先のURL
function removeAttachmentUrls(
	text: string,
	mediaUrls: readonly string[],
	quotePermalink: { url?: string | undefined; expanded?: string | undefined } | undefined,
): string {
	let stripped = text;
	for (const url of mediaUrls) {
		stripped = stripped.replaceAll(url, '');
	}
	stripped = stripped.trimEnd();
	// 末尾が短縮URLまたは展開済みURLの時のみ
	for (const permalink of [quotePermalink?.expanded, quotePermalink?.url]) {
		if (permalink !== undefined && permalink !== '' && stripped.endsWith(permalink)) {
			stripped = stripped.slice(0, -permalink.length);
			break;
		}
	}
	return stripped.trim();
}

export function collectTimelineTweets(timeline: v.InferOutput<typeof timelineSchema>): TwitterPost[] {
	return [...timelineItemContents(timeline.timeline.instructions)].flatMap(itemContent => {
		const post = parseTimelineTweet(itemContent);
		return post === undefined ? [] : [post.post];
	});
}

// 指定投稿とその編集前の版への直接の返信のみ
export function collectReplies(
	detail: v.InferOutput<typeof tweetDetailSchema>,
	postId: string,
	versions: readonly string[] = [],
): TwitterPost[] {
	const targets = new Set([postId, ...versions]);
	const instructions = detail.data.threaded_conversation_with_injections_v2?.instructions ?? [];
	return [...timelineItemContents(instructions)].flatMap(itemContent => {
		const tweet = parseTimelineTweet(itemContent);
		return tweet?.inReplyToPostId != null && targets.has(tweet.inReplyToPostId) ? [tweet.post] : [];
	});
}

export function collectFavoriters(favoriters: v.InferOutput<typeof favoritersSchema>): ParsedUser[] {
	return collectFavoritersPage(favoriters).users;
}

export function collectRetweeters(retweeters: v.InferOutput<typeof retweetersSchema>): ParsedUser[] {
	return collectRetweetersPage(retweeters).users;
}

export function collectRetweetersPage(retweeters: v.InferOutput<typeof retweetersSchema>): FavoritersPage {
	return collectUserTimelinePage(retweeters.data.retweeters_timeline?.timeline.instructions ?? []);
}

const favoriterEntrySchema = v.looseObject({
	entryId: v.string(),
	content: v.looseObject({
		cursorType: v.optional(v.string()),
		value: v.optional(v.string()),
		itemContent: v.optional(v.unknown()),
	}),
});

// userIdsはscreen nameを欠くユーザー含む, unidentifiedはID不明の件数
export type FavoritersPage = {
	users: ParsedUser[];
	userIds: string[];
	entryCount: number;
	unidentified: number;
	bottomCursor: string | undefined;
};

export function collectFavoritersPage(favoriters: v.InferOutput<typeof favoritersSchema>): FavoritersPage {
	return collectUserTimelinePage(favoriters.data.favoriters_timeline?.timeline.instructions ?? []);
}

// いいねとリポストしたユーザー一覧の1ページ
function collectUserTimelinePage(instructions: readonly { type: string; entries?: unknown[] | undefined }[]): FavoritersPage {
	const page: FavoritersPage = { users: [], userIds: [], entryCount: 0, unidentified: 0, bottomCursor: undefined };
	for (const instruction of instructions) {
		if (instruction.type !== 'TimelineAddEntries') continue;
		for (const entry of instruction.entries ?? []) {
			const parsed = v.safeParse(favoriterEntrySchema, entry);
			if (!parsed.success) continue;
			const { entryId, content } = parsed.output;
			if (content.cursorType === 'Bottom') page.bottomCursor = content.value;
			const item = v.safeParse(timelineUserSchema, content.itemContent);
			if (!item.success) continue;
			page.entryCount++;
			const user = parseUserResult(item.output.user_results.result);
			if (user !== undefined) page.users.push(user);
			// 非表示ユーザーはentryIdのユーザーIDで照合
			const id = user?.id ?? /^user-([0-9]+)$/.exec(entryId)?.[1];
			if (id === undefined) page.unidentified++;
			else page.userIds.push(id);
		}
	}
	return page;
}

function* timelineItemContents(instructions: readonly { type: string; entries?: unknown[] | undefined }[]): Generator<unknown> {
	for (const instruction of instructions) {
		if (instruction.type !== 'TimelineAddEntries') continue;
		for (const entry of instruction.entries ?? []) {
			const parsedEntry = v.safeParse(tweetEntrySchema, entry);
			if (!parsedEntry.success) continue;
			const { content } = parsedEntry.output;
			yield content.itemContent;
			for (const item of content.items ?? []) yield item.item.itemContent;
		}
	}
}

function parseTimelineTweet(itemContent: unknown): ReturnType<typeof parseTweet> {
	const item = v.safeParse(timelineTweetSchema, itemContent);
	if (!item.success || item.output.promotedMetadata !== undefined) return undefined;
	return parseTweet(item.output.tweet_results.result);
}

// legacy.full_textは&, <, >がエスケープ済み
function decodeLegacyText(text: string): string {
	return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function expandUrls(text: string, urls: { url: string; expanded_url?: string | undefined }[] | undefined): string {
	let expanded = text;
	for (const url of urls ?? []) {
		if (url.expanded_url !== undefined) {
			expanded = expanded.replaceAll(url.url, url.expanded_url);
		}
	}
	return expanded;
}

export type OnboardingActionSummary = {
	page: string | null;
	section: string | null;
	component: string | null;
	errorDetails: string[];
};

// Windows-1252固有文字から元バイトへの対応
const windows1252Bytes = new Map<number, number>([
	[0x20ac, 0x80],
	[0x201a, 0x82],
	[0x0192, 0x83],
	[0x201e, 0x84],
	[0x2026, 0x85],
	[0x2020, 0x86],
	[0x2021, 0x87],
	[0x02c6, 0x88],
	[0x2030, 0x89],
	[0x0160, 0x8a],
	[0x2039, 0x8b],
	[0x0152, 0x8c],
	[0x017d, 0x8e],
	[0x2018, 0x91],
	[0x2019, 0x92],
	[0x201c, 0x93],
	[0x201d, 0x94],
	[0x2022, 0x95],
	[0x2013, 0x96],
	[0x2014, 0x97],
	[0x02dc, 0x98],
	[0x2122, 0x99],
	[0x0161, 0x9a],
	[0x203a, 0x9b],
	[0x0153, 0x9c],
	[0x017e, 0x9e],
	[0x0178, 0x9f],
]);

// 文字列部分はUTF-8をWindows-1252として再符号化した形式
export function decodeOnboardingActionBody(bytes: Uint8Array): string {
	const restored = Array.from(new TextDecoder().decode(bytes), char => {
		const codePoint = char.codePointAt(0) ?? 0;
		return codePoint < 0x100 ? codePoint : (windows1252Bytes.get(codePoint) ?? 0x3f);
	});
	return new TextDecoder().decode(Uint8Array.from(restored));
}

const maxErrorDetails = 6;
const maxErrorDetailLength = 200;

// ログイン調査用, 構造名とエラー部分のみ抽出
export function summarizeOnboardingActionResponse(body: string): OnboardingActionSummary {
	const tokens: string[] = body.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
	const valueAfter = (key: string) => {
		const index = tokens.indexOf(key);
		const value = index === -1 ? undefined : tokens[index + 1];
		return value !== undefined && /^[a-z_]{1,40}$/.test(value) ? value : null;
	};
	const errorsIndex = body.search(/errors/);
	const errorDetails =
		errorsIndex === -1
			? []
			: (body.slice(errorsIndex + 'errors'.length).match(/[^\p{C}\uFFFD]{2,}/gu) ?? [])
					.slice(0, maxErrorDetails)
					.map(detail => detail.slice(0, maxErrorDetailLength));
	return {
		page: valueAfter('page'),
		section: valueAfter('section'),
		component: valueAfter('component'),
		errorDetails,
	};
}
