import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { collectRetweetersPage, retweetersSchema } from '../../../src/clients/twitter/responses.ts';
import { collectAllPages, toBrowserCookies, verifyRetweetMutation } from '../../../src/clients/twitter/web-client.ts';

describe('toBrowserCookies', () => {
	it('x.com向けに有効期限1年のブラウザCookieを生成', () => {
		const now = Temporal.Now.instant().epochMilliseconds / 1000;
		const cookies = toBrowserCookies({ authToken: 'token', ct0: 'csrf', twid: 'u%3D1' });

		expect(cookies.map(cookie => [cookie.name, cookie.value, cookie.httpOnly, cookie.sameSite])).toEqual([
			['auth_token', 'token', true, 'None'],
			['ct0', 'csrf', false, 'Lax'],
			['twid', 'u%3D1', false, 'None'],
		]);
		for (const cookie of cookies) {
			expect(cookie.domain).toBe('.x.com');
			expect(cookie.expires).toBeGreaterThan(now + 364 * 86_400);
		}
	});
});

describe('collectAllPages', () => {
	const retweetersPage = (users: { id: string; screenName: string }[], bottomCursor: string | undefined) =>
		collectRetweetersPage(
			v.parse(retweetersSchema, {
				data: {
					retweeters_timeline: {
						timeline: {
							instructions: [
								{
									type: 'TimelineAddEntries',
									entries: [
										...users.map(user => ({
											entryId: `user-${user.id}`,
											content: {
												itemContent: {
													itemType: 'TimelineUser',
													user_results: { result: { __typename: 'User', rest_id: user.id, core: { screen_name: user.screenName } } },
												},
											},
										})),
										...(bottomCursor === undefined
											? []
											: [{ entryId: `cursor-bottom-${bottomCursor}`, content: { cursorType: 'Bottom', value: bottomCursor } }]),
									],
								},
							],
						},
					},
				},
			}),
		);

	it('次ページカーソルをたどり2ページ目にだけいるリポストした利用者も収集', async () => {
		const cursors: (string | undefined)[] = [];
		const pages = new Map([
			['first', retweetersPage([{ id: '1', screenName: 'one' }], 'c1')],
			['c1', retweetersPage([{ id: '2', screenName: 'two' }], 'c2')],
			['c2', retweetersPage([], 'c3')],
		]);

		const users = await collectAllPages(async cursor => {
			cursors.push(cursor);
			return pages.get(cursor ?? 'first') ?? retweetersPage([], undefined);
		});

		expect(users.map(user => user.screenName)).toEqual(['one', 'two']);
		expect(cursors).toEqual([undefined, 'c1', 'c2']);
	});
});

describe('verifyRetweetMutation', () => {
	const result = { result: { __typename: 'Tweet', rest_id: '1' } };

	it('操作ごとの結果を含む応答を成功として扱う', () => {
		expect(() => verifyRetweetMutation('CreateRetweet', { data: { create_retweet: { retweet_results: result } } })).not.toThrow();
		expect(() => verifyRetweetMutation('DeleteRetweet', { data: { unretweet: { source_tweet_results: result } } })).not.toThrow();
	});

	it('既知の冪等エラーを成功, その他のエラーをrejectedとして扱う', () => {
		const error = (code: number) => ({ errors: [{ code, message: 'error' }], data: {} });

		expect(() => verifyRetweetMutation('CreateRetweet', error(327))).not.toThrow();
		expect(() => verifyRetweetMutation('DeleteRetweet', error(144))).not.toThrow();
		expect(() => verifyRetweetMutation('CreateRetweet', error(144))).toThrow(expect.objectContaining({ kind: 'rejected' }));
	});

	it('結果もエラーもない応答と別の操作の結果をoutcome_unknownとして扱う', () => {
		expect(() => verifyRetweetMutation('CreateRetweet', { data: {} })).toThrow(expect.objectContaining({ kind: 'outcome_unknown' }));
		expect(() => verifyRetweetMutation('DeleteRetweet', { data: { create_retweet: { retweet_results: result } } })).toThrow(
			expect.objectContaining({ kind: 'outcome_unknown' }),
		);
	});
});
