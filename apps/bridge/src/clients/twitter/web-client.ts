import * as v from 'valibot';
import { describeUrlForLog } from './browser-policy.ts';
import { describe, isRejectedByRateLimitCode, openWebApp, readSessionCookies, watchRequest, withTimeout } from './browser-pool.ts';
import { TwitterClientError } from './errors.ts';
import { assertMediaUploadAvailable, mediaUploadEndpoints, uploadMedia } from './media-upload.ts';
import { isWebAppScriptUrl } from './operation-catalog.ts';
import { graphqlEndpoint, hasRateLimitedError, rateLimitedError } from './rate-limit.ts';
import {
	collectFavoritersPage,
	collectReplies,
	collectRetweetersPage,
	collectTimelineTweets,
	createTweetSchema,
	favoritersSchema,
	graphqlErrorsSchema,
	parseTweetResult,
	parseUserResult,
	retweetersSchema,
	tweetDetailSchema,
	userByScreenNameSchema,
	userTweetsSchema,
} from './responses.ts';

import type { TwitterPost, TwitterProfile, TwitterUser } from '../../entities/twitter-post.ts';
import type { TwitterSessionCookies } from '../../entities/twitter-session-cookies.ts';
import type { CreatedPost, Likers, NewTwitterPost, TwitterGateway, TwitterSessionRef } from '../../services/twitter-gateway.ts';
import type { BrowserSession, TwitterBrowserPool } from './browser-pool.ts';
import type { GraphqlOperationCatalog, GraphqlOperationName } from './operation-catalog.ts';
import type { FavoritersPage, GraphqlErrors } from './responses.ts';
import type { GraphQLRequest } from './web-app-client.ts';
import type { BrowserContext } from 'playwright';

const requestTimeout = Temporal.Duration.from({ seconds: 30 });
// 遅延読込チャンクの到着待ち
const operationLookupAttempts = 10;
const operationLookupInterval = Temporal.Duration.from({ seconds: 1 });
const sessionErrorCodes = new Set([32, 89, 215]);
const alreadyFavoritedCode = 139;
// You have already retweeted this Tweet
const alreadyRepostedCode = 327;
// No status found with that ID
const postNotFoundCode = 144;
const importedCookieLifetime = Temporal.Duration.from({ hours: 24 * 365 });
const homeUrl = 'https://x.com/home';
const profileRedirectTimeout = Temporal.Duration.from({ seconds: 15 });
const profileRedirectInterval = Temporal.Duration.from({ milliseconds: 500 });
const screenNamePattern = /^[A-Za-z0-9_]{1,15}$/;
const likersPageSize = 100;
// 上限到達時は未完了扱い
const likersMaxPages = 5;

export class TwitterWebClient implements TwitterGateway {
	readonly #pool: TwitterBrowserPool;
	readonly #catalog: GraphqlOperationCatalog;

	constructor(deps: { pool: TwitterBrowserPool; catalog: GraphqlOperationCatalog }) {
		this.#pool = deps.pool;
		this.#catalog = deps.catalog;
	}

	findUserByScreenName(ref: TwitterSessionRef, screenName: string): Promise<TwitterProfile | null> {
		return this.#withSession(ref, [graphqlEndpoint('UserByScreenName')], async session => {
			const operation = await this.#operation(session, 'UserByScreenName', `https://x.com/${encodeURIComponent(screenName)}`);
			const response = parseResponse(userByScreenNameSchema, await this.#query(session, operation, { screen_name: screenName }));
			const user = parseUserResult(response.data.user?.result);
			if (user === undefined) return null;
			return { id: user.id, screenName: user.screenName ?? screenName, protected: user.protected };
		});
	}

	listUserPosts(ref: TwitterSessionRef, userId: string): Promise<TwitterPost[]> {
		return this.#withSession(ref, [graphqlEndpoint('UserTweets')], async session => {
			const operation = await this.#operation(session, 'UserTweets', `https://x.com/i/user/${encodeURIComponent(userId)}`);
			const response = parseResponse(
				userTweetsSchema,
				await this.#query(session, operation, {
					userId,
					count: 20,
					includePromotedContent: false,
					withQuickPromoteEligibilityTweetFields: false,
					withVoice: false,
				}),
			);
			const result = response.data.user?.result;
			const timeline = result?.timeline ?? result?.timeline_v2;
			if (timeline === undefined) {
				throw new TwitterClientError('api_changed', 'UserTweets response has no timeline');
			}
			return collectTimelineTweets(timeline);
		});
	}

	listReplies(ref: TwitterSessionRef, postId: string, versions: readonly string[] = []): Promise<TwitterPost[]> {
		return this.#withSession(ref, [graphqlEndpoint('TweetDetail')], async session => {
			const operation = await this.#operation(session, 'TweetDetail', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			const response = parseResponse(
				tweetDetailSchema,
				await this.#query(session, operation, {
					focalTweetId: postId,
					with_rux_injections: false,
					rankingMode: 'Recency',
					includePromotedContent: false,
					withCommunity: false,
					withQuickPromoteEligibilityTweetFields: false,
					withBirdwatchNotes: false,
					withVoice: false,
				}),
			);
			return collectReplies(response, postId, versions);
		});
	}

	// ユーザーを含まないページか継続カーソルなしで最終ページと判定
	listLikers(ref: TwitterSessionRef, postId: string): Promise<Likers> {
		return this.#withSession(ref, [graphqlEndpoint('Favoriters')], async session => {
			const operation = await this.#operation(session, 'Favoriters', `https://x.com/i/status/${encodeURIComponent(postId)}/likes`);
			const likers = new Map<string, TwitterProfile>();
			const likerIds = new Set<string>();
			let unidentified = 0;
			let reachedEnd = false;
			let cursor: string | undefined;
			for (let pageIndex = 0; pageIndex < likersMaxPages && !reachedEnd; pageIndex++) {
				const response = parseResponse(
					favoritersSchema,
					await this.#query(session, operation, {
						tweetId: postId,
						count: likersPageSize,
						includePromotedContent: false,
						...(cursor === undefined ? {} : { cursor }),
					}),
				);
				const page = collectFavoritersPage(response);
				unidentified += page.unidentified;
				for (const id of page.userIds) likerIds.add(id);
				for (const user of page.users) {
					if (user.screenName !== undefined) likers.set(user.id, { id: user.id, screenName: user.screenName, protected: user.protected });
				}
				reachedEnd = page.entryCount === 0 || page.bottomCursor === undefined || page.bottomCursor === cursor;
				cursor = page.bottomCursor;
			}
			return { likers: [...likers.values()], likerIds: [...likerIds], complete: reachedEnd && unidentified === 0 };
		});
	}

	listReposters(ref: TwitterSessionRef, postId: string): Promise<TwitterProfile[]> {
		return this.#withSession(ref, [graphqlEndpoint('Retweeters')], async session => {
			const operation = await this.#operation(session, 'Retweeters', `https://x.com/i/status/${encodeURIComponent(postId)}/retweets`);
			return collectAllPages(async cursor =>
				collectRetweetersPage(
					parseResponse(
						retweetersSchema,
						await this.#query(session, operation, {
							tweetId: postId,
							count: likersPageSize,
							includePromotedContent: false,
							...(cursor === undefined ? {} : { cursor }),
						}),
					),
				),
			);
		});
	}

	createPost(ref: TwitterSessionRef, input: NewTwitterPost): Promise<CreatedPost> {
		// 投稿に必要なAPIの制限中はメディアをアップロードせず拒否, 各要求直前にも再確認
		const endpoints = [graphqlEndpoint('CreateTweet'), ...mediaUploadEndpoints(input.media)];
		return this.#withSession(ref, endpoints, async session => {
			const endpoint = graphqlEndpoint('CreateTweet');
			const limitedUntil = session.rateLimits.limitedUntil(endpoint);
			if (limitedUntil !== undefined) throw rateLimitedError(endpoint, limitedUntil);
			assertMediaUploadAvailable(session, input.media);
			const operation = await this.#operation(session, 'CreateTweet', 'https://x.com/compose/post');
			const mediaIds: string[] = [];
			for (const media of input.media) mediaIds.push(await uploadMedia(session, media));
			const raw = await this.#mutate(session, operation, {
				tweet_text: input.text,
				dark_request: false,
				media: {
					media_entities: mediaIds.map(mediaId => ({ media_id: mediaId, tagged_users: [] })),
					possibly_sensitive: input.sensitive,
				},
				semantic_annotation_ids: [],
				...(input.inReplyToPostId === null ? {} : { reply: { in_reply_to_tweet_id: input.inReplyToPostId, exclude_reply_user_ids: [] } }),
				...(input.quotePostUrl === null ? {} : { attachment_url: input.quotePostUrl }),
				...(input.editOfPostId === null ? {} : { edit_options: { previous_tweet_id: input.editOfPostId } }),
			});
			const response = v.safeParse(createTweetSchema, raw);
			const post = response.success ? parseTweetResult(response.output.data.create_tweet?.tweet_results.result) : undefined;
			if (post === undefined) {
				const errors = extractErrors(raw);
				if (errors !== undefined && errors.length > 0) {
					throw errorFromGraphql(errors, 'rejected');
				}
				throw new TwitterClientError('outcome_unknown', 'CreateTweet response did not contain the created post');
			}
			return { id: post.id, authorId: post.authorId };
		});
	}

	deletePost(ref: TwitterSessionRef, postId: string): Promise<void> {
		return this.#withSession(ref, [graphqlEndpoint('DeleteTweet')], async session => {
			const operation = await this.#operation(session, 'DeleteTweet', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			const raw = await this.#mutate(session, operation, { tweet_id: postId, dark_request: false });
			const errors = extractErrors(raw);
			if (errors !== undefined && errors.length > 0 && !errors.every(error => error.code === postNotFoundCode)) {
				throw errorFromGraphql(errors, 'rejected');
			}
		});
	}

	repostPost(ref: TwitterSessionRef, postId: string): Promise<void> {
		return this.#withSession(ref, [graphqlEndpoint('CreateRetweet')], async session => {
			const operation = await this.#operation(session, 'CreateRetweet', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			verifyRetweetMutation('CreateRetweet', await this.#mutate(session, operation, { tweet_id: postId, dark_request: false }));
		});
	}

	unrepostPost(ref: TwitterSessionRef, postId: string): Promise<void> {
		return this.#withSession(ref, [graphqlEndpoint('DeleteRetweet')], async session => {
			const operation = await this.#operation(session, 'DeleteRetweet', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			verifyRetweetMutation('DeleteRetweet', await this.#mutate(session, operation, { source_tweet_id: postId, dark_request: false }));
		});
	}

	favoritePost(ref: TwitterSessionRef, postId: string): Promise<void> {
		return this.#withSession(ref, [graphqlEndpoint('FavoriteTweet')], async session => {
			const operation = await this.#operation(session, 'FavoriteTweet', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			const raw = await this.#mutate(session, operation, { tweet_id: postId });
			const errors = extractErrors(raw);
			if (errors !== undefined && errors.length > 0 && !errors.every(error => error.code === alreadyFavoritedCode)) {
				throw errorFromGraphql(errors, 'rejected');
			}
		});
	}

	unfavoritePost(ref: TwitterSessionRef, postId: string): Promise<void> {
		return this.#withSession(ref, [graphqlEndpoint('UnfavoriteTweet')], async session => {
			const operation = await this.#operation(session, 'UnfavoriteTweet', `https://x.com/i/status/${encodeURIComponent(postId)}`);
			const raw = await this.#mutate(session, operation, { tweet_id: postId });
			const errors = extractErrors(raw);
			if (errors !== undefined && errors.length > 0) {
				throw errorFromGraphql(errors, 'rejected');
			}
		});
	}

	removeProfile(accountId: string): Promise<void> {
		return this.#pool.removeProfile(accountId);
	}

	importSession(accountId: string, cookies: TwitterSessionCookies, commit: (viewer: TwitterUser) => Promise<void>): Promise<TwitterUser> {
		return this.#pool.run(accountId, async session => {
			const previous = await session.context.cookies();
			await session.context.clearCookies();
			try {
				await session.context.addCookies(toBrowserCookies(cookies));
				const viewer = await readViewer(session);
				await commit(viewer);
				this.#pool.forgetRateLimits(accountId);
				return viewer;
			} catch (error) {
				await restoreCookies(session.context, previous);
				throw error;
			}
		});
	}

	// 別アカウントへの誤操作防止, 制限中のAPIはブラウザ起動前に拒否
	#withSession<T>(ref: TwitterSessionRef, endpoints: readonly string[], task: (session: BrowserSession) => Promise<T>): Promise<T> {
		for (const endpoint of endpoints) {
			const limitedUntil = this.#pool.rateLimitedUntil(ref.accountId, endpoint);
			if (limitedUntil !== undefined) return Promise.reject(rateLimitedError(endpoint, limitedUntil));
		}
		return this.#pool.run(ref.accountId, async session => {
			if (!session.page.url().startsWith('https://x.com/')) {
				await openWebApp(session);
			}
			const cookies = await readSessionCookies(session);
			if (!cookies.signedIn) {
				throw new TwitterClientError('session_expired', 'Twitter session is signed out');
			}
			if (cookies.twitterUserId !== ref.twitterUserId) {
				throw new TwitterClientError('account_mismatch', 'Browser profile is signed in to another Twitter account');
			}
			return task(session);
		});
	}

	async #operation(session: BrowserSession, name: GraphqlOperationName, hintUrl: string): Promise<GraphQLRequest> {
		const loaded = await this.#findLoadedOperation(session, name);
		if (loaded !== undefined) return loaded;
		// 定義を含むチャンクの読込
		await openWebApp(session, hintUrl);
		for (let attempt = 0; attempt < operationLookupAttempts; attempt++) {
			const operation = await this.#findLoadedOperation(session, name);
			if (operation !== undefined) return operation;
			await new Promise(resolve => setTimeout(resolve, operationLookupInterval.total('milliseconds')));
		}
		const scriptUrls = [...session.scriptUrls];
		throw new TwitterClientError(
			'api_changed',
			`GraphQL operation ${name} was not found in the X web app (${scriptUrls.filter(isWebAppScriptUrl).length} web app scripts, script directories: ${summarizeScriptDirectories(scriptUrls)})`,
		);
	}

	async #findLoadedOperation(session: BrowserSession, name: GraphqlOperationName): Promise<GraphQLRequest | undefined> {
		try {
			return await this.#catalog.find([...session.scriptUrls], name);
		} catch (error) {
			throw new TwitterClientError('api_changed', `Could not read the X web app scripts: ${describe(error)}`, { cause: error });
		}
	}

	async #query(session: BrowserSession, operation: GraphQLRequest, variables: Record<string, unknown>): Promise<unknown> {
		const raw = await sendGraphql(session, operation, variables, 'unavailable');
		const errors = extractErrors(raw);
		if (errors !== undefined && errors.some(error => error.code !== undefined && sessionErrorCodes.has(error.code))) {
			throw errorFromGraphql(errors, 'session_expired');
		}
		if (errors !== undefined && errors.length > 0 && !hasData(raw)) {
			throw errorFromGraphql(errors, 'unavailable');
		}
		return raw;
	}

	async #mutate(session: BrowserSession, operation: GraphQLRequest, variables: Record<string, unknown>): Promise<unknown> {
		// 送信後の失敗は反映済みの可能性あり
		const raw = await sendGraphql(session, operation, variables, 'outcome_unknown');
		const errors = extractErrors(raw);
		if (errors !== undefined && errors.some(error => error.code !== undefined && sessionErrorCodes.has(error.code))) {
			throw errorFromGraphql(errors, 'session_expired');
		}
		return raw;
	}
}

// 制限中は未送信で拒否, 当該要求の429と中断とデータなしのコード88はrate_limited, データ付きコード88は制限記録のみ
export async function sendGraphql(
	session: BrowserSession,
	operation: GraphQLRequest,
	variables: Record<string, unknown>,
	failure: 'unavailable' | 'outcome_unknown',
): Promise<unknown> {
	const { rateLimits } = session;
	const endpoint = graphqlEndpoint(operation.operationName);
	const limitedUntil = rateLimits.limitedUntil(endpoint);
	if (limitedUntil !== undefined) throw rateLimitedError(endpoint, limitedUntil);
	const expected = canonicalJson(variables);
	const watcher = watchRequest(session, request => isGraphqlRequestFor(request.url(), request.postData(), operation, expected));
	try {
		let raw: unknown;
		try {
			raw = await withTimeout(session.client.graphQLFullResponse(operation, variables), requestTimeout);
		} catch (error) {
			const outcome = await watcher.outcome();
			if (outcome?.blocked === true) throw rateLimitedError(endpoint, rateLimits.limitedUntil(endpoint), { cause: error });
			// 当該要求に帰属できた429かデータなしのコード88のみ
			const response = outcome?.blocked === false ? outcome.response : undefined;
			if (response !== undefined && (response.status === 429 || (await isRejectedByRateLimitCode(response)))) {
				throw rateLimitedError(endpoint, rateLimits.reject(endpoint, response), { cause: error });
			}
			throw new TwitterClientError(failure, `${operation.operationName} failed: ${describe(error)}`, { cause: error });
		}
		const limitedCode = hasRateLimitedError(raw);
		if (hasData(raw) && !limitedCode) return raw;
		const outcome = await watcher.outcome();
		const response = outcome?.blocked === false ? outcome.response : undefined;
		if (hasData(raw)) {
			rateLimits.reject(endpoint, response);
			return raw;
		}
		if (limitedCode || response?.status === 429) throw rateLimitedError(endpoint, rateLimits.reject(endpoint, response));
		return raw;
	} finally {
		watcher.stop();
	}
}

// GETはクエリ, POSTは本文のvariablesで照合
export function isGraphqlRequestFor(url: string, body: string | null, operation: GraphQLRequest, expectedVariables: string): boolean {
	const parsed = URL.parse(url);
	if (parsed === null || parsed.host !== 'x.com') return false;
	if (parsed.pathname !== `/i/api/graphql/${operation.queryId}/${operation.operationName}`) return false;
	const requested = body === null ? parseJson(parsed.searchParams.get('variables')) : readBodyVariables(parseJson(body));
	return requested !== undefined && canonicalJson(requested) === expectedVariables;
}

function readBodyVariables(body: unknown): unknown {
	return typeof body === 'object' && body !== null && 'variables' in body ? body.variables : undefined;
}

function parseJson(text: string | null): unknown {
	if (text === null) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

// キー順非依存の比較用
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		typeof item === 'object' && item !== null && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: item,
	);
}

// 最終ページまたは上限までのユーザー一覧, screen name不明は除外
export async function collectAllPages(fetchPage: (cursor: string | undefined) => Promise<FavoritersPage>): Promise<TwitterProfile[]> {
	const users = new Map<string, TwitterProfile>();
	let cursor: string | undefined;
	for (let pageIndex = 0; pageIndex < likersMaxPages; pageIndex++) {
		const page = await fetchPage(cursor);
		for (const user of page.users) {
			if (user.screenName !== undefined) users.set(user.id, { id: user.id, screenName: user.screenName, protected: user.protected });
		}
		if (page.entryCount === 0 || page.bottomCursor === undefined || page.bottomCursor === cursor) break;
		cursor = page.bottomCursor;
	}
	return [...users.values()];
}

const retweetResultSchemas = {
	CreateRetweet: v.looseObject({
		data: v.looseObject({
			create_retweet: v.looseObject({ retweet_results: v.looseObject({ result: v.looseObject({ rest_id: v.string() }) }) }),
		}),
	}),
	DeleteRetweet: v.looseObject({
		data: v.looseObject({
			unretweet: v.looseObject({ source_tweet_results: v.looseObject({ result: v.looseObject({ rest_id: v.string() }) }) }),
		}),
	}),
} as const;

// リポスト済みと未リポストは成功扱い, 結果もエラーもない応答は結果不明
export function verifyRetweetMutation(operation: keyof typeof retweetResultSchemas, raw: unknown): void {
	const errors = extractErrors(raw);
	if (errors !== undefined && errors.length > 0) {
		const idempotentCode = operation === 'CreateRetweet' ? alreadyRepostedCode : postNotFoundCode;
		if (errors.every(error => error.code === idempotentCode)) return;
		throw errorFromGraphql(errors, 'rejected');
	}
	if (!v.is(retweetResultSchemas[operation], raw)) {
		throw new TwitterClientError('outcome_unknown', `${operation} response did not contain the result`);
	}
}

// ログイン完了時の確認用, API不使用でブラウザの状態から判定
export async function readViewer(session: BrowserSession): Promise<TwitterUser> {
	// 未ログイン時は/へリダイレクト, auth_tokenとtwidも削除
	await navigate(session, homeUrl);
	const cookies = await readSessionCookies(session);
	if (new URL(session.page.url()).pathname !== '/home' || !cookies.signedIn || cookies.twitterUserId === null) {
		throw new TwitterClientError('session_expired', 'Twitter session is signed out');
	}
	const userId = cookies.twitterUserId;
	await navigate(session, `https://x.com/i/user/${encodeURIComponent(userId)}`);
	const deadline = Temporal.Now.instant().add(profileRedirectTimeout);
	let [segment] = profilePathSegments(session.page.url());
	while (segment === 'i' && Temporal.Instant.compare(Temporal.Now.instant(), deadline) < 0) {
		await new Promise(resolve => setTimeout(resolve, profileRedirectInterval.total('milliseconds')));
		[segment] = profilePathSegments(session.page.url());
	}
	if (segment === undefined || segment === 'i' || segment === 'home' || !screenNamePattern.test(segment)) {
		throw new TwitterClientError('api_changed', 'X did not redirect the user ID to a profile');
	}
	return { id: userId, screenName: segment };
}

async function navigate(session: BrowserSession, url: string): Promise<void> {
	try {
		await session.page.goto(url, { timeout: requestTimeout.total('milliseconds') });
	} catch (error) {
		throw new TwitterClientError('unavailable', `Could not open ${describeUrlForLog(url)}: ${describe(error)}`, { cause: error });
	}
}

function profilePathSegments(url: string): string[] {
	return new URL(url).pathname.split('/').filter(segment => segment !== '');
}

// 調査用, クエリ除外のディレクトリのみ
function summarizeScriptDirectories(urls: readonly string[]): string {
	const directories = new Map<string, number>();
	for (const value of urls) {
		const url = URL.parse(value);
		if (url === null || !url.pathname.endsWith('.js')) continue;
		const directory = `${url.host}${url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1)}`;
		directories.set(directory, (directories.get(directory) ?? 0) + 1);
	}
	return [...directories].map(([directory, count]) => `${directory} x${count}`).join(', ') || 'none';
}

function parseResponse<TSchema extends v.GenericSchema>(schema: TSchema, value: unknown): v.InferOutput<TSchema> {
	const result = v.safeParse(schema, value);
	if (!result.success) {
		throw new TwitterClientError('api_changed', `Unexpected Twitter response: ${v.summarize(result.issues)}`);
	}
	return result.output;
}

function extractErrors(body: unknown): GraphqlErrors | undefined {
	if (typeof body !== 'object' || body === null || !('errors' in body)) return undefined;
	const errors = v.safeParse(graphqlErrorsSchema, body.errors);
	return errors.success ? errors.output : undefined;
}

function hasData(body: unknown): boolean {
	return typeof body === 'object' && body !== null && 'data' in body && body.data !== null && body.data !== undefined;
}

function errorFromGraphql(errors: GraphqlErrors, kind: 'rejected' | 'session_expired' | 'unavailable'): TwitterClientError {
	const message = errors.map(error => (error.code === undefined ? error.message : `${error.code}: ${error.message}`)).join('; ');
	return new TwitterClientError(kind, `Twitter returned errors: ${message}`);
}

type BrowserCookies = Parameters<BrowserContext['addCookies']>[0];

export function toBrowserCookies(cookies: TwitterSessionCookies): BrowserCookies {
	const expires = Temporal.Now.instant().add(importedCookieLifetime).epochMilliseconds / 1000;
	const cookie = (name: string, value: string, httpOnly: boolean, sameSite: 'Lax' | 'None') =>
		({ name, value, domain: '.x.com', path: '/', expires, httpOnly, secure: true, sameSite }) as const;
	return [
		cookie('auth_token', cookies.authToken, true, 'None'),
		cookie('ct0', cookies.ct0, false, 'Lax'),
		cookie('twid', cookies.twid, false, 'None'),
	];
}

async function restoreCookies(context: BrowserContext, previous: BrowserCookies): Promise<void> {
	await context.clearCookies();
	if (previous.length > 0) await context.addCookies(previous);
}
