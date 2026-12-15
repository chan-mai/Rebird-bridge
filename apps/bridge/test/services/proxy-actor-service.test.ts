import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { currentProxyActorRevision } from '../../src/entities/proxy-actor.ts';
import { ProxyActorService } from '../../src/services/proxy-actor-service.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, seedProxyActor } from '../support/database.ts';
import { FakePublicTwitter, publicProfile } from '../support/fakes.ts';

import type { TestRepositories } from '../support/database.ts';

describe('ProxyActorService', () => {
	let repositories: TestRepositories;
	let publicTwitter: FakePublicTwitter;
	let clock: ReturnType<typeof createClock>;
	let service: ProxyActorService;

	beforeEach(() => {
		repositories = createTestRepositories();
		publicTwitter = new FakePublicTwitter();
		clock = createClock();
		service = new ProxyActorService({ ...repositories, publicTwitter, now: clock.now });
	});

	afterEach(() => repositories.close());

	describe('resolveByUsername', () => {
		it('大文字と小文字を区別せず既存のProxy Actorを返却, fxtwitterを照会しない', async () => {
			const existing = seedProxyActor(repositories, '1', 'Rebird_Test');

			expect((await service.resolveByUsername('rebird_test'))?.id).toBe(existing.id);
			expect(publicTwitter.screenNameLookups).toHaveLength(0);
		});

		it('公開アカウントのProxy Actorを正規のscreen nameとプロフィール付きで作成', async () => {
			publicTwitter.profiles.set('42', publicProfile({ id: '42', screenName: 'Public_User', name: 'Public', description: 'bio' }));

			const created = await service.resolveByUsername('public_user');

			expect(created).toMatchObject({
				twitterUserId: '42',
				username: 'Public_User',
				displayName: 'Public',
				bio: 'bio',
				actorRevision: currentProxyActorRevision,
			});
			expect(repositories.proxyActors.findByTwitterUserId('42')?.id).toBe(created?.id);
		});

		it('screen nameが変更されていた時既存Proxy Actorの名前を更新', async () => {
			const existing = seedProxyActor(repositories, '42', 'old_name');
			publicTwitter.profiles.set('42', publicProfile({ id: '42', screenName: 'new_name' }));

			// プロフィールは取得処理でUpdate送信と同時に保存
			expect(await service.resolveByUsername('new_name')).toMatchObject({
				id: existing.id,
				username: 'new_name',
				displayName: null,
				actorRevision: 0,
			});
		});

		it('鍵アカウントと不在アカウントのProxy Actorを作成せず不在結果をキャッシュ', async () => {
			publicTwitter.profiles.set('43', publicProfile({ id: '43', screenName: 'locked', protected: true }));

			expect(await service.resolveByUsername('locked')).toBeUndefined();
			expect(await service.resolveByUsername('nobody')).toBeUndefined();
			expect(await service.resolveByUsername('LOCKED')).toBeUndefined();
			expect(await service.resolveByUsername('nobody')).toBeUndefined();

			expect(repositories.proxyActors.findByTwitterUserId('43')).toBeUndefined();
			expect(publicTwitter.screenNameLookups).toEqual(['locked', 'nobody']);
		});

		it('キャッシュの有効期限切れ後に再照会を実行', async () => {
			expect(await service.resolveByUsername('later')).toBeUndefined();
			publicTwitter.profiles.set('44', publicProfile({ id: '44', screenName: 'later' }));

			clock.advance({ minutes: 9 });
			expect(await service.resolveByUsername('later')).toBeUndefined();
			clock.advance({ minutes: 1 });
			expect(await service.resolveByUsername('later')).toMatchObject({ twitterUserId: '44' });
		});

		it('照会に失敗した時キャッシュせずundefinedを返却', async () => {
			publicTwitter.profileError = new Error('network');

			expect(await service.resolveByUsername('flaky')).toBeUndefined();
			publicTwitter.profileError = undefined;
			publicTwitter.profiles.set('45', publicProfile({ id: '45', screenName: 'flaky' }));
			expect(await service.resolveByUsername('flaky')).toMatchObject({ twitterUserId: '45' });
		});
	});
});
