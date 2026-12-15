import * as v from 'valibot';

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

const tweetSchema = v.looseObject({
	__typename: v.optional(v.literal('Tweet')),
	rest_id: v.string(),
	core: v.optional(v.looseObject({ user_results: v.looseObject({ result: v.optional(v.unknown()) }) })),
	note_tweet: v.optional(
		v.looseObject({
			note_tweet_results: v.looseObject({
				result: v.looseObject({
					text: v.optional(v.string()),
					entity_set: v.optional(v.looseObject({ urls: v.optional(v.array(urlEntitySchema)) })),
					media: v.optional(v.looseObject({ inline_media: v.optional(v.array(v.unknown())) })),
				}),
			}),
		}),
	),
	legacy: v.looseObject({
		full_text: v.string(),
		created_at: v.string(),
		user_id_str: v.string(),
		in_reply_to_status_id_str: v.nullish(v.string()),
		is_quote_status: v.optional(v.boolean()),
		retweeted_status_result: v.optional(v.unknown()),
		entities: v.optional(
			v.looseObject({
				urls: v.optional(v.array(urlEntitySchema)),
				media: v.optional(v.array(v.unknown())),
			}),
		),
		extended_entities: v.optional(v.unknown()),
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
	const note = tweet.note_tweet?.note_tweet_results.result;
	const text =
		note?.text !== undefined
			? expandUrls(note.text, note.entity_set?.urls)
			: expandUrls(decodeLegacyText(tweet.legacy.full_text), tweet.legacy.entities?.urls);
	const post: TwitterPost = {
		id: tweet.rest_id,
		authorId: tweet.legacy.user_id_str,
		// 作成者を解析不可時は非公開扱い
		authorProtected: author?.protected ?? true,
		text,
		createdAt,
		isReply: tweet.legacy.in_reply_to_status_id_str !== undefined && tweet.legacy.in_reply_to_status_id_str !== null,
		isRepost: tweet.legacy.retweeted_status_result !== undefined,
		isQuote: tweet.legacy.is_quote_status === true,
		hasMedia:
			(tweet.legacy.entities?.media?.length ?? 0) > 0 ||
			tweet.legacy.extended_entities !== undefined ||
			(note?.media?.inline_media?.length ?? 0) > 0,
	};
	return { post, inReplyToPostId: tweet.legacy.in_reply_to_status_id_str ?? null };
}

export function collectTimelineTweets(timeline: v.InferOutput<typeof timelineSchema>): TwitterPost[] {
	return [...timelineItemContents(timeline.timeline.instructions)].flatMap(itemContent => {
		const post = parseTimelineTweet(itemContent);
		return post === undefined ? [] : [post.post];
	});
}

// 指定投稿への直接の返信のみ
export function collectReplies(detail: v.InferOutput<typeof tweetDetailSchema>, postId: string): TwitterPost[] {
	const instructions = detail.data.threaded_conversation_with_injections_v2?.instructions ?? [];
	return [...timelineItemContents(instructions)].flatMap(itemContent => {
		const tweet = parseTimelineTweet(itemContent);
		return tweet?.inReplyToPostId === postId ? [tweet.post] : [];
	});
}

export function collectFavoriters(favoriters: v.InferOutput<typeof favoritersSchema>): ParsedUser[] {
	return collectFavoritersPage(favoriters).users;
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
	const page: FavoritersPage = { users: [], userIds: [], entryCount: 0, unidentified: 0, bottomCursor: undefined };
	for (const instruction of favoriters.data.favoriters_timeline?.timeline.instructions ?? []) {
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
