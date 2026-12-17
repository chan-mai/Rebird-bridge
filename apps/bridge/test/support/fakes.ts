import { TwitterClientError } from '../../src/clients/twitter/errors.ts';

import type { MirroredLike } from '../../src/entities/mirrored-like.ts';
import type { MirroredPost, MirroredRepost } from '../../src/entities/mirrored-post.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { TwitterPost, TwitterProfile, TwitterPublicProfile, TwitterUser } from '../../src/entities/twitter-post.ts';
import type { TwitterSessionCookies } from '../../src/entities/twitter-session-cookies.ts';
import type {
	DeletionDelivery,
	FediverseGateway,
	LimitedRecipients,
	ProxyActorReference,
	RemoteActor,
	RemoteFollower,
} from '../../src/services/fediverse-gateway.ts';
import type { DownloadedMedia, FediverseMediaGateway } from '../../src/services/fediverse-media-gateway.ts';
import type {
	CreatedPost,
	Likers,
	NewTwitterPost,
	TwitterGateway,
	TwitterLogin,
	TwitterLoginEvent,
	TwitterLoginGateway,
	TwitterLoginHandlers,
	TwitterLoginInput,
	TwitterLoginState,
	TwitterSessionRef,
} from '../../src/services/twitter-gateway.ts';
import type { PostAvailability, TwitterPublicGateway } from '../../src/services/twitter-public-gateway.ts';

type Call = { session: TwitterSessionRef; postId: string };

export class FakeTwitter implements TwitterGateway {
	readonly profiles = new Map<string, TwitterProfile>();
	readonly posts = new Map<string, TwitterPost[]>();
	readonly errors = new Map<string, Error>();
	readonly lookups: { session: TwitterSessionRef; screenName: string }[] = [];
	readonly listCalls: { session: TwitterSessionRef; userId: string }[] = [];
	// 投稿IDごとの返信といいね
	readonly replies = new Map<string, TwitterPost[]>();
	readonly likers = new Map<string, TwitterProfile[]>();
	readonly reposters = new Map<string, TwitterProfile[]>();
	// screen name不明でlikersに含まれないユーザーID
	readonly hiddenLikerIds = new Map<string, string[]>();
	readonly incompleteLikers = new Set<string>();
	readonly engagementCalls: Call[] = [];
	readonly createdPosts: { session: TwitterSessionRef; text: string; inReplyToPostId: string | null }[] = [];
	// メディア, 引用, 編集を含む投稿内容
	readonly postInputs: NewTwitterPost[] = [];
	readonly deletedPosts: Call[] = [];
	readonly favorites: Call[] = [];
	readonly unfavorites: Call[] = [];
	readonly reposts: Call[] = [];
	readonly unreposts: Call[] = [];
	readonly removedProfiles: string[] = [];
	// auth_tokenごとのログイン中アカウント
	readonly sessionViewers = new Map<string, TwitterUser>();
	readonly profileCookies = new Map<string, TwitterSessionCookies>();
	createdAuthorId: string | undefined;
	onListUserPosts: (() => void) | undefined;
	// 送信中に届くActivityの再現用
	onCreatePost: (() => Promise<void>) | undefined;
	#nextId = 1900000000000001000n;

	async findUserByScreenName(session: TwitterSessionRef, screenName: string): Promise<TwitterProfile | null> {
		this.lookups.push({ session, screenName });
		this.#throwIfFailing(session);
		return this.profiles.get(screenName.toLowerCase()) ?? null;
	}

	async listUserPosts(session: TwitterSessionRef, userId: string): Promise<TwitterPost[]> {
		this.listCalls.push({ session, userId });
		this.#throwIfFailing(session);
		this.onListUserPosts?.();
		return this.posts.get(userId) ?? [];
	}

	async listReplies(session: TwitterSessionRef, postId: string, versions: readonly string[] = []): Promise<TwitterPost[]> {
		this.engagementCalls.push({ session, postId });
		this.#throwIfFailing(session);
		return [...new Set([postId, ...versions])].flatMap(id => this.replies.get(id) ?? []);
	}

	async listLikers(session: TwitterSessionRef, postId: string): Promise<Likers> {
		this.#throwIfFailing(session);
		const likers = this.likers.get(postId) ?? [];
		return {
			likers,
			likerIds: [...likers.map(liker => liker.id), ...(this.hiddenLikerIds.get(postId) ?? [])],
			complete: !this.incompleteLikers.has(postId),
		};
	}

	async listReposters(session: TwitterSessionRef, postId: string): Promise<TwitterProfile[]> {
		this.#throwIfFailing(session);
		return this.reposters.get(postId) ?? [];
	}

	async createPost(session: TwitterSessionRef, input: NewTwitterPost): Promise<CreatedPost> {
		this.createdPosts.push({ session, text: input.text, inReplyToPostId: input.inReplyToPostId });
		this.postInputs.push(input);
		this.#throwIfFailing(session);
		await this.onCreatePost?.();
		return { id: String(this.#nextId++), authorId: this.createdAuthorId ?? session.twitterUserId };
	}

	async deletePost(session: TwitterSessionRef, postId: string): Promise<void> {
		this.deletedPosts.push({ session, postId });
		this.#throwIfFailing(session);
	}

	async repostPost(session: TwitterSessionRef, postId: string): Promise<void> {
		this.reposts.push({ session, postId });
		this.#throwIfFailing(session);
	}

	async unrepostPost(session: TwitterSessionRef, postId: string): Promise<void> {
		this.unreposts.push({ session, postId });
		this.#throwIfFailing(session);
	}

	async favoritePost(session: TwitterSessionRef, postId: string): Promise<void> {
		this.favorites.push({ session, postId });
		this.#throwIfFailing(session);
	}

	async unfavoritePost(session: TwitterSessionRef, postId: string): Promise<void> {
		this.unfavorites.push({ session, postId });
		this.#throwIfFailing(session);
	}

	async removeProfile(accountId: string): Promise<void> {
		this.removedProfiles.push(accountId);
		this.profileCookies.delete(accountId);
	}

	async importSession(
		accountId: string,
		cookies: TwitterSessionCookies,
		commit: (viewer: TwitterUser) => Promise<void>,
	): Promise<TwitterUser> {
		const viewer = this.sessionViewers.get(cookies.authToken);
		if (viewer === undefined) throw new TwitterClientError('session_expired', 'Twitter session is signed out');
		const previous = this.profileCookies.get(accountId);
		this.profileCookies.set(accountId, cookies);
		try {
			await commit(viewer);
		} catch (error) {
			if (previous === undefined) this.profileCookies.delete(accountId);
			else this.profileCookies.set(accountId, previous);
			throw error;
		}
		return viewer;
	}

	#throwIfFailing(session: TwitterSessionRef): void {
		const error = this.errors.get(session.accountId);
		if (error !== undefined) throw error;
	}
}

export class FakePublicTwitter implements TwitterPublicGateway {
	readonly profiles = new Map<string, TwitterPublicProfile>();
	readonly posts = new Map<string, TwitterPost[]>();
	readonly listCalls: string[] = [];
	profileError: Error | undefined;
	postsError: Error | undefined;

	async findProfile(twitterUserId: string): Promise<TwitterPublicProfile | null> {
		if (this.profileError !== undefined) throw this.profileError;
		return this.profiles.get(twitterUserId) ?? null;
	}

	readonly screenNameLookups: string[] = [];

	async findProfileByScreenName(screenName: string): Promise<TwitterPublicProfile | null> {
		this.screenNameLookups.push(screenName);
		if (this.profileError !== undefined) throw this.profileError;
		return [...this.profiles.values()].find(profile => profile.screenName.toLowerCase() === screenName.toLowerCase()) ?? null;
	}

	async listPosts(profile: Pick<TwitterPublicProfile, 'id' | 'screenName'>): Promise<TwitterPost[]> {
		this.listCalls.push(profile.screenName);
		if (this.postsError !== undefined) throw this.postsError;
		return this.posts.get(profile.id) ?? [];
	}

	// 投稿IDごとの初版のID
	readonly initialPostIds = new Map<string, string>();
	readonly editHistoryLookups: string[] = [];
	editHistoryError: Error | undefined;
	// 投稿IDごとの照会エラー
	readonly editHistoryErrors = new Map<string, Error>();

	async findInitialPostId(postId: string): Promise<string | null> {
		this.editHistoryLookups.push(postId);
		const error = this.editHistoryErrors.get(postId) ?? this.editHistoryError;
		if (error !== undefined) throw error;
		return this.initialPostIds.get(postId) ?? postId;
	}

	// 未設定の投稿はavailable
	readonly postAvailability = new Map<string, PostAvailability | Error>();
	readonly postChecks: string[] = [];

	async checkPost(postId: string): Promise<PostAvailability> {
		this.postChecks.push(postId);
		const availability = this.postAvailability.get(postId) ?? 'available';
		if (availability instanceof Error) throw availability;
		return availability;
	}
}

export class FakeMedia implements FediverseMediaGateway {
	readonly files = new Map<string, DownloadedMedia>();
	readonly downloads: { url: string; maxBytes: number }[] = [];

	async download(url: string, maxBytes: number): Promise<DownloadedMedia> {
		this.downloads.push({ url, maxBytes });
		const file = this.files.get(url);
		if (file === undefined) throw new Error(`Not found: ${url}`);
		if (file.data.byteLength > maxBytes) throw new Error(`${url} exceeds the size limit of ${maxBytes} bytes`);
		return file;
	}
}

export function publicProfile(
	overrides: Partial<TwitterPublicProfile> & Pick<TwitterPublicProfile, 'id' | 'screenName'>,
): TwitterPublicProfile {
	return {
		name: overrides.screenName,
		description: '',
		avatarUrl: null,
		bannerUrl: null,
		protected: false,
		...overrides,
	};
}

export function twitterPost(overrides: Partial<TwitterPost> & Pick<TwitterPost, 'id'>): TwitterPost {
	return {
		authorId: '1234567890',
		authorProtected: false,
		text: `post ${overrides.id}`,
		createdAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
		isReply: false,
		media: [],
		sensitive: false,
		quote: null,
		repost: null,
		...overrides,
		initialPostId: overrides.initialPostId ?? overrides.id,
	};
}

export class FakeTwitterLogin implements TwitterLogin {
	readonly accountId: string;
	readonly handlers: TwitterLoginHandlers;
	readonly inputs: TwitterLoginInput[] = [];
	#state: TwitterLoginState = { status: 'waiting' };
	readonly #listeners = new Set<(event: TwitterLoginEvent) => void>();

	constructor(accountId: string, handlers: TwitterLoginHandlers) {
		this.accountId = accountId;
		this.handlers = handlers;
	}

	state(): TwitterLoginState {
		return this.#state;
	}

	subscribe(listener: (event: TwitterLoginEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async input(input: TwitterLoginInput): Promise<void> {
		this.inputs.push(input);
	}

	async cancel(): Promise<void> {
		await this.close({ status: 'cancelled' });
	}

	async signIn(viewer: TwitterUser): Promise<void> {
		this.#emit({ status: 'verifying' });
		try {
			await this.handlers.onSignedIn(viewer);
		} catch (error) {
			await this.close({ status: 'failed', error: error instanceof Error ? error.message : String(error) });
			throw error;
		}
		await this.close({ status: 'completed' });
	}

	async close(state: TwitterLoginState): Promise<void> {
		this.#emit(state);
		await this.handlers.onClosed(state);
	}

	#emit(state: TwitterLoginState): void {
		this.#state = state;
		for (const listener of this.#listeners) listener({ type: 'state', state });
	}
}

export class FakeTwitterLogins implements TwitterLoginGateway {
	readonly logins = new Map<string, FakeTwitterLogin>();

	start(accountId: string, handlers: TwitterLoginHandlers): TwitterLogin {
		const existing = this.logins.get(accountId);
		if (existing !== undefined) return existing;
		const login = new FakeTwitterLogin(accountId, {
			onSignedIn: handlers.onSignedIn,
			onClosed: async state => {
				this.logins.delete(accountId);
				await handlers.onClosed(state);
			},
		});
		this.logins.set(accountId, login);
		return login;
	}

	find(accountId: string): FakeTwitterLogin | undefined {
		return this.logins.get(accountId);
	}
}

export class FakeFediverse implements FediverseGateway {
	readonly actors = new Map<string, RemoteActor>();
	readonly directMessages: { target: RemoteActor; text: string }[] = [];
	directMessageError: Error | undefined;
	readonly follows: { targetId: string; followActivityId: string }[] = [];
	readonly unfollows: { targetId: string; followActivityId: string }[] = [];
	readonly published: { proxyActorId: string; mirroredPostId: string; twitterPostId: string; recipients: LimitedRecipients | undefined }[] =
		[];
	readonly actorUpdates: ProxyActor[] = [];
	readonly deletedPosts: {
		proxyActorId: string;
		mirroredPostId: string;
		twitterPostId: string;
		delivery: DeletionDelivery;
	}[] = [];
	deleteError: Error | undefined;
	readonly likes: { proxyActorId: string; like: MirroredLike }[] = [];
	likeError: Error | undefined;
	readonly undoneLikes: { proxyActorId: string; like: MirroredLike }[] = [];
	undoLikeError: Error | undefined;
	readonly rejects: { proxyActorId: string; follower: RemoteFollower }[] = [];
	publishError: Error | undefined;

	addActor(actor: RemoteActor): void {
		this.actors.set(actor.handle, actor);
	}

	async resolveActor(handle: string): Promise<RemoteActor> {
		const actor = this.actors.get(handle.startsWith('@') ? handle : `@${handle}`);
		if (actor === undefined) throw new Error(`Unknown actor ${handle}`);
		return actor;
	}

	async sendDirectMessage(target: RemoteActor, text: string): Promise<void> {
		this.directMessages.push({ target, text });
		if (this.directMessageError !== undefined) throw this.directMessageError;
	}

	async follow(target: Pick<RemoteActor, 'id' | 'inboxUrl'>): Promise<string> {
		const followActivityId = `https://bridge.example/actors/system#follows/${this.follows.length + 1}`;
		this.follows.push({ targetId: target.id, followActivityId });
		return followActivityId;
	}

	async unfollow(target: Pick<RemoteActor, 'id' | 'inboxUrl'>, followActivityId: string): Promise<void> {
		this.unfollows.push({ targetId: target.id, followActivityId });
	}

	async publishPost(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void> {
		if (this.publishError !== undefined) throw this.publishError;
		this.published.push({ proxyActorId: proxyActor.id, mirroredPostId: post.id, twitterPostId: post.twitterPostId, recipients });
	}

	readonly postUpdates: { proxyActorId: string; post: MirroredPost; recipients: LimitedRecipients | undefined }[] = [];
	readonly reposts: { proxyActorId: string; repost: MirroredRepost; recipients: LimitedRecipients | undefined }[] = [];

	async publishPostUpdate(proxyActor: ProxyActor, post: MirroredPost, recipients?: LimitedRecipients): Promise<void> {
		if (this.publishError !== undefined) throw this.publishError;
		this.postUpdates.push({ proxyActorId: proxyActor.id, post, recipients });
	}

	async publishRepost(proxyActor: ProxyActor, repost: MirroredRepost, recipients?: LimitedRecipients): Promise<void> {
		if (this.publishError !== undefined) throw this.publishError;
		this.reposts.push({ proxyActorId: proxyActor.id, repost, recipients });
	}

	postObjectId(proxyActorId: string, twitterPostId: string): string {
		return `https://bridge.example/actors/${proxyActorId}/posts/${twitterPostId}`;
	}

	async publishLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		if (this.likeError !== undefined) throw this.likeError;
		this.likes.push({ proxyActorId: proxyActor.id, like });
	}

	async updateProxyActor(proxyActor: ProxyActor): Promise<void> {
		this.actorUpdates.push(proxyActor);
	}

	async deletePost(proxyActor: ProxyActor, post: MirroredPost, delivery: DeletionDelivery): Promise<void> {
		if (this.deleteError !== undefined) throw this.deleteError;
		this.deletedPosts.push({ proxyActorId: proxyActor.id, mirroredPostId: post.id, twitterPostId: post.twitterPostId, delivery });
	}

	async undoLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		if (this.undoLikeError !== undefined) throw this.undoLikeError;
		this.undoneLikes.push({ proxyActorId: proxyActor.id, like });
	}

	async rejectFollower(proxyActor: ProxyActor, follower: RemoteFollower): Promise<void> {
		this.rejects.push({ proxyActorId: proxyActor.id, follower: { ...follower } });
	}

	describeProxyActor(proxyActor: ProxyActor): ProxyActorReference {
		return { actorId: `https://bridge.example/actors/${proxyActor.id}`, handle: `@${proxyActor.username}@${this.handleHost()}` };
	}

	handleHost(): string {
		return 'bridge.example';
	}

	lastVerificationCode(): string {
		const match = /(\d{8})/.exec(this.directMessages.at(-1)?.text ?? '');
		if (match?.[1] === undefined) throw new Error('No verification code was sent');
		return match[1];
	}
}
