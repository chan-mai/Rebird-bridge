import { twitterPostIdInstant } from '../entities/twitter-post.ts';

import type { MirroredPostContent } from '../entities/mirrored-post.ts';
import type { TwitterPost, TwitterQuote } from '../entities/twitter-post.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseGateway } from './fediverse-gateway.ts';
import type { ProxyActorService } from './proxy-actor-service.ts';

export type ReferencedPostDependencies = {
	mirroredPosts: MirroredPostRepository;
	twitterActions: TwitterActionRepository;
	proxyActorLookup: Pick<ProxyActorService, 'resolveByTwitterUserId'>;
	fediverse: Pick<FediverseGateway, 'postObjectId'>;
	now: () => Temporal.Instant;
};

// 引用とリポストの対象のFediverse上のObject解決
export class ReferencedPostService {
	readonly #deps: ReferencedPostDependencies;

	constructor(deps: ReferencedPostDependencies) {
		this.#deps = deps;
	}

	async toContent(post: TwitterPost, text: string = post.text): Promise<MirroredPostContent> {
		return {
			text,
			media: post.media,
			sensitive: post.sensitive,
			quoteTwitterPostId: post.quote?.id ?? null,
			quoteObjectId: post.quote === null ? null : await this.resolve(post.quote.id, post.quote.post),
		};
	}

	// 公開アカウントの未取得の投稿はProxy Actorの投稿として作成, 解決不可時はnull
	async resolve(postId: string, post: TwitterPost | null): Promise<string | null> {
		const known = this.#findKnown(postId, post);
		if (known !== undefined) return known;
		if (post === null || post.authorProtected || post.repost !== null) return null;
		const proxyActor = await this.#deps.proxyActorLookup.resolveByTwitterUserId(post.authorId);
		if (proxyActor === undefined) return null;
		const edited = post.initialPostId !== post.id;
		const saved = this.#deps.mirroredPosts.saveReferenced(
			{
				proxyActorId: proxyActor.id,
				twitterPostId: post.initialPostId,
				latestTwitterPostId: edited ? post.id : null,
				publishedAt: edited ? twitterPostIdInstant(post.initialPostId) : post.createdAt,
				...this.#quoteOf(post.quote),
				text: post.text,
				media: post.media,
				sensitive: post.sensitive,
			},
			this.#deps.now(),
		);
		return saved.audience === 'public' ? this.#deps.fediverse.postObjectId(saved.proxyActorId, saved.twitterPostId) : null;
	}

	// 未登録はundefined, 参照不可の登録済み投稿はnull
	#findKnown(postId: string, post: TwitterPost | null): string | null | undefined {
		const { mirroredPosts, twitterActions, fediverse } = this.#deps;
		const ids = [...new Set([postId, ...(post === null ? [] : [post.id, post.initialPostId])])];
		for (const id of ids) {
			const mirrored = mirroredPosts.findByTwitterPostId(id);
			if (mirrored !== undefined)
				return mirrored.audience === 'public' ? fediverse.postObjectId(mirrored.proxyActorId, mirrored.twitterPostId) : null;
		}
		for (const id of ids) {
			const action = twitterActions.findPostedByResultPostId(id);
			if (action !== undefined) return action.fediverseObjectId;
		}
		return undefined;
	}

	// 引用先の引用は登録済みの投稿のみ解決
	#quoteOf(quote: TwitterQuote | null): Pick<MirroredPostContent, 'quoteTwitterPostId' | 'quoteObjectId'> {
		if (quote === null) return { quoteTwitterPostId: null, quoteObjectId: null };
		return { quoteTwitterPostId: quote.id, quoteObjectId: this.#findKnown(quote.id, quote.post) ?? null };
	}
}
