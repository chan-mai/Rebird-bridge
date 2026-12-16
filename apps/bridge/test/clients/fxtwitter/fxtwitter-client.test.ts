import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	FxTwitterClient,
	parseProfileResponse,
	parseStatusResponse,
	parseStatuses,
	parseSyndicationResponse,
	toInstant,
} from '../../../src/clients/fxtwitter/fxtwitter-client.ts';

const readFixture = (name: string) => readFileSync(new URL(`../../fixtures/fxtwitter/${name}`, import.meta.url), 'utf8');
const account = { id: '783214', screenName: 'X' };
const spaceX = { id: '34743251', screenName: 'SpaceX' };

function fakeFetch(response: Response): { fetch: typeof fetch; urls: string[] } {
	const urls: string[] = [];
	return {
		urls,
		fetch: async input => {
			urls.push(input instanceof Request ? input.url : String(input));
			return response;
		},
	};
}

describe('parseStatuses', () => {
	const posts = () => parseStatuses(JSON.parse(readFixture('statuses.json')), spaceX);

	it('対象アカウントの投稿とリポストだけを抽出, 他者の投稿を除外', () => {
		expect(posts().map(post => post.id)).toEqual([
			'2132551060375933140',
			'2132472493109588240',
			'2132206247483220249',
			'2131031101661683831',
		]);
		expect(posts()[0]).toMatchObject({
			initialPostId: '2132551060375933140',
			authorId: '34743251',
			authorProtected: false,
			isReply: false,
			quote: null,
			repost: null,
		});
		expect(posts()[0]?.createdAt).toEqual(Temporal.Instant.from('2026-12-14T18:59:28Z'));
	});

	it('動画は2.5Mbps以下で最も高いビットレートのMP4, 画像はlargeサイズのURLと代替テキストを取得', () => {
		expect(posts()[0]?.media).toEqual([
			{
				type: 'video',
				url: 'https://video.twimg.com/amplify_video/2132545648889114624/vid/avc1/1280x720/w-Fdc0v-bKh0LJtB.mp4?tag=29',
				mediaType: 'video/mp4',
				width: 3840,
				height: 2160,
				description: null,
			},
		]);
		expect(posts()[1]?.media).toEqual([
			{
				type: 'image',
				url: 'https://pbs.twimg.com/media/HZgQUAKXsAA35eS.jpg?name=large',
				mediaType: 'image/jpeg',
				width: 4031,
				height: 3023,
				description: null,
			},
			{
				type: 'image',
				url: 'https://pbs.twimg.com/media/HZgQUADXMAAiuW5.jpg?name=large',
				mediaType: 'image/jpeg',
				width: 4031,
				height: 3023,
				description: 'Cleared site',
			},
		]);
	});

	it('引用先の投稿と削除済みの引用先のIDを取得', () => {
		expect(posts()[1]?.quote).toMatchObject({
			id: '2120911969087607288',
			post: { id: '2120911969087607288', authorId: '34743251', quote: null },
		});
		expect(posts()[3]?.quote).toEqual({ id: '2131000000000000000', post: null });
	});

	it('リポストは本人の投稿としてリポスト元を保持, リポスト時刻は不明', () => {
		const repost = posts()[2];
		expect(repost).toMatchObject({ authorId: '34743251', text: '', media: [] });
		expect(repost?.repost).toMatchObject({
			id: '2132206247483220249',
			repostedAt: null,
			post: { authorId: '954371342115094528', text: 'The team, the team, the team!!!!!' },
		});
		expect(repost?.repost?.post?.media).toHaveLength(1);
	});

	it('返信は通常の投稿扱い, センシティブ指定を取得', () => {
		expect(posts()[3]).toMatchObject({ isReply: false, sensitive: true, text: expect.stringMatching(/^@NRO_gov /) });
	});

	it('200以外のcodeをunavailable, 形式不正をapi_changedとして拒否', () => {
		expect(() => parseStatuses({ code: 500, results: [] }, spaceX)).toThrow(expect.objectContaining({ kind: 'unavailable' }));
		expect(() => parseStatuses('<html></html>', spaceX)).toThrow(expect.objectContaining({ kind: 'api_changed' }));
	});

	it('空配列のresultsを投稿0件, results欠落をapi_changedとして扱う', () => {
		expect(parseStatuses({ code: 200, results: [] }, spaceX)).toEqual([]);
		expect(() => parseStatuses({ code: 200 }, spaceX)).toThrow(expect.objectContaining({ kind: 'api_changed' }));
	});

	it('時刻を変換できない投稿だけを除外, 正常な投稿を返す', () => {
		const body = JSON.parse(readFixture('statuses.json'));
		body.results[0].created_timestamp = 1.0001;
		body.results[1].created_timestamp = 1e20;

		expect(parseStatuses(body, spaceX).map(post => post.id)).toEqual(['2132206247483220249', '2131031101661683831']);
	});
});

describe('toInstant', () => {
	it('整数ミリ秒かつTemporal.Instantの表現範囲内の秒だけを変換', () => {
		expect(toInstant(1_765_738_768)).toEqual(Temporal.Instant.from('2025-12-14T18:59:28Z'));
		expect(toInstant(1.5)).toEqual(Temporal.Instant.fromEpochMilliseconds(1500));
		expect(toInstant(1.0001)).toBeUndefined();
		expect(toInstant(8.64e12 + 1)).toBeUndefined();
		expect(toInstant(Number.POSITIVE_INFINITY)).toBeUndefined();
	});
});

describe('parseSyndicationResponse', () => {
	it('未編集の投稿は指定ID, 編集後の版は初版のIDを返却', () => {
		const tweet = { __typename: 'Tweet', id_str: '2', edit_control: { edit_tweet_ids: ['2'] } };
		expect(parseSyndicationResponse(tweet, '2')).toBe('2');
		expect(parseSyndicationResponse({ ...tweet, edit_control: { edit_tweet_ids: ['1', '2'] } }, '2')).toBe('1');
		expect(
			parseSyndicationResponse(
				{ ...tweet, edit_control: { initial_tweet_id: '1', edit_control_initial: { edit_tweet_ids: ['1', '2'] } } },
				'2',
			),
		).toBe('1');
	});

	it('削除済みや別IDの応答でnullを返却', () => {
		expect(parseSyndicationResponse({ __typename: 'TweetTombstone' }, '2')).toBeNull();
		expect(parseSyndicationResponse({ __typename: 'Tweet', id_str: '3' }, '2')).toBeNull();
	});

	it('編集履歴のIDが数値IDでない応答をapi_changedとして扱う', () => {
		const tweet = (ids: string[]) => ({ __typename: 'Tweet', id_str: '2', edit_control: { edit_tweet_ids: ids } });

		expect(() => parseSyndicationResponse(tweet(['abc', '2']), '2')).toThrow(expect.objectContaining({ kind: 'api_changed' }));
		expect(() => parseSyndicationResponse(tweet(['99999999999999999999', '2']), '2')).toThrow(
			expect.objectContaining({ kind: 'api_changed' }),
		);
	});
});

describe('parseProfileResponse', () => {
	it('プロフィールと拡大サイズのアイコンおよびバナーURLを取得', () => {
		expect(parseProfileResponse(JSON.parse(readFixture('profile.json')), { id: '783214' })).toEqual({
			id: '783214',
			screenName: 'X',
			name: 'X',
			description: "what's happening?!",
			protected: false,
			avatarUrl: 'https://pbs.twimg.com/profile_images/1955359038532653056/OSHY3ewP_400x400.jpg',
			bannerUrl: 'https://pbs.twimg.com/profile_banners/783214/1690175171/1500x500',
		});
	});

	it('別アカウントのプロフィールをapi_changedとして拒否', () => {
		expect(() => parseProfileResponse(JSON.parse(readFixture('profile.json')), { id: '1' })).toThrow(
			expect.objectContaining({ kind: 'api_changed' }),
		);
	});

	it('pbs.twimg.com以外の画像URLを除外', () => {
		const body = JSON.parse(readFixture('profile.json'));
		body.user.avatar_url = 'https://evil.example/a_normal.jpg';
		body.user.banner_url = null;

		expect(parseProfileResponse(body, { id: '783214' })).toMatchObject({ avatarUrl: null, bannerUrl: null });
	});

	it('存在しないアカウントの応答でnullを返却', () => {
		expect(parseProfileResponse({ code: 404, message: 'User not found' }, { id: '783214' })).toBeNull();
	});
});

describe('parseStatusResponse', () => {
	const postId = '2130800996930449894';

	it('取得できた投稿をavailableと判定', () => {
		expect(parseStatusResponse({ code: 200, status: { type: 'status', id: postId } }, postId)).toBe('available');
	});

	it('投稿がない応答と削除済みのtombstoneをnot_foundと判定', () => {
		expect(parseStatusResponse({ code: 404, status: null, thread: null, author: null }, postId)).toBe('not_found');
		expect(parseStatusResponse({ code: 404, status: { type: 'tombstone', reason: 'deleted' } }, postId)).toBe('not_found');
	});

	it('非公開と凍結の投稿をrestrictedと判定', () => {
		expect(parseStatusResponse({ code: 401, status: null }, postId)).toBe('restricted');
		expect(parseStatusResponse({ code: 404, status: { type: 'tombstone', reason: 'suspended' } }, postId)).toBe('restricted');
	});

	it('statusを含まない404応答と別の投稿をapi_changedとして拒否', () => {
		expect(() => parseStatusResponse({ code: 404, message: 'Not found' }, postId)).toThrow(
			expect.objectContaining({ kind: 'api_changed' }),
		);
		expect(() => parseStatusResponse({ code: 200, status: { type: 'status', id: '1' } }, postId)).toThrow(
			expect.objectContaining({ kind: 'api_changed' }),
		);
	});
});

describe('FxTwitterClient', () => {
	it('ユーザーIDでプロフィールを照会', async () => {
		const { fetch, urls } = fakeFetch(new Response(readFixture('profile.json'), { headers: { 'content-type': 'application/json' } }));

		await expect(new FxTwitterClient(fetch).findProfile('783214')).resolves.toMatchObject({ screenName: 'X' });
		expect(urls).toEqual(['https://api.fxtwitter.com/2/profile/id:783214']);
	});

	it('大文字と小文字を区別せずscreen nameでプロフィールを照会', async () => {
		const { fetch, urls } = fakeFetch(new Response(readFixture('profile.json'), { headers: { 'content-type': 'application/json' } }));

		await expect(new FxTwitterClient(fetch).findProfileByScreenName('x')).resolves.toMatchObject({ id: '783214', screenName: 'X' });
		expect(urls).toEqual(['https://api.fxtwitter.com/2/profile/x']);
	});

	it('screen nameに使えない文字列は照会せずnullを返却', async () => {
		const { fetch, urls } = fakeFetch(new Response(''));

		await expect(new FxTwitterClient(fetch).findProfileByScreenName('rebird.bridge')).resolves.toBeNull();
		expect(urls).toEqual([]);
	});

	it('プロフィールAPIが404を返した時nullを返却', async () => {
		const { fetch } = fakeFetch(new Response('{"code":404,"message":"User not found"}', { status: 404 }));

		await expect(new FxTwitterClient(fetch).findProfile('1')).resolves.toBeNull();
	});

	it('with_replies=1付きのURLで投稿一覧を取得', async () => {
		const { fetch, urls } = fakeFetch(new Response(readFixture('statuses.json'), { headers: { 'content-type': 'application/json' } }));

		await expect(new FxTwitterClient(fetch).listPosts(spaceX)).resolves.toHaveLength(4);
		expect(urls).toEqual(['https://api.fxtwitter.com/2/profile/SpaceX/statuses?count=20&with_replies=1']);
	});

	it('編集履歴を照会, 存在しない投稿でnullを返却', async () => {
		const found = fakeFetch(
			new Response(
				JSON.stringify({
					__typename: 'Tweet',
					id_str: '2132472493109588240',
					edit_control: { edit_tweet_ids: ['2132472493109588000', '2132472493109588240'] },
				}),
			),
		);
		await expect(new FxTwitterClient(found.fetch).findInitialPostId('2132472493109588240')).resolves.toBe('2132472493109588000');
		expect(found.urls).toEqual(['https://cdn.syndication.twimg.com/tweet-result?id=2132472493109588240&token=563cygclevy']);

		const missing = fakeFetch(new Response('', { status: 404 }));
		await expect(new FxTwitterClient(missing.fetch).findInitialPostId('1')).resolves.toBeNull();
	});

	it('投稿一覧の取得失敗をunavailableとして拒否', async () => {
		const { fetch } = fakeFetch(new Response('', { status: 500 }));

		await expect(new FxTwitterClient(fetch).listPosts(account)).rejects.toMatchObject({ kind: 'unavailable' });
	});

	it('不正な識別子はリクエストを送信せずunavailableで拒否', async () => {
		const { fetch, urls } = fakeFetch(new Response(''));
		const client = new FxTwitterClient(fetch);

		await expect(client.findProfile('../1')).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(client.listPosts({ id: '1', screenName: 'a/b' })).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(client.findInitialPostId('1?x=1')).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(client.checkPost('../1')).rejects.toMatchObject({ kind: 'unavailable' });
		expect(urls).toEqual([]);
	});

	it('投稿APIの404応答をnot_foundと判定', async () => {
		const { fetch, urls } = fakeFetch(new Response('{"status":null,"thread":null,"author":null,"code":404}', { status: 404 }));

		await expect(new FxTwitterClient(fetch).checkPost('1900000000000000001')).resolves.toBe('not_found');
		expect(urls).toEqual(['https://api.fxtwitter.com/2/status/1900000000000000001']);
	});

	it('投稿APIの取得失敗をunavailableとして拒否', async () => {
		const { fetch } = fakeFetch(new Response('{"status":null,"code":500}', { status: 500 }));

		await expect(new FxTwitterClient(fetch).checkPost('1900000000000000001')).rejects.toMatchObject({ kind: 'unavailable' });
	});

	it('429応答をrate_limitedとして拒否, retry-afterまで同じホストへの要求を未送信で拒否', async () => {
		const urls: string[] = [];
		let current = Temporal.Instant.from('2026-12-16T00:00:00Z');
		const fetch: typeof globalThis.fetch = async input => {
			const url = input instanceof Request ? input.url : String(input);
			urls.push(url);
			if (url.startsWith('https://api.fxtwitter.com/')) return new Response('', { status: 429, headers: { 'retry-after': '30' } });
			return new Response('', { status: 404 });
		};
		const client = new FxTwitterClient(fetch, () => current);

		await expect(client.checkPost('1900000000000000001')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.checkPost('1900000000000000002')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.findInitialPostId('1900000000000000001')).resolves.toBeNull();
		expect(urls).toEqual([
			'https://api.fxtwitter.com/2/status/1900000000000000001',
			expect.stringMatching(/^https:\/\/cdn\.syndication\.twimg\.com\//),
		]);

		current = current.add({ seconds: 30 });
		await expect(client.checkPost('1900000000000000002')).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(urls).toHaveLength(3);
	});
});
