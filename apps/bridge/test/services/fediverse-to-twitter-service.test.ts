import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { FediverseToTwitterService } from '../../src/services/fediverse-to-twitter-service.ts';
import { createClock } from '../support/clock.ts';
import {
	createTestRepositories,
	remoteActor,
	required,
	seedProxyActor,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';
import { FakeMedia, FakeTwitter } from '../support/fakes.ts';

import type { IncomingNote } from '../../src/entities/fediverse-note.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { TwitterAccount } from '../../src/entities/twitter-account.ts';
import type { TestRepositories } from '../support/database.ts';

const alice = remoteActor('alice');
const mirroredPostId = '1900000000000000001';

describe('FediverseToTwitterService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let media: FakeMedia;
	let clock: ReturnType<typeof createClock>;
	let service: FediverseToTwitterService;
	let proxyActor: ProxyActor;
	let twitterAccount: TwitterAccount;

	beforeEach(() => {
		repositories = createTestRepositories();
		twitter = new FakeTwitter();
		media = new FakeMedia();
		clock = createClock();
		service = new FediverseToTwitterService({ ...repositories, twitter, media, now: clock.now });
		seedUser(repositories, 'user-1');
		seedVerifiedFediverseAccount(repositories, 'user-1', alice);
		twitterAccount = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
		proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
		repositories.mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: proxyActor.id, twitterPostId: mirroredPostId, text: 'mirrored', publishedAt: clock.now(), audience: 'public' },
			[],
			clock.now(),
		);
	});

	afterEach(() => repositories.close());

	const note = (overrides: Partial<IncomingNote> = {}): IncomingNote => ({
		objectId: 'https://social.example/notes/1',
		actorId: alice.id,
		text: 'hello',
		isPublic: true,
		isReply: false,
		replyTarget: null,
		quote: null,
		attachments: [],
		hasUnsupportedAttachments: false,
		sensitive: false,
		hasExternalMentions: false,
		publishedAt: clock.now(),
		updatedAt: null,
		...overrides,
	});
	const reply = (overrides: Partial<IncomingNote> = {}) =>
		note({ isReply: true, replyTarget: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId }, ...overrides });
	const enableForwarding = (startedAt: Temporal.Instant) =>
		repositories.fediverseAccounts.update(`fediverse-user-1`, { forwardPosts: true, forwardStartedAt: startedAt });
	const reaction = (activityId: string) => ({
		activityId,
		actorId: alice.id,
		target: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId },
	});

	describe('handleNote', () => {
		it('転送投稿への返信を転送設定に関係なくTwitterへ送信', async () => {
			const result = await service.handleNote(reply());

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { kind: 'reply', status: 'succeeded', targetTwitterPostId: mirroredPostId },
			});
			expect(twitter.createdPosts).toEqual([
				{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, text: 'hello', inReplyToPostId: mirroredPostId },
			]);
			const action = result.outcome === 'recorded' ? result.action : undefined;
			expect(action?.resultTwitterPostId).toMatch(/^\d+$/);
		});

		it('未知の対象, 非公開投稿, 外部メンション付きの返信を無視', async () => {
			expect(await service.handleNote(reply({ replyTarget: { proxyActorId: proxyActor.id, twitterPostId: '1' } }))).toEqual({
				outcome: 'ignored',
				reason: 'unknown_target',
			});
			expect(await service.handleNote(reply({ isPublic: false }))).toEqual({ outcome: 'ignored', reason: 'not_public' });
			expect(await service.handleNote(reply({ hasExternalMentions: true }))).toEqual({ outcome: 'ignored', reason: 'mentions' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('通常投稿は転送が有効な状態でだけTwitterへ転送', async () => {
			expect(await service.handleNote(note())).toEqual({ outcome: 'ignored', reason: 'forwarding_disabled' });

			enableForwarding(clock.now());
			const result = await service.handleNote(note());

			expect(result).toMatchObject({ outcome: 'recorded', action: { kind: 'post', status: 'succeeded', targetTwitterPostId: null } });
			expect(twitter.createdPosts).toEqual([expect.objectContaining({ text: 'hello', inReplyToPostId: null })]);
		});

		it('転送開始前の投稿, 公開日時不明の投稿, 他投稿への返信を転送対象外として無視', async () => {
			enableForwarding(clock.now());

			expect(await service.handleNote(note({ publishedAt: clock.now().subtract({ seconds: 1 }) }))).toEqual({
				outcome: 'ignored',
				reason: 'published_before_forwarding',
			});
			expect(await service.handleNote(note({ publishedAt: null }))).toEqual({ outcome: 'ignored', reason: 'published_before_forwarding' });
			expect(await service.handleNote(note({ isReply: true }))).toEqual({ outcome: 'ignored', reason: 'reply' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('未紐付けActorと有効なTwitterアカウントがない利用者の投稿を無視', async () => {
			expect(await service.handleNote(reply({ actorId: 'https://social.example/users/mallory' }))).toEqual({
				outcome: 'ignored',
				reason: 'not_linked',
			});

			repositories.twitterAccounts.markExpired(twitterAccount.id, 'x', clock.now());
			expect(await service.handleNote(reply())).toEqual({ outcome: 'ignored', reason: 'twitter_not_signed_in' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('再配送されたNoteを重複送信せず1回だけ投稿', async () => {
			await service.handleNote(reply());

			expect(await service.handleNote(reply())).toEqual({ outcome: 'duplicate' });
			expect(twitter.createdPosts).toHaveLength(1);
		});

		it('結果不明エラーを受信した時unknownとして記録, 再配送で再試行しない', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('outcome_unknown', 'timeout'));

			const result = await service.handleNote(reply());
			twitter.errors.clear();
			const redelivered = await service.handleNote(reply());

			expect(result).toMatchObject({ outcome: 'recorded', action: { status: 'unknown', error: 'outcome_unknown: timeout' } });
			expect(redelivered).toEqual({ outcome: 'duplicate' });
			expect(twitter.createdPosts).toHaveLength(1);
		});

		it('TwitterClientError以外の例外をunknownとして記録', async () => {
			twitter.errors.set(twitterAccount.id, new Error('socket closed'));

			expect(await service.handleNote(reply())).toMatchObject({
				outcome: 'recorded',
				action: { status: 'unknown', error: 'socket closed' },
			});
		});

		it('Twitterから拒否された時failedとして記録, アカウントは有効のまま維持', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'duplicate'));

			expect(await service.handleNote(reply())).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'rejected: duplicate' },
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('active');
		});

		it('レート制限された時failedとして記録, アカウントは有効のまま維持', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rate_limited', 'limited'));

			expect(await service.handleNote(reply())).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'rate_limited: limited' },
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('active');
		});

		it('セッションエラーが発生した時Twitterアカウントをexpiredへ更新', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('account_mismatch', 'another account'));

			expect(await service.handleNote(reply())).toMatchObject({ outcome: 'recorded', action: { status: 'failed' } });
			expect(repositories.twitterAccounts.findById(twitterAccount.id)).toMatchObject({ status: 'expired', lastError: 'another account' });
		});

		it('別アカウントから投稿された時failedを記録, Twitterアカウントをexpiredへ更新', async () => {
			twitter.createdAuthorId = '999';

			const result = await service.handleNote(reply());

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'Posted as an unexpected account; sign in again' },
			});
			expect(result.outcome === 'recorded' ? result.action.resultTwitterPostId : null).toMatch(/^\d+$/);
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});
	});

	describe('reply deletion', () => {
		const replyId = 'https://social.example/notes/1';
		const sendReply = async () => {
			const result = await service.handleNote(reply());
			if (result.outcome !== 'recorded') throw new Error('Reply was not recorded');
			return result.action;
		};

		it('送信済みの返信をTwitterで1回だけ削除, 状態をundoneへ更新', async () => {
			const sent = await sendReply();

			await service.handleDelete(replyId, alice.id);
			await service.handleDelete(replyId, alice.id);

			expect(twitter.deletedPosts).toEqual([
				{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: sent.resultTwitterPostId },
			]);
			expect(repositories.twitterActions.findById(sent.id)).toMatchObject({
				status: 'undone',
				error: null,
				deleteRequestedAt: clock.now(),
			});
		});

		it('送信中にDeleteを受信した時送信完了後にTwitterの返信を削除', async () => {
			twitter.onCreatePost = () => service.handleDelete(replyId, alice.id);

			const sent = await sendReply();

			expect(twitter.deletedPosts.map(call => call.postId)).toEqual([sent.resultTwitterPostId]);
			expect(sent.status).toBe('undone');
		});

		it('別人からのDelete, 通常投稿のDelete, 未知ObjectのDeleteを無視', async () => {
			const sent = await sendReply();
			enableForwarding(clock.now().subtract({ minutes: 1 }));
			await service.handleNote(note({ objectId: 'https://social.example/notes/2' }));

			await service.handleDelete(replyId, remoteActor('mallory').id);
			await service.handleDelete('https://social.example/notes/2', alice.id);
			await service.handleDelete('https://social.example/notes/3', alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
			expect(repositories.twitterActions.findById(sent.id)?.status).toBe('succeeded');
		});

		it('結果不明と失敗の返信に対するDeleteではTwitterの削除を実行しない', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('outcome_unknown', 'timeout'));
			await sendReply();
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'duplicate'));
			await service.handleNote(reply({ objectId: 'https://social.example/notes/2' }));
			twitter.errors.clear();

			await service.handleDelete(replyId, alice.id);
			await service.handleDelete('https://social.example/notes/2', alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
		});

		it('返信の削除が失敗した時エラーを記録, 状態をsucceededのまま維持', async () => {
			const sent = await sendReply();
			twitter.errors.set(twitterAccount.id, new TwitterClientError('session_expired', 'signed out'));

			await service.handleDelete(replyId, alice.id);

			expect(repositories.twitterActions.findById(sent.id)).toMatchObject({
				status: 'succeeded',
				error: 'Could not delete the reply: session_expired: signed out',
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});

		it('送信元のTwitterアカウントが未ログインの時削除を実行せずエラーを記録', async () => {
			const sent = await sendReply();
			repositories.twitterAccounts.markExpired(twitterAccount.id, 'expired', clock.now());

			await service.handleDelete(replyId, alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
			expect(repositories.twitterActions.findById(sent.id)?.error).toBe(
				'Could not delete the reply: the Twitter account that sent it is not signed in',
			);
		});
	});

	describe('reactions', () => {
		it('転送投稿へのリアクションをTwitterのいいねとして送信', async () => {
			const result = await service.handleReaction(reaction('https://social.example/likes/1'));

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { kind: 'like', status: 'succeeded', targetTwitterPostId: mirroredPostId },
			});
			expect(twitter.favorites).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
		});

		it('未知の投稿へのリアクションを無視', async () => {
			const unknown = { ...reaction('https://social.example/likes/1'), target: { proxyActorId: proxyActor.id, twitterPostId: '1' } };

			expect(await service.handleReaction(unknown)).toEqual({ outcome: 'ignored', reason: 'unknown_target' });
			expect(twitter.favorites).toHaveLength(0);
		});

		it('同一投稿への別リアクションではAPIを呼び出さず成功を記録, 再配送を重複扱い', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));

			const second = await service.handleReaction(reaction('https://social.example/reacts/2'));
			const redelivered = await service.handleReaction(reaction('https://social.example/reacts/2'));

			expect(second).toMatchObject({ outcome: 'recorded', action: { status: 'succeeded' } });
			expect(redelivered).toEqual({ outcome: 'duplicate' });
			expect(twitter.favorites).toHaveLength(1);
		});

		it('同一投稿のリアクションが残っている間は維持, 最後の1つを取り消した時Twitterのいいねを解除', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));
			await service.handleReaction(reaction('https://social.example/reacts/2'));

			await service.handleUndoReaction('https://social.example/likes/1', alice.id);
			expect(twitter.unfavorites).toHaveLength(0);
			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')?.status).toBe('undone');

			await service.handleUndoReaction('https://social.example/reacts/2', alice.id);
			expect(twitter.unfavorites).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
		});

		it('別のActorからのリアクション取り消しを無視', async () => {
			seedUser(repositories, 'user-2');
			const bob = remoteActor('bob');
			seedVerifiedFediverseAccount(repositories, 'user-2', bob);
			seedTwitterAccount(repositories, 'user-2', { twitterUserId: '2', screenName: 'bob' });
			await service.handleReaction(reaction('https://social.example/likes/1'));

			await service.handleUndoReaction('https://social.example/likes/1', bob.id);

			expect(twitter.unfavorites).toHaveLength(0);
			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')?.status).toBe('succeeded');
		});

		it('いいね解除がセッション切れで失敗した時undoneとエラーを記録, アカウントをexpiredへ更新', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));
			twitter.errors.set(twitterAccount.id, new TwitterClientError('session_expired', 'signed out'));

			await service.handleUndoReaction('https://social.example/likes/1', alice.id);

			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')).toMatchObject({
				status: 'undone',
				error: 'Could not remove the like: session_expired: signed out',
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});
	});

	describe('attachments and quotes', () => {
		const png = { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' };

		it('添付ファイルを取得して代替テキストとセンシティブ指定付きで送信, 形式未宣言は応答の形式を使用', async () => {
			media.files.set('https://files.example/a.png', png);
			media.files.set('https://files.example/b', { data: new Uint8Array([4]), mediaType: 'video/mp4; codecs=avc1' });

			const result = await service.handleNote(
				reply({
					text: '',
					sensitive: true,
					attachments: [
						{ url: 'https://files.example/a.png', mediaType: 'image/png', description: 'cat' },
						{ url: 'https://files.example/b', mediaType: null, description: null },
					],
				}),
			);

			expect(result).toMatchObject({ outcome: 'recorded', action: { status: 'succeeded' } });
			expect(media.downloads).toEqual([
				{ url: 'https://files.example/a.png', maxBytes: 5 * 1024 * 1024 },
				{ url: 'https://files.example/b', maxBytes: 64 * 1024 * 1024 },
			]);
			expect(twitter.postInputs).toEqual([
				{
					text: '',
					inReplyToPostId: mirroredPostId,
					media: [
						{ data: png.data, mediaType: 'image/png', description: 'cat' },
						{ data: new Uint8Array([4]), mediaType: 'video/mp4', description: null },
					],
					sensitive: true,
					quotePostUrl: null,
					editOfPostId: null,
				},
			]);
		});

		it('5件以上の添付, 非対応の形式, URLのない添付を含む投稿を無視', async () => {
			const attachment = { url: 'https://files.example/a.png', mediaType: 'image/png', description: null };

			expect(await service.handleNote(reply({ attachments: Array.from({ length: 5 }, () => attachment) }))).toEqual({
				outcome: 'ignored',
				reason: 'attachments',
			});
			expect(await service.handleNote(reply({ attachments: [{ ...attachment, mediaType: 'audio/mpeg' }] }))).toEqual({
				outcome: 'ignored',
				reason: 'attachments',
			});
			expect(await service.handleNote(reply({ hasUnsupportedAttachments: true }))).toEqual({ outcome: 'ignored', reason: 'attachments' });
			expect(media.downloads).toEqual([]);
		});

		it('添付の取得に失敗, または形式未宣言の添付が非対応の形式だった時Twitterへ送信せずfailedを記録', async () => {
			media.files.set('https://files.example/a.ogg', { data: new Uint8Array([1]), mediaType: 'audio/ogg' });

			const missing = await service.handleNote(
				reply({ attachments: [{ url: 'https://files.example/x.png', mediaType: 'image/png', description: null }] }),
			);
			const audio = await service.handleNote(
				reply({
					objectId: 'https://social.example/notes/2',
					attachments: [{ url: 'https://files.example/a.ogg', mediaType: null, description: null }],
				}),
			);

			expect(missing).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'Could not download the attachments: Not found: https://files.example/x.png' },
			});
			expect(audio).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'Could not download the attachments: Unsupported media type audio/ogg' },
			});
			expect(twitter.postInputs).toEqual([]);
		});

		it('Bridgeの転送投稿とTwitterへ送信済みの投稿の引用はTwitterの引用, それ以外は本文末尾のURL', async () => {
			enableForwarding(clock.now());
			const sent = await service.handleNote(note({ objectId: 'https://social.example/notes/10', text: 'mine' }));
			const sentPostId = sent.outcome === 'recorded' ? sent.action.resultTwitterPostId : null;

			await service.handleNote(
				note({
					objectId: 'https://social.example/notes/11',
					quote: {
						objectId: 'https://bridge.example/actors/x/posts/1',
						mirrored: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId },
					},
				}),
			);
			await service.handleNote(
				note({ objectId: 'https://social.example/notes/12', quote: { objectId: 'https://social.example/notes/10', mirrored: null } }),
			);
			await service.handleNote(
				note({ objectId: 'https://social.example/notes/13', quote: { objectId: 'https://other.example/notes/1', mirrored: null } }),
			);
			await service.handleNote(
				note({
					objectId: 'https://social.example/notes/14',
					text: 'see https://other.example/notes/1',
					quote: { objectId: 'https://other.example/notes/1', mirrored: null },
				}),
			);

			expect(twitter.postInputs.slice(1).map(input => [input.text, input.quotePostUrl])).toEqual([
				['hello', `https://x.com/rebird_test/status/${mirroredPostId}`],
				['hello', `https://x.com/alice/status/${sentPostId}`],
				['hello\n\nhttps://other.example/notes/1', null],
				['see https://other.example/notes/1', null],
			]);
		});
	});

	describe('edits', () => {
		const sendPost = async () => {
			enableForwarding(clock.now());
			const result = await service.handleNote(note());
			if (result.outcome !== 'recorded' || result.action.resultTwitterPostId === null) throw new Error('Post was not sent');
			return result.action.resultTwitterPostId;
		};

		it('送信済みの投稿の編集を直前の版の編集として送信, 再編集は最新の版を対象', async () => {
			const original = await sendPost();

			const first = await service.handleNoteUpdate(note({ text: 'edited' }), 'https://social.example/notes/1#updates/1');
			const firstPostId = first.outcome === 'recorded' ? first.action.resultTwitterPostId : null;
			await service.handleNoteUpdate(note({ text: 'edited again' }), 'https://social.example/notes/1#updates/2');

			expect(first).toMatchObject({ outcome: 'recorded', action: { kind: 'edit', status: 'succeeded', targetTwitterPostId: original } });
			expect(twitter.postInputs.slice(1).map(input => [input.text, input.editOfPostId, input.inReplyToPostId])).toEqual([
				['edited', original, null],
				['edited again', firstPostId, null],
			]);
		});

		it('内容に変更のないUpdate, 再配送, 未送信の投稿, 他人の投稿のUpdateを無視', async () => {
			await sendPost();
			await service.handleNoteUpdate(note({ text: 'edited' }), 'https://social.example/notes/1#updates/1');

			expect(await service.handleNoteUpdate(note({ text: 'edited' }), 'https://social.example/notes/1#updates/2')).toEqual({
				outcome: 'ignored',
				reason: 'unchanged',
			});
			expect(await service.handleNoteUpdate(note({ text: 'again' }), 'https://social.example/notes/1#updates/1')).toEqual({
				outcome: 'duplicate',
			});
			expect(await service.handleNoteUpdate(note({ objectId: 'https://social.example/notes/9' }), 'u3')).toEqual({
				outcome: 'ignored',
				reason: 'unknown_target',
			});
			expect(await service.handleNoteUpdate(note({ actorId: remoteActor('mallory').id }), 'u4')).toEqual({
				outcome: 'ignored',
				reason: 'not_linked',
			});
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'duplicate'));
			await service.handleNote(reply({ objectId: 'https://social.example/notes/5' }));
			expect(await service.handleNoteUpdate(reply({ objectId: 'https://social.example/notes/5', text: 'x' }), 'u5')).toEqual({
				outcome: 'ignored',
				reason: 'not_sent',
			});
			expect(twitter.postInputs).toHaveLength(3);
		});

		it('反映済みの更新時刻以前のUpdateを到着順に関係なく無視', async () => {
			await sendPost();
			const at = (minutes: number) => clock.now().add({ minutes });

			await service.handleNoteUpdate(note({ text: 'newer', updatedAt: at(2) }), 'u-newer');
			const older = await service.handleNoteUpdate(note({ text: 'older', updatedAt: at(1) }), 'u-older');

			expect(older).toEqual({ outcome: 'ignored', reason: 'outdated' });
			expect(twitter.postInputs.map(input => input.text)).toEqual(['hello', 'newer']);
		});

		it('編集の拒否をfailedとして記録, 編集済みの返信の削除は最新の版を削除', async () => {
			const sent = await service.handleNote(reply());
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'not premium'));
			const rejected = await service.handleNoteUpdate(reply({ text: 'x' }), 'u1');
			twitter.errors.clear();
			const edited = await service.handleNoteUpdate(reply({ text: 'y' }), 'u2');

			await service.handleDelete('https://social.example/notes/1', alice.id);

			expect(rejected).toMatchObject({ outcome: 'recorded', action: { status: 'failed', error: 'rejected: not premium' } });
			const latest = edited.outcome === 'recorded' ? edited.action.resultTwitterPostId : null;
			expect(latest).not.toBe(sent.outcome === 'recorded' ? sent.action.resultTwitterPostId : null);
			expect(twitter.deletedPosts.map(call => call.postId)).toEqual([latest]);
		});
	});

	describe('reposts', () => {
		const announce = (activityId: string, overrides: Partial<Parameters<FediverseToTwitterService['handleRepost']>[0]> = {}) => ({
			activityId,
			actorId: alice.id,
			objectId: `https://bridge.example/actors/${proxyActor.id}/posts/${mirroredPostId}`,
			target: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId },
			isPublic: true,
			...overrides,
		});

		it('転送投稿のAnnounceをリポスト, 最後のAnnounceの取り消しでリポストを解除', async () => {
			expect(await service.handleRepost(announce('https://social.example/announces/1'))).toMatchObject({
				outcome: 'recorded',
				action: { kind: 'repost', status: 'succeeded', targetTwitterPostId: mirroredPostId },
			});
			await service.handleRepost(announce('https://social.example/announces/2'));

			await service.handleUndoRepost('https://social.example/announces/1', alice.id);
			expect(twitter.unreposts).toHaveLength(0);
			await service.handleUndoRepost('https://social.example/announces/2', alice.id);

			expect(twitter.reposts).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
			expect(twitter.unreposts).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
		});

		it('送信時と別のTwitterアカウントへ切り替えた後のAnnounceの取り消しでリポストを解除しない', async () => {
			await service.handleRepost(announce('https://social.example/announces/1'));
			repositories.twitterAccounts.saveSignedIn(
				{ id: twitterAccount.id, userId: 'user-1', twitterUserId: '2', screenName: 'alice2' },
				clock.now(),
			);

			await service.handleUndoRepost('https://social.example/announces/1', alice.id);

			expect(twitter.unreposts).toEqual([]);
			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/announces/1')).toMatchObject({
				status: 'undone',
				error: 'Could not remove the repost: the Twitter account that sent it is not signed in',
			});
		});

		it('Twitterへ送信済みの投稿のAnnounceはその投稿をリポスト', async () => {
			enableForwarding(clock.now());
			const sent = await service.handleNote(note());
			const sentPostId = sent.outcome === 'recorded' ? sent.action.resultTwitterPostId : null;

			await service.handleRepost(
				announce('https://social.example/announces/1', { objectId: 'https://social.example/notes/1', target: null }),
			);

			expect(twitter.reposts.map(call => call.postId)).toEqual([sentPostId]);
		});

		it('未知の投稿, 非公開, 鍵アカウントの投稿のAnnounceを無視', async () => {
			repositories.mirroredPosts.startAndAdvanceCursor(
				{
					proxyActorId: proxyActor.id,
					twitterPostId: '1900000000000000002',
					text: 'locked',
					publishedAt: clock.now(),
					audience: 'limited',
				},
				[alice.id],
				clock.now(),
			);

			expect(await service.handleRepost(announce('a1', { objectId: 'https://other.example/notes/1', target: null }))).toEqual({
				outcome: 'ignored',
				reason: 'unknown_target',
			});
			expect(await service.handleRepost(announce('a2', { isPublic: false }))).toEqual({ outcome: 'ignored', reason: 'not_public' });
			expect(
				await service.handleRepost(announce('a3', { target: { proxyActorId: proxyActor.id, twitterPostId: '1900000000000000002' } })),
			).toEqual({ outcome: 'ignored', reason: 'protected_target' });
			expect(twitter.reposts).toEqual([]);
		});
	});

	it('復旧処理で処理中の操作をunknownへ更新', () => {
		const action = required(
			repositories.twitterActions.start(
				{
					userId: 'user-1',
					kind: 'post',
					twitterUserId: '1',
					fediverseObjectId: 'https://social.example/notes/9',
					targetTwitterPostId: null,
					text: 'x',
				},
				clock.now(),
			) ?? undefined,
			'twitter action',
		);

		expect(service.recoverInterrupted()).toBe(1);
		expect(repositories.twitterActions.findById(action.id)).toMatchObject({
			status: 'unknown',
			error: 'Interrupted while sending to Twitter',
		});
		expect(service.recoverInterrupted()).toBe(0);
	});
});
