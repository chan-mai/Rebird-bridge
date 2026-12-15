import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashRecoveryPhrase, issueRecoveryPhrase } from '../../src/entities/recovery-phrase.ts';
import { isUniqueConstraintError } from '../../src/services/errors.ts';
import {
	createTestRepositories,
	remoteActor,
	seedProxyActor,
	seedSubscription,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';

import type { PendingFediverseAccount } from '../../src/repositories/fediverse-account-repository.ts';
import type { TestRepositories } from '../support/database.ts';

const now = Temporal.Instant.from('2026-12-14T12:00:00Z');
const alice = remoteActor('alice');

describe('SQLite repositories', () => {
	let repositories: TestRepositories;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		seedUser(repositories, 'user-2');
	});

	afterEach(() => repositories.close());

	const pending = (userId: string, overrides: Partial<PendingFediverseAccount> = {}): PendingFediverseAccount => ({
		id: `pending-${userId}`,
		userId,
		actorId: alice.id,
		handle: alice.handle,
		inboxUrl: alice.inboxUrl,
		verificationCodeHash: 'hash',
		verificationSentAt: now,
		verificationExpiresAt: now.add({ minutes: 15 }),
		...overrides,
	});

	describe('FediverseAccountRepository', () => {
		it('同一Actorに複数の認証待ちアカウントを許可, 認証済みは1件に制限', () => {
			expect(repositories.fediverseAccounts.savePending(pending('user-1'))).toBe(true);
			expect(repositories.fediverseAccounts.savePending(pending('user-2'))).toBe(true);

			expect(repositories.fediverseAccounts.markVerifiedIfPending('pending-user-1', now)).toBe(true);
			let error: unknown;
			try {
				repositories.fediverseAccounts.markVerifiedIfPending('pending-user-2', now);
			} catch (caught) {
				error = caught;
			}

			expect(isUniqueConstraintError(error)).toBe(true);
			expect(repositories.fediverseAccounts.findVerifiedByActorId(alice.id)?.userId).toBe('user-1');
		});

		it('認証待ちアカウントを再保存した時IDを保持, 試行回数を初期化', () => {
			repositories.fediverseAccounts.savePending(pending('user-1'));
			repositories.fediverseAccounts.incrementVerificationAttempts('pending-user-1');
			const bob = remoteActor('bob');

			expect(repositories.fediverseAccounts.savePending(pending('user-1', { id: 'other-id', actorId: bob.id, handle: bob.handle }))).toBe(
				true,
			);

			expect(repositories.fediverseAccounts.findByUserId('user-1')).toMatchObject({
				id: 'pending-user-1',
				actorId: bob.id,
				status: 'pending_verification',
				verificationAttempts: 0,
			});
		});

		it('savePendingで認証済みアカウントを上書きせずfalseを返却', () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const bob = remoteActor('bob');

			expect(repositories.fediverseAccounts.savePending(pending('user-1', { actorId: bob.id, handle: bob.handle }))).toBe(false);
			expect(repositories.fediverseAccounts.findByUserId('user-1')).toMatchObject({ status: 'verified', actorId: alice.id });
		});

		it('既に認証済みのアカウントでmarkVerifiedIfPendingがfalseを返却', () => {
			const account = seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			expect(repositories.fediverseAccounts.markVerifiedIfPending(account.id, now)).toBe(false);
		});
	});

	describe('SubscriptionRepository', () => {
		it('初回の購読作成でsyncStartedAtを設定, 重複作成はnullを返却, 2人目の購読作成ではsyncStartedAtを維持', () => {
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');

			const first = repositories.subscriptions.create('user-1', proxyActor.id, now);
			expect(first).not.toBeNull();
			expect(repositories.proxyActors.findById(proxyActor.id)?.syncStartedAt).toEqual(now);

			const later = now.add({ hours: 1 });
			expect(repositories.subscriptions.create('user-1', proxyActor.id, later)).toBeNull();
			expect(repositories.subscriptions.create('user-2', proxyActor.id, later)).not.toBeNull();
			expect(repositories.proxyActors.findById(proxyActor.id)?.syncStartedAt).toEqual(now);
		});

		it('全購読者の削除後に再購読された時syncStartedAtを更新', () => {
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			const first = seedSubscription(repositories, 'user-1', proxyActor.id, now);
			repositories.subscriptions.delete(first.id);

			const later = now.add({ hours: 24 });
			seedSubscription(repositories, 'user-2', proxyActor.id, later);

			expect(repositories.proxyActors.findById(proxyActor.id)?.syncStartedAt).toEqual(later);
		});

		it('有効な取得用アカウントを購読順に取得, 失効分を除外', () => {
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			const first = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'a' });
			const second = seedTwitterAccount(repositories, 'user-2', { twitterUserId: '2', screenName: 'b' });
			seedSubscription(repositories, 'user-2', proxyActor.id, now.add({ seconds: 1 }));
			seedSubscription(repositories, 'user-1', proxyActor.id, now);

			expect(repositories.subscriptions.listPollingAccounts(proxyActor.id).map(account => account.id)).toEqual([first.id, second.id]);
			repositories.twitterAccounts.markExpired(first.id, 'x', now);
			expect(repositories.subscriptions.listPollingAccounts(proxyActor.id).map(account => account.id)).toEqual([second.id]);
		});
	});

	describe('ProxyActorRepository', () => {
		it('同じTwitterユーザーIDで同一のProxy Actorを返却, usernameを更新', () => {
			const first = repositories.proxyActors.saveForTwitterUser('1', 'old_name');
			const second = repositories.proxyActors.saveForTwitterUser('1', 'new_name');

			expect(second.id).toBe(first.id);
			expect(repositories.proxyActors.findByUsername('new_name')?.id).toBe(first.id);
			expect(repositories.proxyActors.findByUsername('old_name')).toBeUndefined();
		});

		it('大文字と小文字を区別せずusernameで検索, TwitterユーザーIDで検索', () => {
			const actor = repositories.proxyActors.saveForTwitterUser('1', 'Rebird_Test');

			expect(repositories.proxyActors.findByUsername('REBIRD_test')?.id).toBe(actor.id);
			expect(repositories.proxyActors.findByTwitterUserId('1')?.id).toBe(actor.id);
			expect(repositories.proxyActors.findByTwitterUserId('2')).toBeUndefined();
		});

		it('購読者またはフォロワーが存在するProxy Actorだけを取得対象として抽出', () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const subscribed = seedProxyActor(repositories, '1', 'subscribed');
			const followed = seedProxyActor(repositories, '2', 'followed');
			const idle = seedProxyActor(repositories, '3', 'idle');
			seedSubscription(repositories, 'user-1', subscribed.id);
			repositories.followers.save({
				proxyActorId: followed.id,
				actorId: 'https://other.example/users/bob',
				inboxUrl: 'https://other.example/users/bob/inbox',
				sharedInboxUrl: null,
				followActivityId: 'https://other.example/follows/1',
			});

			expect(repositories.proxyActors.listPollable().map(actor => actor.id)).toEqual([subscribed.id, followed.id]);
			expect(repositories.proxyActors.isPollable(followed.id)).toBe(true);
			expect(repositories.proxyActors.isPollable(idle.id)).toBe(false);
		});

		it('最初に保存された鍵ペアを保持, 後続のsaveKeyPairsIfAbsentで上書きしない', () => {
			const actor = repositories.proxyActors.saveForTwitterUser('1', 'name');
			const pair = (suffix: string) => ({
				algorithm: 'Ed25519' as const,
				privateKeyJwk: `private-${suffix}`,
				publicKeyJwk: `public-${suffix}`,
			});

			repositories.proxyActors.saveKeyPairsIfAbsent(actor.id, [pair('a')]);
			const saved = repositories.proxyActors.saveKeyPairsIfAbsent(actor.id, [pair('b')]);

			expect(saved).toEqual([expect.objectContaining({ privateKeyJwk: 'private-a' })]);
		});
	});

	describe('MirroredPostRepository', () => {
		it('重複するTwitter投稿はnullを返却, twitterCursorを更新', () => {
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			const post = { proxyActorId: proxyActor.id, twitterPostId: '100', text: 'hello', publishedAt: now, audience: 'public' } as const;

			expect(repositories.mirroredPosts.startAndAdvanceCursor(post, [], now)).toMatchObject({ status: 'pending', twitterPostId: '100' });
			expect(repositories.mirroredPosts.startAndAdvanceCursor(post, [], now)).toBeNull();
			expect(repositories.proxyActors.findById(proxyActor.id)?.twitterCursor).toBe('100');
		});
	});

	describe('TwitterActionRepository', () => {
		it('FediverseのObject IDが重複する操作はnullを返却', () => {
			const action = {
				userId: 'user-1',
				kind: 'post' as const,
				twitterUserId: '1',
				fediverseObjectId: 'https://social.example/notes/1',
				targetTwitterPostId: null,
				text: 'x',
			};

			expect(repositories.twitterActions.start(action, now)).not.toBeNull();
			expect(repositories.twitterActions.start(action, now)).toBeNull();
		});
	});

	describe('RecoveryPhraseRepository', () => {
		it('リカバリフレーズを1回だけ消費, 2回目以降はundefinedを返却', () => {
			const issued = issueRecoveryPhrase();
			repositories.recoveryPhrases.replace('user-1', issued.hash, now);

			expect(repositories.recoveryPhrases.exists('user-1')).toBe(true);
			expect(repositories.recoveryPhrases.consume(hashRecoveryPhrase(issued.phrase.toLowerCase()))).toBe('user-1');
			expect(repositories.recoveryPhrases.consume(issued.hash)).toBeUndefined();
			expect(repositories.recoveryPhrases.exists('user-1')).toBe(false);
		});

		it('新しいフレーズで置換した時以前のフレーズを無効化', () => {
			const first = issueRecoveryPhrase();
			const second = issueRecoveryPhrase();
			repositories.recoveryPhrases.replace('user-1', first.hash, now);
			repositories.recoveryPhrases.replace('user-1', second.hash, now);

			expect(repositories.recoveryPhrases.consume(first.hash)).toBeUndefined();
			expect(repositories.recoveryPhrases.consume(second.hash)).toBe('user-1');
		});
	});
});
