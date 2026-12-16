import {
	activityResponseSchema,
	apiPaths,
	errorResponseSchema,
	fediverseAccountResponseSchema,
	subscriptionDetailSchema,
	subscriptionListResponseSchema,
	twitterAccountResponseSchema,
} from '@rebird/contracts';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInternalApp } from '../../src/app.ts';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { FediverseAccountService } from '../../src/services/fediverse-account-service.ts';
import { SubscriptionService } from '../../src/services/subscription-service.ts';
import { TwitterAccountService } from '../../src/services/twitter-account-service.ts';
import { createClock } from '../support/clock.ts';
import {
	createTestRepositories,
	remoteActor,
	required,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';
import { FakeFediverse, FakePublicTwitter, FakeTwitter, FakeTwitterLogins } from '../support/fakes.ts';

import type { Authenticator } from '../../src/routes/session.ts';
import type { TestRepositories } from '../support/database.ts';
import type { Hono } from 'hono';

const base = 'http://127.0.0.1:8081';
const alice = remoteActor('alice');
const sessionHeader = 'x-test-user';

describe('internal API', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let fediverse: FakeFediverse;
	let logins: FakeTwitterLogins;
	let authRequests: Request[];
	let app: Hono;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		twitter = new FakeTwitter();
		twitter.profiles.set('rebird_test', { id: '1234567890', screenName: 'rebird_test', protected: false });
		fediverse = new FakeFediverse();
		fediverse.addActor(alice);
		logins = new FakeTwitterLogins();
		authRequests = [];
		const clock = createClock();
		const authenticate: Authenticator = async headers => {
			const userId = headers.get(sessionHeader);
			return userId === null ? null : { userId, setCookie: ['session=renewed; Path=/'] };
		};
		app = createInternalApp({
			handleAuth: async request => {
				authRequests.push(request);
				return new Response('auth', { status: 200 });
			},
			authenticate,
			fediverseAccounts: new FediverseAccountService({ ...repositories, fediverse, now: clock.now }),
			twitterAccounts: new TwitterAccountService({ ...repositories, twitter, logins, now: clock.now }),
			subscriptions: new SubscriptionService({
				...repositories,
				twitter,
				publicTwitter: new FakePublicTwitter(),
				fediverse,
				now: clock.now,
			}),
			describeProxyActor: proxyActor => fediverse.describeProxyActor(proxyActor),
			handleHost: () => fediverse.handleHost(),
			twitterActions: repositories.twitterActions,
			config: { internalAllowedHosts: ['127.0.0.1', 'localhost'] },
		});
	});

	afterEach(() => repositories.close());

	const request = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
		app.request(`${base}${path}`, {
			method,
			headers: { [sessionHeader]: 'user-1', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
			...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
		});

	const errorOf = async (response: Response) => ({
		status: response.status,
		code: v.parse(errorResponseSchema, await response.json()).error.code,
	});

	const seedAccounts = () => {
		seedVerifiedFediverseAccount(repositories, 'user-1', alice);
		seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
	};

	describe('guards', () => {
		it('セッションがない時401とunauthorizedを返却', async () => {
			const response = await app.request(`${base}${apiPaths.fediverseAccount}`);

			expect(await errorOf(response)).toEqual({ status: 401, code: 'unauthorized' });
		});

		it('許可されていないHostヘッダーで403とinvalid_requestを返却', async () => {
			const response = await app.request(`http://evil.example${apiPaths.fediverseAccount}`, { headers: { [sessionHeader]: 'user-1' } });

			expect(await errorOf(response)).toEqual({ status: 403, code: 'invalid_request' });
		});

		it('OriginまたはSec-Fetch-Siteを含むブラウザからの直接要求を403で拒否', async () => {
			expect(await errorOf(await request('GET', apiPaths.fediverseAccount, undefined, { origin: 'http://localhost:3000' }))).toEqual({
				status: 403,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('GET', apiPaths.fediverseAccount, undefined, { 'sec-fetch-site': 'same-origin' }))).toEqual({
				status: 403,
				code: 'invalid_request',
			});
		});

		it('セッションなしで認証パスを認証ハンドラへ転送', async () => {
			const response = await app.request(`${base}${apiPaths.auth}/get-session`);

			expect(response.status).toBe(200);
			expect(await response.text()).toBe('auth');
			expect(authRequests.map(item => new URL(item.url).pathname)).toEqual([`${apiPaths.auth}/get-session`]);
		});

		it('セッションが延長された時Set-Cookieヘッダーを応答へ付与', async () => {
			const response = await request('GET', apiPaths.fediverseAccount);

			expect(response.headers.get('set-cookie')).toBe('session=renewed; Path=/');
		});

		it('未知のパスにエラー形式で404を返却', async () => {
			expect(await errorOf(await request('GET', '/api/unknown'))).toEqual({ status: 404, code: 'not_found' });
		});
	});

	describe('fediverse account', () => {
		it('Fediverseアカウントの紐付け, 認証, 転送有効化, 解除を実行', async () => {
			expect(v.parse(fediverseAccountResponseSchema, await (await request('GET', apiPaths.fediverseAccount)).json())).toEqual({
				account: null,
			});

			const linked = await request('PUT', apiPaths.fediverseAccount, { handle: ' @alice@social.example ' });
			expect(linked.status).toBe(200);
			const pending = v.parse(fediverseAccountResponseSchema, await linked.json()).account;
			expect(pending).toMatchObject({ status: 'pending_verification', actorId: alice.id, verifiedAt: null });
			expect(pending?.verification?.expiresAt).toBe('2026-12-14T12:15:00Z');
			expect(pending?.verification?.resendAvailableAt).toBe('2026-12-14T12:01:00Z');

			const verified = await request('POST', apiPaths.fediverseAccountVerify, { code: fediverse.lastVerificationCode() });
			expect(verified.status).toBe(200);
			expect(v.parse(fediverseAccountResponseSchema, await verified.json()).account).toMatchObject({
				status: 'verified',
				verification: null,
			});

			const forwarding = await request('PUT', apiPaths.fediverseAccountForwarding, { enabled: true });
			expect(v.parse(fediverseAccountResponseSchema, await forwarding.json()).account).toMatchObject({
				forwardPosts: true,
				followState: 'requested',
			});

			expect((await request('DELETE', apiPaths.fediverseAccount)).status).toBe(204);
			expect(fediverse.unfollows).toHaveLength(1);
		});

		it('不正なリクエストボディを400で拒否', async () => {
			expect(await errorOf(await request('PUT', apiPaths.fediverseAccount, { handle: 'not-a-handle' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('POST', apiPaths.fediverseAccountVerify, { code: 'abc' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('PUT', apiPaths.fediverseAccountForwarding, { enabled: 'yes' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('PUT', apiPaths.fediverseAccount, '{'))).toEqual({ status: 400, code: 'invalid_request' });
		});

		it('サービス層のエラーコードを対応するHTTPステータスへ変換', async () => {
			expect(await errorOf(await request('POST', apiPaths.fediverseAccountResend))).toEqual({ status: 404, code: 'not_found' });
			await request('PUT', apiPaths.fediverseAccount, { handle: '@alice@social.example' });
			expect(await errorOf(await request('POST', apiPaths.fediverseAccountResend))).toEqual({ status: 429, code: 'too_many_requests' });
			expect(await errorOf(await request('POST', apiPaths.fediverseAccountVerify, { code: '0000-0000' }))).toEqual({
				status: 400,
				code: 'verification_failed',
			});
			expect(await errorOf(await request('PUT', apiPaths.fediverseAccountForwarding, { enabled: true }))).toEqual({
				status: 409,
				code: 'invalid_state',
			});
		});

		it('想定外の例外で詳細を返さず500を返却', async () => {
			expect(await errorOf(await request('PUT', apiPaths.fediverseAccount, { handle: '@nobody@social.example' }))).toEqual({
				status: 500,
				code: 'internal_error',
			});
		});
	});

	describe('twitter account', () => {
		it('認証済みFediverseアカウントがない時ログイン開始を409で拒否', async () => {
			expect(await errorOf(await request('POST', apiPaths.twitterLogin))).toEqual({ status: 409, code: 'invalid_state' });
		});

		it('Twitterログインの開始, 入力受付, サインイン完了後の取得と削除を実行', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			const started = await request('POST', apiPaths.twitterLogin);
			expect(started.status).toBe(202);
			expect(v.parse(twitterAccountResponseSchema, await started.json())).toEqual({ account: null, login: { status: 'waiting' } });

			const input = await request('POST', apiPaths.twitterLoginInput, { type: 'key', key: 'Enter' });
			expect(input.status).toBe(204);
			const login = required([...logins.logins.values()][0], 'login');
			expect(login.inputs).toEqual([{ type: 'key', key: 'Enter' }]);

			await login.signIn({ id: '1', screenName: 'alice' });
			const current = v.parse(twitterAccountResponseSchema, await (await request('GET', apiPaths.twitterAccount)).json());
			expect(current).toMatchObject({
				account: { status: 'active', twitterUserId: '1', screenName: 'alice', lastError: null },
				login: null,
			});

			expect((await request('DELETE', apiPaths.twitterAccount)).status).toBe(204);
			expect(twitter.removedProfiles).toEqual([login.accountId]);
		});

		it('ログイン開始前の操作入力を404, 不正な入力内容を400で拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			expect(await errorOf(await request('POST', apiPaths.twitterLoginInput, { type: 'key', key: 'Enter' }))).toEqual({
				status: 404,
				code: 'not_found',
			});
			await request('POST', apiPaths.twitterLogin);
			expect(await errorOf(await request('POST', apiPaths.twitterLoginInput, { type: 'click', x: -1, y: 0 }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('POST', apiPaths.twitterLoginInput, { type: 'key', key: 'F5' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
		});

		it('Twitterアカウントが存在しない時サインアウトを404で拒否', async () => {
			expect(await errorOf(await request('DELETE', apiPaths.twitterAccount))).toEqual({ status: 404, code: 'not_found' });
		});

		it('ブラウザからコピーしたCookieを取り込み, 有効なアカウントを返却', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			twitter.sessionViewers.set('token-1', { id: '1', screenName: 'alice' });

			const response = await request('POST', apiPaths.twitterSession, {
				cookie: 'cookie: guest_id=v1; auth_token=token-1; ct0=csrf; twid=u%3D1',
			});

			expect(response.status).toBe(200);
			expect(v.parse(twitterAccountResponseSchema, await response.json())).toMatchObject({
				account: { status: 'active', twitterUserId: '1', screenName: 'alice' },
				login: null,
			});
		});

		it('必須Cookie欠落を400, 未ログインCookieを422で拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			expect(await errorOf(await request('POST', apiPaths.twitterSession, { cookie: 'auth_token=token-1; ct0=csrf' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('POST', apiPaths.twitterSession, { cookie: 'auth_token=expired; ct0=csrf; twid=u%3D1' }))).toEqual(
				{
					status: 422,
					code: 'twitter_session_invalid',
				},
			);
		});
	});

	describe('subscriptions', () => {
		it('購読の追加, 一覧取得, 詳細取得, 削除を実行', async () => {
			seedAccounts();

			const created = await request('POST', apiPaths.subscriptions, { screenName: '@rebird_test' });
			expect(created.status).toBe(201);
			const detail = v.parse(subscriptionDetailSchema, await created.json());
			expect(detail).toMatchObject({
				twitter: { userId: '1234567890', screenName: 'rebird_test', avatarUrl: null },
				proxyActor: { handle: '@rebird_test@bridge.example' },
				following: false,
				sync: { lastPolledAt: null, lastError: null },
				recentPosts: [],
			});

			const list = v.parse(subscriptionListResponseSchema, await (await request('GET', apiPaths.subscriptions)).json());
			expect(list.subscriptions.map(item => item.id)).toEqual([detail.id]);
			expect(list.handleHost).toBe('bridge.example');
			const shown = v.parse(subscriptionDetailSchema, await (await request('GET', apiPaths.subscription(detail.id))).json());
			expect(shown.id).toBe(detail.id);

			expect((await request('DELETE', apiPaths.subscription(detail.id))).status).toBe(204);
			expect(await errorOf(await request('GET', apiPaths.subscription(detail.id)))).toEqual({ status: 404, code: 'not_found' });
		});

		it('購読操作のエラーをHTTPステータスへ変換', async () => {
			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'rebird_test' }))).toEqual({
				status: 409,
				code: 'invalid_state',
			});
			seedAccounts();
			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'invalid name!' }))).toEqual({
				status: 400,
				code: 'invalid_request',
			});
			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'nobody' }))).toEqual({
				status: 404,
				code: 'not_found',
			});
			await request('POST', apiPaths.subscriptions, { screenName: 'rebird_test' });
			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'rebird_test' }))).toEqual({
				status: 409,
				code: 'conflict',
			});
		});

		it('Twitter接続不可で502とtwitter_unavailableを返却', async () => {
			seedAccounts();
			twitter.errors.set('twitter-user-1', new TwitterClientError('unavailable', 'down'));

			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'rebird_test' }))).toEqual({
				status: 502,
				code: 'twitter_unavailable',
			});
		});

		it('Twitterのレート制限で429とtoo_many_requestsを返却', async () => {
			seedAccounts();
			twitter.errors.set('twitter-user-1', new TwitterClientError('rate_limited', 'limited'));

			expect(await errorOf(await request('POST', apiPaths.subscriptions, { screenName: 'rebird_test' }))).toEqual({
				status: 429,
				code: 'too_many_requests',
			});
		});
	});

	describe('activity', () => {
		it('利用者の最近のTwitter操作履歴を返却', async () => {
			repositories.twitterActions.start(
				{
					userId: 'user-1',
					kind: 'like',
					twitterUserId: '1',
					fediverseObjectId: 'https://social.example/likes/1',
					targetTwitterPostId: '100',
					text: null,
				},
				Temporal.Instant.from('2026-12-14T12:00:00Z'),
			);

			const response = v.parse(activityResponseSchema, await (await request('GET', apiPaths.activity)).json());

			expect(response.actions).toEqual([
				expect.objectContaining({ kind: 'like', status: 'in_progress', targetTwitterPostId: '100', createdAt: '2026-12-14T12:00:00Z' }),
			]);
		});
	});
});
