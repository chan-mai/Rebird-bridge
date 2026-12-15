import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
	collectFavoriters,
	collectFavoritersPage,
	collectReplies,
	collectRetweeters,
	collectTimelineTweets,
	createTweetSchema,
	favoritersSchema,
	tweetDetailSchema,
	graphqlErrorsSchema,
	parseTweetResult,
	decodeOnboardingActionBody,
	summarizeOnboardingActionResponse,
	parseUserResult,
	retweetersSchema,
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
			initialPostId: '1900000000000000003',
			isReply: false,
			media: [],
			sensitive: false,
			quote: null,
			repost: null,
		});
		expect(byId.get('1900000000000000003')?.createdAt).toEqual(Temporal.Instant.from('2026-12-14T10:03:00Z'));
		expect(byId.get('1900000000000000002')?.text).toBe('Second post');
		expect(byId.get('1900000000000000005')?.isReply).toBe(true);
		expect(byId.get('1900000000000000006')?.repost).toMatchObject({
			id: '1800000000000000000',
			repostedAt: Temporal.Instant.from('2026-12-14T10:06:00Z'),
			post: { id: '1800000000000000000', authorId: '777', text: 'hi' },
		});
		// 本文末尾のメディアURLを除去
		expect(byId.get('1900000000000000007')).toMatchObject({
			text: 'Look',
			media: [
				{
					type: 'image',
					url: 'https://pbs.twimg.com/media/x.jpg?name=large',
					mediaType: 'image/jpeg',
					width: 1,
					height: 1,
					description: null,
				},
			],
		});
	});

	it('動画, GIF, 代替テキスト, 引用, 編集履歴, センシティブ指定を取得', () => {
		const tweet = (id: string, legacy: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
			__typename: 'Tweet',
			rest_id: id,
			core: { user_results: { result: { __typename: 'User', rest_id: '1234567890', privacy: { protected: false } } } },
			legacy: { created_at: 'Mon Dec 14 10:00:00 +0000 2026', user_id_str: '1234567890', full_text: '', ...legacy },
			...extra,
		});
		const quoted = tweet('1900000000000000050', { full_text: 'quoted' });
		const post = parseTweetResult(
			tweet(
				'1900000000000000060',
				{
					full_text: 'Edited &amp; quoted https://t.co/media https://t.co/quote',
					possibly_sensitive: true,
					is_quote_status: true,
					quoted_status_id_str: '1900000000000000050',
					quoted_status_permalink: { expanded: 'https://x.com/rebird_test/status/1900000000000000050' },
					entities: {
						urls: [{ url: 'https://t.co/quote', expanded_url: 'https://x.com/rebird_test/status/1900000000000000050' }],
						media: [{ url: 'https://t.co/media' }],
					},
					extended_entities: {
						media: [
							{
								type: 'video',
								url: 'https://t.co/media',
								media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg',
								ext_alt_text: 'A launch',
								original_info: { width: 1280, height: 720 },
								video_info: {
									variants: [
										{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/a.m3u8' },
										{ content_type: 'video/mp4', url: 'https://video.twimg.com/high.mp4', bitrate: 10_000_000 },
										{ content_type: 'video/mp4', url: 'https://video.twimg.com/mid.mp4', bitrate: 2_176_000 },
										{ content_type: 'video/mp4', url: 'https://evil.example/low.mp4', bitrate: 256_000 },
									],
								},
							},
							{
								type: 'animated_gif',
								media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/b.jpg',
								video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/tweet_video/b.mp4', bitrate: 0 }] },
							},
						],
					},
				},
				{
					edit_control: {
						initial_tweet_id: '1900000000000000055',
						edit_control_initial: { edit_tweet_ids: ['1900000000000000055', '1900000000000000060'] },
					},
					quoted_status_result: { result: quoted },
				},
			),
		);

		expect(post).toMatchObject({
			id: '1900000000000000060',
			initialPostId: '1900000000000000055',
			text: 'Edited & quoted',
			sensitive: true,
			quote: { id: '1900000000000000050', post: { id: '1900000000000000050', text: 'quoted' } },
			repost: null,
			media: [
				{
					type: 'video',
					url: 'https://video.twimg.com/mid.mp4',
					mediaType: 'video/mp4',
					width: 1280,
					height: 720,
					description: 'A launch',
				},
				{
					type: 'gif',
					url: 'https://video.twimg.com/tweet_video/b.mp4',
					mediaType: 'video/mp4',
					width: null,
					height: null,
					description: null,
				},
			],
		});
	});

	it('entities.urlsが空の引用で本文末尾の引用先の短縮URLだけを除去', () => {
		const post = parseTweetResult({
			__typename: 'Tweet',
			rest_id: '1900000000000000080',
			legacy: {
				created_at: 'Mon Dec 14 10:00:00 +0000 2026',
				user_id_str: '1234567890',
				full_text: 'see https://t.co/other and this https://t.co/quote',
				is_quote_status: true,
				quoted_status_id_str: '1900000000000000050',
				quoted_status_permalink: { url: 'https://t.co/quote', expanded: 'https://x.com/a/status/1900000000000000050' },
				entities: { urls: [] },
			},
		});

		expect(post?.text).toBe('see https://t.co/other and this');
	});

	it('引用先IDがない時本文末尾の引用リンクを残し, quoteをnull', () => {
		const post = parseTweetResult({
			__typename: 'Tweet',
			rest_id: '1900000000000000081',
			legacy: {
				created_at: 'Mon Dec 14 10:00:00 +0000 2026',
				user_id_str: '1234567890',
				full_text: 'https://t.co/quote',
				is_quote_status: true,
				quoted_status_permalink: { url: 'https://t.co/quote', expanded: 'https://x.com/a/status/1900000000000000050' },
				entities: { urls: [] },
			},
		});

		expect(post).toMatchObject({ text: 'https://t.co/quote', quote: null });
	});

	it('編集履歴の初版IDが数値IDでない投稿だけを解析対象外とし, 例外を出さない', () => {
		const tweet = (id: string, editControl: unknown) => ({
			__typename: 'Tweet',
			rest_id: id,
			legacy: { created_at: 'Mon Dec 14 10:00:00 +0000 2026', user_id_str: '1234567890', full_text: 'text' },
			edit_control: editControl,
		});
		const timeline = v.parse(userTweetsSchema, {
			data: {
				user: {
					result: {
						timeline: {
							timeline: {
								instructions: [
									{
										type: 'TimelineAddEntries',
										entries: [
											tweet('1900000000000000091', { initial_tweet_id: 'not-a-number' }),
											tweet('1900000000000000092', { edit_tweet_ids: ['1900000000000000090', '1900000000000000092'] }),
										].map((result, index) => ({
											entryId: `tweet-${index}`,
											content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result } } },
										})),
									},
								],
							},
						},
					},
				},
			},
		});
		const instructions = timeline.data.user?.result?.timeline;
		if (instructions === undefined) throw new Error('Timeline is missing');

		expect(collectTimelineTweets(instructions).map(post => [post.id, post.initialPostId])).toEqual([
			['1900000000000000092', '1900000000000000090'],
		]);
	});

	it('変換できない添付のURLを本文に残し, 変換できた添付のURLだけを除去', () => {
		const video = (url: string, variants: unknown[]) => ({
			type: 'video',
			url,
			media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg',
			video_info: { variants },
		});
		const parse = (entity: unknown) =>
			parseTweetResult({
				__typename: 'Tweet',
				rest_id: '1900000000000000090',
				legacy: {
					created_at: 'Mon Dec 14 10:00:00 +0000 2026',
					user_id_str: '1234567890',
					full_text: 'launch https://t.co/video',
					entities: { media: [{ url: 'https://t.co/video' }] },
					extended_entities: { media: [entity] },
				},
			});

		const unavailable = parse(
			video('https://t.co/video', [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/a.m3u8' }]),
		);
		const available = parse(
			video('https://t.co/video', [{ content_type: 'video/mp4', url: 'https://video.twimg.com/a.mp4', bitrate: 256_000 }]),
		);

		expect(unavailable).toMatchObject({ text: 'launch https://t.co/video', media: [] });
		expect(available).toMatchObject({ text: 'launch', media: [{ type: 'video', url: 'https://video.twimg.com/a.mp4' }] });
	});

	it('元投稿を解析できないリポストもリポストとして扱い, ID不明時はidをnull', () => {
		const retweet = (legacy: Record<string, unknown>) =>
			parseTweetResult({
				__typename: 'Tweet',
				rest_id: '1900000000000000070',
				legacy: {
					created_at: 'Mon Dec 14 10:00:00 +0000 2026',
					user_id_str: '1234567890',
					full_text: 'RT @gone: deleted',
					...legacy,
				},
			});

		expect(retweet({ retweeted_status_result: { result: { __typename: 'TweetTombstone' } } })?.repost).toMatchObject({
			id: null,
			post: null,
		});
		expect(retweet({ retweeted_status_results: { rest_id: '1800000000000000001' } })?.repost).toMatchObject({
			id: '1800000000000000001',
			post: null,
		});
		expect(retweet({})?.repost).toBeNull();
	});

	it('Retweetersからリポストしたユーザーを収集', () => {
		const entry = (user: unknown) => ({
			entryId: 'user-555',
			content: { itemContent: { itemType: 'TimelineUser', user_results: { result: user } } },
		});
		const response = v.parse(retweetersSchema, {
			data: {
				retweeters_timeline: {
					timeline: {
						instructions: [
							{
								type: 'TimelineAddEntries',
								entries: [
									entry({ __typename: 'User', rest_id: '555', core: { screen_name: 'reposter' } }),
									entry({ __typename: 'UserUnavailable' }),
								],
							},
						],
					},
				},
			},
		});

		expect(collectRetweeters(response)).toEqual([{ id: '555', screenName: 'reposter', protected: false }]);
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
