import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maxVerificationAttempts } from '../../src/entities/fediverse-account.ts';
import { ServiceError } from '../../src/services/errors.ts';
import { FediverseAccountService } from '../../src/services/fediverse-account-service.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, remoteActor, seedProxyActor, seedUser, seedVerifiedFediverseAccount } from '../support/database.ts';
import { FakeFediverse } from '../support/fakes.ts';

import type { TestRepositories } from '../support/database.ts';

const alice = remoteActor('alice');

describe('FediverseAccountService', () => {
	let repositories: TestRepositories;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: FediverseAccountService;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		seedUser(repositories, 'user-2');
		fediverse = new FakeFediverse();
		fediverse.addActor(alice);
		clock = createClock();
		service = new FediverseAccountService({ ...repositories, fediverse, now: clock.now });
	});

	afterEach(() => repositories.close());

	describe('link', () => {
		it('認証待ちアカウントを保存, 8桁の認証コードをDMで送信', async () => {
			const account = await service.link('user-1', '@alice@social.example');

			expect(account).toMatchObject({ status: 'pending_verification', actorId: alice.id, handle: alice.handle, verificationAttempts: 0 });
			expect(account.verificationExpiresAt).toEqual(clock.now().add({ minutes: 15 }));
			expect(fediverse.directMessages).toHaveLength(1);
			expect(fediverse.directMessages[0]?.target).toEqual(alice);
			expect(fediverse.lastVerificationCode()).toMatch(/^\d{8}$/);
		});

		it('再送信間隔内の再紐付けを拒否, 経過後は再送信を許可', async () => {
			await service.link('user-1', alice.handle);

			await expect(service.link('user-1', alice.handle)).rejects.toMatchObject({ name: 'ServiceError', code: 'too_many_requests' });
			clock.advance({ minutes: 1 });
			await service.link('user-1', alice.handle);
			expect(fediverse.directMessages).toHaveLength(2);
		});

		it('認証済みアカウントが存在する時紐付けを拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			await expect(service.link('user-1', alice.handle)).rejects.toMatchObject({ name: 'ServiceError', code: 'invalid_state' });
			expect(fediverse.directMessages).toHaveLength(0);
		});

		it('他の利用者が認証済みのActorをconflictで拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-2', alice);

			await expect(service.link('user-1', alice.handle)).rejects.toMatchObject({ name: 'ServiceError', code: 'conflict' });
			expect(repositories.fediverseAccounts.findByUserId('user-1')).toBeUndefined();
		});
	});

	describe('resendCode', () => {
		it('間隔内の再送信を制限, 経過後の再送信で失敗回数を初期化', async () => {
			await service.link('user-1', alice.handle);
			const first = fediverse.lastVerificationCode();
			expect(() => service.verify('user-1', first === '00000000' ? '11111111' : '00000000')).toThrow(ServiceError);

			await expect(service.resendCode('user-1')).rejects.toMatchObject({ name: 'ServiceError', code: 'too_many_requests' });
			clock.advance({ minutes: 1 });
			const account = await service.resendCode('user-1');

			expect(account.verificationAttempts).toBe(0);
			expect(account.verificationSentAt).toEqual(clock.now());
			expect(fediverse.directMessages).toHaveLength(2);
		});

		it('認証済みアカウントへの再送信をinvalid_stateで拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			await expect(service.resendCode('user-1')).rejects.toMatchObject({ name: 'ServiceError', code: 'invalid_state' });
		});
	});

	describe('verify', () => {
		const wrongCode = (code: string) => (code === '00000000' ? '11111111' : '00000000');

		it('空白とハイフンを除いた認証コードで認証を完了', async () => {
			await service.link('user-1', alice.handle);
			const code = fediverse.lastVerificationCode();

			const account = service.verify('user-1', `${code.slice(0, 4)}-${code.slice(4)}`);

			expect(account.status).toBe('verified');
			expect(account.verifiedAt).toEqual(clock.now());
			expect(account.verificationCodeHash).toBeNull();
		});

		it('誤った認証コードでverification_failedを返却, 試行回数を加算', async () => {
			await service.link('user-1', alice.handle);

			expect(() => service.verify('user-1', wrongCode(fediverse.lastVerificationCode()))).toThrow(
				expect.objectContaining({ code: 'verification_failed' }),
			);
			expect(repositories.fediverseAccounts.findByUserId('user-1')?.verificationAttempts).toBe(1);
		});

		it('有効期限切れの認証コードをverification_failedで拒否', async () => {
			await service.link('user-1', alice.handle);
			clock.advance({ minutes: 15 });

			expect(() => service.verify('user-1', fediverse.lastVerificationCode())).toThrow(
				expect.objectContaining({ code: 'verification_failed' }),
			);
		});

		it('試行回数上限に達した後は正しい認証コードの入力をtoo_many_requestsで拒否', async () => {
			await service.link('user-1', alice.handle);
			const code = fediverse.lastVerificationCode();
			for (let i = 0; i < maxVerificationAttempts; i++) {
				expect(() => service.verify('user-1', wrongCode(code))).toThrow(ServiceError);
			}

			expect(() => service.verify('user-1', code)).toThrow(expect.objectContaining({ code: 'too_many_requests' }));
		});

		it('他の利用者が同じActorを先に認証した時conflictを返却, 認証待ちを維持', async () => {
			await service.link('user-1', alice.handle);
			const code = fediverse.lastVerificationCode();
			seedVerifiedFediverseAccount(repositories, 'user-2', alice);

			expect(() => service.verify('user-1', code)).toThrow(expect.objectContaining({ code: 'conflict' }));
			expect(repositories.fediverseAccounts.findByUserId('user-1')?.status).toBe('pending_verification');
		});

		it('アカウントが存在しない時not_foundを返却', () => {
			expect(() => service.verify('user-1', '12345678')).toThrow(expect.objectContaining({ code: 'not_found' }));
		});
	});

	describe('setForwarding', () => {
		it('転送有効化でFollowを送信, 無効化でFollowを維持', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			const enabled = await service.setForwarding('user-1', true);
			expect(enabled).toMatchObject({
				forwardPosts: true,
				followState: 'requested',
				followActivityId: fediverse.follows[0]?.followActivityId,
			});
			expect(enabled.forwardStartedAt).toEqual(clock.now());
			expect(fediverse.follows).toEqual([{ targetId: alice.id, followActivityId: expect.any(String) }]);

			const disabled = await service.setForwarding('user-1', false);
			expect(disabled).toMatchObject({
				forwardPosts: false,
				forwardStartedAt: null,
				followState: 'requested',
				followActivityId: enabled.followActivityId,
			});
			expect(fediverse.unfollows).toHaveLength(0);
		});

		it('再度有効化した時既存のフォローを再利用', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const first = await service.setForwarding('user-1', true);
			service.recordFollowResponse(first.followActivityId ?? '', alice.id, true);
			await service.setForwarding('user-1', false);
			clock.advance({ minutes: 5 });

			const enabled = await service.setForwarding('user-1', true);

			expect(enabled).toMatchObject({ forwardPosts: true, followState: 'accepted', followActivityId: first.followActivityId });
			expect(enabled.forwardStartedAt).toEqual(clock.now());
			expect(fediverse.follows).toHaveLength(1);
		});

		it('前回のフォローが拒否されていた時再有効化で新しくFollowを送信', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const first = await service.setForwarding('user-1', true);
			service.recordFollowResponse(first.followActivityId ?? '', alice.id, false);
			await service.setForwarding('user-1', false);

			const enabled = await service.setForwarding('user-1', true);

			expect(enabled).toMatchObject({ forwardPosts: true, followState: 'requested' });
			expect(enabled.followActivityId).not.toBe(first.followActivityId);
			expect(fediverse.follows).toHaveLength(2);
		});

		it('転送設定に変更がない時Activityを送信しない', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			await service.setForwarding('user-1', false);

			expect(fediverse.unfollows).toHaveLength(0);
			expect(fediverse.follows).toHaveLength(0);
		});

		it('未認証のアカウントで転送設定の変更をinvalid_stateで拒否', async () => {
			await service.link('user-1', alice.handle);

			await expect(service.setForwarding('user-1', true)).rejects.toMatchObject({ name: 'ServiceError', code: 'invalid_state' });
		});
	});

	describe('recordFollowResponse', () => {
		it('フォロー先のActorからのAcceptだけを受理, 別人からの応答を無視', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const account = await service.setForwarding('user-1', true);
			const followActivityId = account.followActivityId ?? '';

			service.recordFollowResponse(followActivityId, 'https://evil.example/users/mallory', true);
			expect(service.get('user-1')?.followState).toBe('requested');

			service.recordFollowResponse(followActivityId, alice.id, true);
			expect(service.get('user-1')?.followState).toBe('accepted');
		});
	});

	describe('unlink', () => {
		it('システムFollowを解除, Proxy ActorへのフォローをReject, アカウントを削除', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			await service.setForwarding('user-1', true);
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			const follower = {
				proxyActorId: proxyActor.id,
				actorId: alice.id,
				inboxUrl: alice.inboxUrl,
				sharedInboxUrl: null,
				followActivityId: `${alice.id}#follow/1`,
			};
			repositories.followers.save(follower);

			await service.unlink('user-1');

			expect(fediverse.unfollows).toHaveLength(1);
			expect(fediverse.rejects).toEqual([
				{
					proxyActorId: proxyActor.id,
					follower: expect.objectContaining({ actorId: alice.id, followActivityId: follower.followActivityId }),
				},
			]);
			expect(repositories.followers.find(proxyActor.id, alice.id)).toBeUndefined();
			expect(service.get('user-1')).toBeUndefined();
		});

		it('転送無効化後に維持していたFollowを紐付け解除で取り消し', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const enabled = await service.setForwarding('user-1', true);
			await service.setForwarding('user-1', false);

			await service.unlink('user-1');

			expect(fediverse.unfollows).toEqual([{ targetId: alice.id, followActivityId: enabled.followActivityId }]);
		});

		it('認証待ちアカウントはActivityを送信せず削除', async () => {
			await service.link('user-1', alice.handle);

			await service.unlink('user-1');

			expect(fediverse.unfollows).toHaveLength(0);
			expect(fediverse.rejects).toHaveLength(0);
			expect(service.get('user-1')).toBeUndefined();
		});

		it('紐付け解除対象のアカウントが存在しない時not_foundを返却', async () => {
			await expect(service.unlink('user-1')).rejects.toMatchObject({ name: 'ServiceError', code: 'not_found' });
		});
	});
});
