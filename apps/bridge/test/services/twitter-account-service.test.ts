import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { ServiceError } from '../../src/services/errors.ts';
import { isSessionProblem, toSessionRef, TwitterAccountService } from '../../src/services/twitter-account-service.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, remoteActor, seedTwitterAccount, seedUser, seedVerifiedFediverseAccount } from '../support/database.ts';
import { FakeTwitter, FakeTwitterLogins } from '../support/fakes.ts';

import type { TestRepositories } from '../support/database.ts';
import type { FakeTwitterLogin } from '../support/fakes.ts';

const viewer = { id: '1234567890', screenName: 'rebird_test' };

describe('TwitterAccountService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let logins: FakeTwitterLogins;
	let clock: ReturnType<typeof createClock>;
	let service: TwitterAccountService;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		seedUser(repositories, 'user-2');
		twitter = new FakeTwitter();
		logins = new FakeTwitterLogins();
		clock = createClock();
		service = new TwitterAccountService({ ...repositories, twitter, logins, now: clock.now });
	});

	afterEach(() => repositories.close());

	const startLogin = (userId: string): FakeTwitterLogin => {
		const login = service.startLogin(userId);
		const fake = logins.find(login.accountId);
		if (fake === undefined) throw new Error('Login was not started');
		return fake;
	};

	it('認証済みFediverseアカウントがない時ログイン開始をinvalid_stateで拒否', () => {
		expect(() => service.startLogin('user-1')).toThrow(expect.objectContaining({ code: 'invalid_state' }));
		expect(logins.logins.size).toBe(0);
	});

	it('サインイン済みアカウントを保存, 次回ログインで同じアカウントIDを再利用', async () => {
		seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
		const login = startLogin('user-1');
		expect(service.startLogin('user-1')).toBe(login);
		expect(service.findLogin('user-1')).toBe(login);

		await login.signIn(viewer);

		expect(service.get('user-1')).toMatchObject({
			id: login.accountId,
			status: 'active',
			twitterUserId: viewer.id,
			screenName: viewer.screenName,
		});
		expect(service.findLogin('user-1')).toBeUndefined();
		expect(startLogin('user-1').accountId).toBe(login.accountId);
	});

	it('他の利用者が使用中のTwitterアカウントを拒否, 未保存のブラウザプロファイルを削除', async () => {
		seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
		seedTwitterAccount(repositories, 'user-2', { twitterUserId: viewer.id, screenName: viewer.screenName });
		const login = startLogin('user-1');

		await expect(login.signIn(viewer)).rejects.toThrow(ServiceError);

		expect(login.state()).toMatchObject({ status: 'failed' });
		expect(service.get('user-1')).toBeUndefined();
		expect(twitter.removedProfiles).toEqual([login.accountId]);
	});

	it('再ログインが中止された時既存アカウントをexpiredへ更新, プロファイルを保持', async () => {
		seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
		const account = seedTwitterAccount(repositories, 'user-1', { twitterUserId: viewer.id, screenName: viewer.screenName });
		const login = startLogin('user-1');
		expect(login.accountId).toBe(account.id);

		await login.cancel();

		expect(service.get('user-1')).toMatchObject({ status: 'expired', lastError: 'Sign-in was not completed' });
		expect(twitter.removedProfiles).toEqual([]);
	});

	it('サインアウトで進行中ログインを中止, アカウントとブラウザプロファイルを削除', async () => {
		seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
		const account = seedTwitterAccount(repositories, 'user-1', { twitterUserId: viewer.id, screenName: viewer.screenName });
		const login = startLogin('user-1');

		await service.signOut('user-1');

		expect(login.state()).toEqual({ status: 'cancelled' });
		expect(service.get('user-1')).toBeUndefined();
		expect(twitter.removedProfiles).toContain(account.id);
	});

	it('アカウントが存在しない時サインアウトをnot_foundで拒否', async () => {
		await expect(service.signOut('user-1')).rejects.toMatchObject({ code: 'not_found' });
	});

	it('session_expiredとaccount_mismatchだけをセッションエラーと判定', () => {
		expect(isSessionProblem(new TwitterClientError('session_expired', 'x'))).toBe(true);
		expect(isSessionProblem(new TwitterClientError('account_mismatch', 'x'))).toBe(true);
		expect(isSessionProblem(new TwitterClientError('unavailable', 'x'))).toBe(false);
		expect(isSessionProblem(new Error('x'))).toBe(false);
	});

	it('Twitterアカウントからセッション参照を生成', () => {
		const account = seedTwitterAccount(repositories, 'user-1', { twitterUserId: viewer.id, screenName: viewer.screenName });

		expect(toSessionRef(account)).toEqual({ accountId: account.id, twitterUserId: viewer.id });
	});

	describe('importSession', () => {
		const cookies = { authToken: 'token-1', ct0: 'csrf', twid: 'u%3D1234567890' };

		it('取り込んだCookieのTwitterアカウントとCookieを保存', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
			twitter.sessionViewers.set('token-1', viewer);

			await service.importSession('user-1', cookies);

			const account = service.get('user-1');
			expect(account).toMatchObject({ status: 'active', twitterUserId: viewer.id, screenName: viewer.screenName });
			expect(twitter.profileCookies.get(account?.id ?? '')).toEqual(cookies);
		});

		it('認証済みFediverseアカウントがない時セッション取り込みをinvalid_stateで拒否', async () => {
			await expect(service.importSession('user-1', cookies)).rejects.toThrow(expect.objectContaining({ code: 'invalid_state' }));
		});

		it('ブラウザログイン進行中のセッション取り込みをinvalid_stateで拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
			twitter.sessionViewers.set('token-1', viewer);
			startLogin('user-1');

			await expect(service.importSession('user-1', cookies)).rejects.toThrow(expect.objectContaining({ code: 'invalid_state' }));
			expect(service.get('user-1')).toBeUndefined();
		});

		it('未ログインCookieの取り込みをtwitter_session_invalidで拒否, 未保存のプロファイルを削除', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));

			await expect(service.importSession('user-1', cookies)).rejects.toThrow(expect.objectContaining({ code: 'twitter_session_invalid' }));
			expect(service.get('user-1')).toBeUndefined();
			expect(twitter.removedProfiles).toHaveLength(1);
		});

		it('取り込んだアカウントが他利用者で使用中の時conflictを返却, 既存セッションとCookieを維持', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', remoteActor('alice'));
			const account = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '111', screenName: 'old_name' });
			const previous = { authToken: 'token-old', ct0: 'csrf-old', twid: 'u%3D111' };
			twitter.profileCookies.set(account.id, previous);
			seedTwitterAccount(repositories, 'user-2', { twitterUserId: viewer.id, screenName: viewer.screenName });
			twitter.sessionViewers.set('token-1', viewer);

			await expect(service.importSession('user-1', cookies)).rejects.toThrow(expect.objectContaining({ code: 'conflict' }));
			expect(service.get('user-1')).toMatchObject({ twitterUserId: '111', screenName: 'old_name' });
			expect(twitter.profileCookies.get(account.id)).toEqual(previous);
			expect(twitter.removedProfiles).toEqual([]);
		});
	});
});
