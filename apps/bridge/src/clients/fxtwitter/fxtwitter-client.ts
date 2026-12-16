import * as v from 'valibot';
import { isTwitterPostId } from '../../entities/twitter-post.ts';
import { toImageMedia, toVideoMedia } from '../twitter-media.ts';
import { TwitterClientError } from '../twitter/errors.ts';
import { rateLimitedError, readRateLimit } from '../twitter/rate-limit.ts';

import type { MirroredMedia } from '../../entities/mirrored-post.ts';
import type { TwitterPost, TwitterPublicProfile, TwitterQuote } from '../../entities/twitter-post.ts';
import type { PostAvailability, TwitterPublicGateway } from '../../services/twitter-public-gateway.ts';

const apiOrigin = 'https://api.fxtwitter.com';
const syndicationOrigin = 'https://cdn.syndication.twimg.com';
const requestTimeout = Temporal.Duration.from({ seconds: 30 });
const statusCount = 20;
const numericIdPattern = /^[0-9]{1,20}$/;
const screenNamePattern = /^[A-Za-z0-9_]{1,15}$/;

const profileResponseSchema = v.looseObject({
	code: v.number(),
	user: v.optional(
		v.looseObject({
			id: v.pipe(v.string(), v.regex(numericIdPattern)),
			screen_name: v.pipe(v.string(), v.regex(screenNamePattern)),
			name: v.string(),
			description: v.string(),
			avatar_url: v.nullish(v.string()),
			banner_url: v.nullish(v.string()),
			protected: v.boolean(),
		}),
	),
});

const statusesResponseSchema = v.looseObject({
	code: v.number(),
	// エラー応答時のみ欠落許容
	results: v.optional(v.array(v.unknown())),
});

// status必須, 未定義ルートの404との区別用
const statusResponseSchema = v.looseObject({
	code: v.number(),
	status: v.nullable(
		v.looseObject({
			type: v.optional(v.string()),
			id: v.optional(v.string()),
			reason: v.optional(v.string()),
		}),
	),
});

const statusSchema = v.looseObject({
	type: v.optional(v.literal('status')),
	id: v.pipe(v.string(), v.regex(numericIdPattern)),
	text: v.string(),
	created_timestamp: v.number(),
	author: v.looseObject({ id: v.pipe(v.string(), v.regex(numericIdPattern)), protected: v.optional(v.boolean()) }),
	media: v.nullish(v.looseObject({ all: v.optional(v.array(v.unknown())) })),
	possibly_sensitive: v.optional(v.boolean()),
	quote: v.nullish(v.unknown()),
	reposted_by: v.nullish(v.looseObject({ id: v.string() })),
});

const tombstoneSchema = v.looseObject({
	type: v.literal('tombstone'),
	id: v.optional(v.pipe(v.string(), v.regex(numericIdPattern))),
});

const photoSchema = v.looseObject({
	type: v.literal('photo'),
	url: v.string(),
	width: v.optional(v.number()),
	height: v.optional(v.number()),
	altText: v.optional(v.string()),
});

const videoSchema = v.looseObject({
	type: v.picklist(['video', 'gif']),
	url: v.string(),
	width: v.optional(v.number()),
	height: v.optional(v.number()),
	formats: v.optional(v.array(v.looseObject({ url: v.string(), container: v.optional(v.string()), bitrate: v.optional(v.number()) }))),
});

const syndicationSchema = v.looseObject({
	__typename: v.optional(v.string()),
	id_str: v.optional(v.string()),
	edit_control: v.optional(
		v.looseObject({
			edit_tweet_ids: v.optional(v.array(v.string())),
			initial_tweet_id: v.optional(v.string()),
			edit_control_initial: v.optional(v.looseObject({ edit_tweet_ids: v.optional(v.array(v.string())) })),
		}),
	),
});

// 公開アカウントのみ取得可
export class FxTwitterClient implements TwitterPublicGateway {
	readonly #fetch: typeof fetch;
	readonly #now: () => Temporal.Instant;
	// ホストごとの制限解除時刻
	readonly #limitedUntil = new Map<string, Temporal.Instant>();

	constructor(fetchImpl: typeof fetch = fetch, now: () => Temporal.Instant = () => Temporal.Now.instant()) {
		this.#fetch = fetchImpl;
		this.#now = now;
	}

	findProfile(twitterUserId: string): Promise<TwitterPublicProfile | null> {
		if (!numericIdPattern.test(twitterUserId)) return Promise.reject(new TwitterClientError('unavailable', 'Invalid Twitter user ID'));
		return this.#fetchProfile(`id:${twitterUserId}`, { id: twitterUserId });
	}

	findProfileByScreenName(screenName: string): Promise<TwitterPublicProfile | null> {
		// screen nameに使えない文字は照会せず不在扱い
		if (!screenNamePattern.test(screenName)) return Promise.resolve(null);
		return this.#fetchProfile(screenName, { screenName });
	}

	async #fetchProfile(handle: string, expected: ExpectedProfile): Promise<TwitterPublicProfile | null> {
		const response = await this.#request(`${apiOrigin}/2/profile/${handle}`);
		if (response.status === 404) return null;
		if (!response.ok) throw new TwitterClientError('unavailable', `fxtwitter profile request failed with HTTP ${response.status}`);
		return parseProfileResponse(await this.#json(response, 'profile'), expected);
	}

	async listPosts(profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): Promise<TwitterPost[]> {
		if (!screenNamePattern.test(profile.screenName)) throw new TwitterClientError('unavailable', 'Invalid Twitter screen name');
		// with_replies未指定はHTTP 500, FxEmbed #2850
		const url = `${apiOrigin}/2/profile/${profile.screenName}/statuses?count=${statusCount}&with_replies=1`;
		const response = await this.#request(url);
		if (!response.ok) throw new TwitterClientError('unavailable', `fxtwitter statuses request failed with HTTP ${response.status}`);
		return parseStatuses(await this.#json(response, 'statuses'), profile);
	}

	// 未編集時は指定ID, 取得不可時はnull
	async findInitialPostId(postId: string): Promise<string | null> {
		if (!numericIdPattern.test(postId)) throw new TwitterClientError('unavailable', 'Invalid Twitter post ID');
		const url = `${syndicationOrigin}/tweet-result?id=${postId}&token=${syndicationToken(postId)}`;
		const response = await this.#request(url);
		if (response.status === 404) return null;
		if (!response.ok) throw new TwitterClientError('unavailable', `Twitter syndication request failed with HTTP ${response.status}`);
		return parseSyndicationResponse(await this.#json(response, 'syndication'), postId);
	}

	async checkPost(postId: string): Promise<PostAvailability> {
		if (!numericIdPattern.test(postId)) throw new TwitterClientError('unavailable', 'Invalid Twitter post ID');
		const response = await this.#request(`${apiOrigin}/2/status/${postId}`);
		if (response.status !== 200 && response.status !== 401 && response.status !== 404) {
			throw new TwitterClientError('unavailable', `fxtwitter status request failed with HTTP ${response.status}`);
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw new TwitterClientError('api_changed', 'fxtwitter returned an invalid status response', { cause: error });
		}
		return parseStatusResponse(body, postId);
	}

	// 制限中は未送信で拒否
	async #request(url: string): Promise<Response> {
		const { host } = new URL(url);
		const limitedUntil = this.#limitedUntil.get(host);
		if (limitedUntil !== undefined) {
			if (Temporal.Instant.compare(limitedUntil, this.#now()) > 0) throw rateLimitedError(host, limitedUntil);
			this.#limitedUntil.delete(host);
		}
		let response: Response;
		try {
			response = await this.#fetch(url, { redirect: 'error', signal: AbortSignal.timeout(requestTimeout.total('milliseconds')) });
		} catch (error) {
			throw new TwitterClientError(
				'unavailable',
				`Public Twitter request failed: ${error instanceof Error ? error.message : String(error)}`,
				{
					cause: error,
				},
			);
		}
		const resetAt = readRateLimit(response.status, Object.fromEntries(response.headers), this.#now());
		// 既存の解除時刻は短縮しない
		const current = this.#limitedUntil.get(host);
		if (resetAt !== undefined && resetAt !== null && (current === undefined || Temporal.Instant.compare(resetAt, current) > 0)) {
			this.#limitedUntil.set(host, resetAt);
		}
		if (response.status === 429) {
			await response.body?.cancel().catch(() => undefined);
			throw rateLimitedError(host, this.#limitedUntil.get(host));
		}
		return response;
	}

	async #json(response: Response, kind: string): Promise<unknown> {
		try {
			return await response.json();
		} catch (error) {
			throw new TwitterClientError('api_changed', `Public Twitter API returned an invalid ${kind} response`, { cause: error });
		}
	}
}

type ExpectedProfile = { id: string } | { screenName: string };

export function parseProfileResponse(body: unknown, expected: ExpectedProfile): TwitterPublicProfile | null {
	const parsed = v.safeParse(profileResponseSchema, body);
	if (!parsed.success) throw new TwitterClientError('api_changed', `Unexpected fxtwitter profile: ${v.summarize(parsed.issues)}`);
	const { code, user } = parsed.output;
	if (code === 404) return null;
	if (code !== 200 || user === undefined) throw new TwitterClientError('unavailable', `fxtwitter profile returned code ${code}`);
	// 別アカウントのプロフィール反映防止
	const matches = 'id' in expected ? user.id === expected.id : user.screen_name.toLowerCase() === expected.screenName.toLowerCase();
	if (!matches) throw new TwitterClientError('api_changed', 'fxtwitter returned a profile of another account');
	return {
		id: user.id,
		screenName: user.screen_name,
		name: user.name,
		description: user.description,
		protected: user.protected,
		avatarUrl: toTwimgUrl(user.avatar_url, url => url.replace(/_normal(\.[A-Za-z]+)$/, '_400x400$1')),
		bannerUrl: toTwimgUrl(user.banner_url, url => `${url}/1500x500`),
	};
}

export function parseStatusResponse(body: unknown, postId: string): PostAvailability {
	const parsed = v.safeParse(statusResponseSchema, body);
	if (!parsed.success) throw new TwitterClientError('api_changed', `Unexpected fxtwitter status: ${v.summarize(parsed.issues)}`);
	const { code, status } = parsed.output;
	if (code === 200 && status?.type === 'status' && status.id === postId) return 'available';
	if (code === 401) return 'restricted';
	if (code === 404) {
		if (status === null || (status.type === 'tombstone' && status.reason === 'deleted')) return 'not_found';
		// 凍結やブロック等のtombstone
		return 'restricted';
	}
	throw new TwitterClientError('api_changed', `fxtwitter status returned code ${code}`);
}

// 本人の投稿と本人のリポストのみ, 返信先など他者の投稿は除外
export function parseStatuses(body: unknown, profile: Pick<TwitterPublicProfile, 'id'>): TwitterPost[] {
	const parsed = v.safeParse(statusesResponseSchema, body);
	if (!parsed.success) throw new TwitterClientError('api_changed', `Unexpected fxtwitter statuses: ${v.summarize(parsed.issues)}`);
	if (parsed.output.code !== 200) throw new TwitterClientError('unavailable', `fxtwitter statuses returned code ${parsed.output.code}`);
	if (parsed.output.results === undefined) throw new TwitterClientError('api_changed', 'fxtwitter statuses did not contain results');
	const posts: TwitterPost[] = [];
	for (const value of parsed.output.results) {
		const status = v.safeParse(statusSchema, value);
		if (!status.success) continue;
		const repostedBy = status.output.reposted_by?.id;
		const post = toPost(status.output);
		if (post === undefined) continue;
		if (repostedBy === profile.id) {
			posts.push({
				...post,
				authorId: profile.id,
				authorProtected: false,
				text: '',
				isReply: false,
				media: [],
				sensitive: false,
				quote: null,
				repost: { id: post.id, post, repostedAt: null },
			});
		} else if (repostedBy === undefined && post.authorId === profile.id) {
			posts.push(post);
		}
	}
	return posts;
}

// 時刻変換不能時undefined
function toPost(status: v.InferOutput<typeof statusSchema>): TwitterPost | undefined {
	const createdAt = toInstant(status.created_timestamp);
	if (createdAt === undefined) return undefined;
	return {
		id: status.id,
		// 編集履歴は別途取得
		initialPostId: status.id,
		authorId: status.author.id,
		authorProtected: status.author.protected ?? false,
		text: status.text,
		createdAt,
		// 公開アカウントの返信は通常の投稿扱い
		isReply: false,
		media: (status.media?.all ?? []).flatMap(item => {
			const media = parseMedia(item);
			return media === undefined ? [] : [media];
		}),
		sensitive: status.possibly_sensitive === true,
		quote: parseQuote(status.quote),
		repost: null,
	};
}

// Temporal.Instantの表現範囲, ±1e8日
const maxEpochMilliseconds = 8.64e15;

export function toInstant(epochSeconds: number): Temporal.Instant | undefined {
	const milliseconds = epochSeconds * 1000;
	if (!Number.isSafeInteger(milliseconds) || Math.abs(milliseconds) > maxEpochMilliseconds) return undefined;
	return Temporal.Instant.fromEpochMilliseconds(milliseconds);
}

function parseQuote(value: unknown): TwitterQuote | null {
	if (value === null || value === undefined) return null;
	const status = v.safeParse(statusSchema, value);
	if (status.success) {
		const post = toPost(status.output);
		return { id: status.output.id, post: post === undefined ? null : { ...post, quote: null } };
	}
	const tombstone = v.safeParse(tombstoneSchema, value);
	return tombstone.success && tombstone.output.id !== undefined ? { id: tombstone.output.id, post: null } : null;
}

function parseMedia(value: unknown): MirroredMedia | undefined {
	const photo = v.safeParse(photoSchema, value);
	if (photo.success) {
		const { url, width, height, altText } = photo.output;
		return toImageMedia(url, { width: width ?? null, height: height ?? null }, altText ?? null);
	}
	const video = v.safeParse(videoSchema, value);
	if (!video.success) return undefined;
	const { type, url, width, height, formats } = video.output;
	const variants = (formats ?? [{ url, container: 'mp4', bitrate: undefined }]).map(format => ({
		url: format.url,
		mediaType: format.container === 'mp4' ? 'video/mp4' : (format.container ?? ''),
		bitrate: format.bitrate ?? null,
	}));
	return toVideoMedia(type, variants, { width: width ?? null, height: height ?? null }, null);
}

export function parseSyndicationResponse(body: unknown, postId: string): string | null {
	const parsed = v.safeParse(syndicationSchema, body);
	if (!parsed.success) throw new TwitterClientError('api_changed', `Unexpected syndication response: ${v.summarize(parsed.issues)}`);
	const { __typename, id_str, edit_control } = parsed.output;
	if (__typename !== 'Tweet' || id_str !== postId) return null;
	const initialPostId =
		edit_control?.initial_tweet_id ??
		edit_control?.edit_control_initial?.edit_tweet_ids?.[0] ??
		edit_control?.edit_tweet_ids?.[0] ??
		postId;
	if (!isTwitterPostId(initialPostId)) throw new TwitterClientError('api_changed', 'Syndication edit history contained an invalid post ID');
	return initialPostId;
}

// react-tweetと同じ算出方法
function syndicationToken(postId: string): string {
	return ((Number(postId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function toTwimgUrl(value: string | null | undefined, resize: (url: string) => string): string | null {
	if (value === null || value === undefined) return null;
	const url = URL.parse(value);
	if (url === null || url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.search !== '' || url.hash !== '') return null;
	return resize(url.href);
}
