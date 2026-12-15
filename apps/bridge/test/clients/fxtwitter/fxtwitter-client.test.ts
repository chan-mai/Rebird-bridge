import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FxTwitterClient, parseFeed, parseProfileResponse, parseStatusResponse } from '../../../src/clients/fxtwitter/fxtwitter-client.ts';

const readFixture = (name: string) => readFileSync(new URL(`../../fixtures/fxtwitter/${name}`, import.meta.url), 'utf8');
const account = { id: '783214', screenName: 'X' };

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

describe('parseFeed', () => {
	it('対象アカウントの投稿だけを抽出, 引用とメディアの有無を判定', () => {
		const posts = parseFeed(readFixture('feed.xml'), account);

		expect(posts.map(post => post.id)).toEqual([
			'2130800996930449894',
			'2121716160898994388',
			'2121037816888963401',
			'2114811125426700635',
		]);
		expect(posts[0]).toMatchObject({
			authorId: '783214',
			authorProtected: false,
			text: 'biohacking my thumbs so i can post more',
			isReply: false,
			isRepost: false,
			isQuote: false,
			hasMedia: false,
		});
		expect(posts[0]?.createdAt).toEqual(Temporal.Instant.from('2026-12-09T23:05:20Z'));
		expect(posts[1]).toMatchObject({ isQuote: true, hasMedia: false });
		expect(posts[2]).toMatchObject({ isQuote: false, hasMedia: true });
		// 返信は通常の投稿扱い
		expect(posts[3]).toMatchObject({ text: '@petersellis @SpaceX to the stars 🚀', isReply: false });
	});

	it('本文の改行とエスケープ文字を復元', () => {
		const xml =
			'<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>X</title>' +
			'<item><link>https://x.com/x/status/1</link><pubDate>Wed, 09 Dec 2026 23:05:20 GMT</pubDate>' +
			'<description><![CDATA[<p>a &amp; b&apos;s &lt;tag&gt;<br />\n<br />\nnext</p>]]></description></item></channel></rss>';

		expect(parseFeed(xml, account)).toEqual([expect.objectContaining({ id: '1', text: "a & b's <tag>\n\nnext" })]);
	});

	it('投稿を含まないRSSチャンネルで空配列を返却', () => {
		expect(parseFeed('<rss version="2.0"><channel><title>X</title></channel></rss>', account)).toEqual([]);
	});

	it('RSS以外の応答をapi_changedとして拒否', () => {
		expect(() => parseFeed('<html><body>error</body></html>', account)).toThrow(expect.objectContaining({ kind: 'api_changed' }));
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

	it('with_replies=1付きのURLでフィードを取得', async () => {
		const { fetch, urls } = fakeFetch(
			new Response(readFixture('feed.xml'), { headers: { 'content-type': 'application/rss+xml; charset=utf-8' } }),
		);

		await expect(new FxTwitterClient(fetch).listPosts(account)).resolves.toHaveLength(4);
		expect(urls).toEqual(['https://fxtwitter.com/X/feed.xml?count=20&with_replies=1']);
	});

	it('フィードの取得失敗をunavailableとして拒否', async () => {
		const { fetch } = fakeFetch(new Response('', { status: 500 }));

		await expect(new FxTwitterClient(fetch).listPosts(account)).rejects.toMatchObject({ kind: 'unavailable' });
	});

	it('不正な識別子はリクエストを送信せずunavailableで拒否', async () => {
		const { fetch, urls } = fakeFetch(new Response(''));
		const client = new FxTwitterClient(fetch);

		await expect(client.findProfile('../1')).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(client.listPosts({ id: '1', screenName: 'a/b' })).rejects.toMatchObject({ kind: 'unavailable' });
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
});
