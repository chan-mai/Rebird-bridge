import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
	collectFavoriters,
	collectFavoritersPage,
	collectReplies,
	collectTimelineTweets,
	createTweetSchema,
	favoritersSchema,
	tweetDetailSchema,
	graphqlErrorsSchema,
	parseTweetResult,
	decodeOnboardingActionBody,
	summarizeOnboardingActionResponse,
	parseUserResult,
	userByScreenNameSchema,
	userTweetsSchema,
} from '../../../src/clients/twitter/responses.ts';
import { readJsonFixture } from '../../support/fixtures.ts';

describe('Twitter response parsing', () => {
	it('UserByScreenNameの応答からユーザー情報を抽出', () => {
		const response = v.parse(userByScreenNameSchema, readJsonFixture('user-by-screen-name.json'));

		expect(parseUserResult(response.data.user?.result)).toEqual({ id: '1234567890', screenName: 'rebird_test', protected: false });
	});

	it('UserUnavailableとundefinedでundefinedを返却', () => {
		expect(parseUserResult({ __typename: 'UserUnavailable' })).toBeUndefined();
		expect(parseUserResult(undefined)).toBeUndefined();
	});

	it('privacyまたはlegacyから非公開設定を読み取り', () => {
		expect(parseUserResult({ __typename: 'User', rest_id: '1', privacy: { protected: true } })?.protected).toBe(true);
		expect(parseUserResult({ __typename: 'User', rest_id: '1', legacy: { protected: true, screen_name: 'old' } })).toEqual({
			id: '1',
			screenName: 'old',
			protected: true,
		});
	});

	it('TweetDetailからプロモーション投稿を除外, 直接の返信だけを収集', () => {
		const response = v.parse(tweetDetailSchema, readJsonFixture('tweet-detail.json'));

		expect(collectReplies(response, '1900000000000000100').map(post => [post.id, post.authorId, post.text])).toEqual([
			['1900000000000000101', '555', '@rebird_test nice post'],
		]);
	});

	it('Favoritersから無効なユーザーを除外, いいねしたユーザーを収集', () => {
		const response = v.parse(favoritersSchema, readJsonFixture('favoriters.json'));

		expect(collectFavoriters(response)).toEqual([
			{ id: '555', screenName: 'replier', protected: false },
			{ id: '666', screenName: 'locked', protected: true },
		]);
	});

	it('Favoritersのページから非表示ユーザー含むユーザーIDと継続カーソルを収集', () => {
		const response = v.parse(favoritersSchema, readJsonFixture('favoriters.json'));

		expect(collectFavoritersPage(response)).toMatchObject({
			userIds: ['555', '666', '999'],
			entryCount: 3,
			unidentified: 0,
			bottomCursor: 'x',
		});
	});

	it('UserTweetsからプロモーションと削除済み投稿を除外, タイムライン投稿を収集', () => {
		const response = v.parse(userTweetsSchema, readJsonFixture('user-tweets.json'));
		const timeline = response.data.user?.result?.timeline ?? response.data.user?.result?.timeline_v2;
		if (timeline === undefined) throw new Error('Fixture has no timeline');

		const posts = collectTimelineTweets(timeline);

		expect(posts.map(post => post.id)).toEqual([
			'1900000000000000003',
			'1900000000000000002',
			'1900000000000000004',
			'1900000000000000005',
			'1900000000000000006',
			'1900000000000000007',
		]);
		const byId = new Map(posts.map(post => [post.id, post]));
		expect(byId.get('1900000000000000003')).toMatchObject({
			authorId: '1234567890',
			authorProtected: false,
			text: 'Third post & more https://example.com/a',
			isReply: false,
			isRepost: false,
			isQuote: false,
			hasMedia: false,
		});
		expect(byId.get('1900000000000000003')?.createdAt).toEqual(Temporal.Instant.from('2026-12-14T10:03:00Z'));
		expect(byId.get('1900000000000000002')?.text).toBe('Second post');
		expect(byId.get('1900000000000000005')?.isReply).toBe(true);
		expect(byId.get('1900000000000000006')?.isRepost).toBe(true);
		expect(byId.get('1900000000000000007')?.hasMedia).toBe(true);
	});

	it('CreateTweetの応答から作成された投稿を抽出', () => {
		const response = v.parse(createTweetSchema, readJsonFixture('create-tweet.json'));

		expect(parseTweetResult(response.data.create_tweet?.tweet_results.result)).toMatchObject({
			id: '1900000000000000100',
			authorId: '1234567890',
			text: 'Hello from the fediverse',
		});
	});

	it('重複エラーのCreateTweetは投稿を返さずエラーコード187を抽出', () => {
		const raw = readJsonFixture('create-tweet-duplicate.json');
		const response = v.parse(createTweetSchema, raw);

		expect(parseTweetResult(response.data.create_tweet?.tweet_results.result)).toBeUndefined();
		const errors = typeof raw === 'object' && raw !== null && 'errors' in raw ? v.parse(graphqlErrorsSchema, raw.errors) : [];
		expect(errors.map(error => error.code)).toEqual([187]);
	});

	it('セッション切れのエラー応答からエラーコード32を抽出', () => {
		const raw = readJsonFixture('session-expired.json');
		const errors = typeof raw === 'object' && raw !== null && 'errors' in raw ? v.parse(graphqlErrorsSchema, raw.errors) : [];

		expect(errors.map(error => error.code)).toEqual([32]);
	});

	it('作成者を解析できない投稿は非公開扱い, note_tweetの展開URL付き本文を優先', () => {
		const post = parseTweetResult({
			rest_id: '1',
			note_tweet: {
				note_tweet_results: {
					result: { text: 'long https://t.co/x', entity_set: { urls: [{ url: 'https://t.co/x', expanded_url: 'https://example.com' }] } },
				},
			},
			legacy: { full_text: 'short', created_at: 'Mon Dec 14 10:00:00 +0000 2026', user_id_str: '1' },
		});

		expect(post).toMatchObject({ authorProtected: true, text: 'long https://example.com' });
	});

	it('created_atが不正な投稿でundefinedを返却', () => {
		expect(parseTweetResult({ rest_id: '1', legacy: { full_text: 'x', created_at: 'invalid', user_id_str: '1' } })).toBeUndefined();
	});
});

describe('summarizeOnboardingActionResponse', () => {
	it('オンボーディング応答から構造名とエラー詳細を抽出', () => {
		const body =
			'E\u0001\u0004page\nonboarding\u0007section\u0006signup\tcomponent\u000bbegin_login\u0001errors\u0001\u0005error\u0011username_or_email\u0002アカウントが見つかりません。';
		expect(summarizeOnboardingActionResponse(body)).toEqual({
			page: 'onboarding',
			section: 'signup',
			component: 'begin_login',
			errorDetails: ['error', 'username_or_email', 'アカウントが見つかりません。'],
		});
	});

	it('構造名とエラーを含まない応答でnullと空配列を返却', () => {
		expect(summarizeOnboardingActionResponse('g\u0001$2befcad6-9746 passkey_session_token')).toEqual({
			page: null,
			section: null,
			component: null,
			errorDetails: [],
		});
	});
});

describe('decodeOnboardingActionBody', () => {
	it('Windows-1252経由で再符号化されたUTF-8文字列を復元', () => {
		const original = Buffer.from('\u0001errors\u0002そのユーザー名', 'utf8');
		const windows1252 = new Map([
			[0x81, 0x81],
			[0x83, 0x0192],
			[0x9d, 0x9d],
			[0x8c, 0x0152],
			[0x82, 0x201a],
		]);
		const mojibake = Array.from(original, byte => String.fromCodePoint(windows1252.get(byte) ?? byte)).join('');

		expect(decodeOnboardingActionBody(Buffer.from(mojibake, 'utf8'))).toBe('\u0001errors\u0002そのユーザー名');
	});
});
