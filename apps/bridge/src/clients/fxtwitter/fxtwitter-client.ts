import { XMLParser } from 'fast-xml-parser';
import * as v from 'valibot';
import { htmlToText } from '../../federation/note-content.ts';
import { TwitterClientError } from '../twitter/errors.ts';

import type { TwitterPost, TwitterPublicProfile } from '../../entities/twitter-post.ts';
import type { PostAvailability, TwitterPublicGateway } from '../../services/twitter-public-gateway.ts';

const apiOrigin = 'https://api.fxtwitter.com';
const feedOrigin = 'https://fxtwitter.com';
const requestTimeout = Temporal.Duration.from({ seconds: 30 });
const feedItemCount = 20;
const numericIdPattern = /^[0-9]{1,20}$/;
const screenNamePattern = /^[A-Za-z0-9_]{1,15}$/;
const postPathPattern = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,20})$/;
const postHosts = new Set(['x.com', 'twitter.com']);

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

const feedSchema = v.looseObject({
	rss: v.looseObject({
		channel: v.looseObject({
			item: v.optional(
				v.array(
					v.looseObject({
						link: v.string(),
						pubDate: v.string(),
						description: v.optional(v.string()),
					}),
				),
				[],
			),
		}),
	}),
});

// 公開アカウントのみ取得可, 鍵アカウントのRSSはエラー
export class FxTwitterClient implements TwitterPublicGateway {
	readonly #fetch: typeof fetch;

	constructor(fetchImpl: typeof fetch = fetch) {
		this.#fetch = fetchImpl;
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
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw new TwitterClientError('api_changed', 'fxtwitter returned an invalid profile response', { cause: error });
		}
		return parseProfileResponse(body, expected);
	}

	async listPosts(profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): Promise<TwitterPost[]> {
		if (!screenNamePattern.test(profile.screenName)) throw new TwitterClientError('unavailable', 'Invalid Twitter screen name');
		// with_replies未指定はHTTP 500, FxEmbed #2850
		const url = `${feedOrigin}/${profile.screenName}/feed.xml?count=${feedItemCount}&with_replies=1`;
		const response = await this.#request(url);
		if (!response.ok) throw new TwitterClientError('unavailable', `fxtwitter feed request failed with HTTP ${response.status}`);
		const contentType = response.headers.get('content-type') ?? '';
		if (!contentType.includes('xml'))
			throw new TwitterClientError('api_changed', `fxtwitter feed has an unexpected content type: ${contentType}`);
		return parseFeed(await response.text(), profile);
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

	async #request(url: string): Promise<Response> {
		try {
			return await this.#fetch(url, { redirect: 'error', signal: AbortSignal.timeout(requestTimeout.total('milliseconds')) });
		} catch (error) {
			throw new TwitterClientError('unavailable', `fxtwitter request failed: ${error instanceof Error ? error.message : String(error)}`, {
				cause: error,
			});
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

export function parseFeed(xml: string, profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): TwitterPost[] {
	let document: unknown;
	try {
		document = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: name => name === 'item' }).parse(xml);
	} catch (error) {
		throw new TwitterClientError('api_changed', 'fxtwitter feed is not valid XML', { cause: error });
	}
	const feed = v.safeParse(feedSchema, document);
	if (!feed.success) throw new TwitterClientError('api_changed', `Unexpected fxtwitter feed: ${v.summarize(feed.issues)}`);
	const posts: TwitterPost[] = [];
	for (const item of feed.output.rss.channel.item) {
		const link = parsePostLink(item.link);
		// リポストと返信先の他者投稿
		if (link === undefined || link.screenName.toLowerCase() !== profile.screenName.toLowerCase()) continue;
		const createdAtMs = Date.parse(item.pubDate);
		if (Number.isNaN(createdAtMs)) continue;
		const { text, rest } = splitDescription(item.description ?? '');
		posts.push({
			id: link.id,
			authorId: profile.id,
			authorProtected: false,
			text,
			createdAt: Temporal.Instant.fromEpochMilliseconds(createdAtMs),
			// RSSは返信を区別不可, 通常の投稿扱い
			isReply: false,
			isRepost: false,
			isQuote: rest.includes('<blockquote>'),
			hasMedia: /<p><a href=/.test(rest),
		});
	}
	return posts;
}

function parsePostLink(value: string): { screenName: string; id: string } | undefined {
	const url = URL.parse(value);
	if (url === null || url.protocol !== 'https:' || !postHosts.has(url.hostname)) return undefined;
	const match = postPathPattern.exec(url.pathname);
	if (match?.[1] === undefined || match[2] === undefined) return undefined;
	return { screenName: match[1], id: match[2] };
}

// 先頭の段落が本文, 以降はメディアと引用
function splitDescription(html: string): { text: string; rest: string } {
	const match = /^<p>([\s\S]*?)<\/p>/.exec(html);
	if (match?.[1] === undefined) return { text: '', rest: html };
	return { text: htmlToText(match[1].replaceAll('<br />\n', '<br />')), rest: html.slice(match[0].length) };
}

function toTwimgUrl(value: string | null | undefined, resize: (url: string) => string): string | null {
	if (value === null || value === undefined) return null;
	const url = URL.parse(value);
	if (url === null || url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.search !== '' || url.hash !== '') return null;
	return resize(url.href);
}
