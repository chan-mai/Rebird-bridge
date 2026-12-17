import { and, eq } from 'drizzle-orm';
import { deferredTwitterPosts } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { TwitterPost } from '../entities/twitter-post.ts';

const instantKeys = new Set(['createdAt', 'repostedAt']);

export class DeferredTwitterPostRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	// 保存済みは保持
	save(proxyActorId: string, post: TwitterPost, now: Temporal.Instant): void {
		this.#db
			.insert(deferredTwitterPosts)
			.values({ proxyActorId, twitterPostId: post.id, post: JSON.parse(JSON.stringify(post)), createdAt: now })
			.onConflictDoNothing()
			.run();
	}

	list(proxyActorId: string): TwitterPost[] {
		return this.#db
			.select({ post: deferredTwitterPosts.post })
			.from(deferredTwitterPosts)
			.where(eq(deferredTwitterPosts.proxyActorId, proxyActorId))
			.all()
			.map(row => revivePost(row.post));
	}

	delete(proxyActorId: string, twitterPostId: string): void {
		this.#db
			.delete(deferredTwitterPosts)
			.where(and(eq(deferredTwitterPosts.proxyActorId, proxyActorId), eq(deferredTwitterPosts.twitterPostId, twitterPostId)))
			.run();
	}
}

// 保存時に文字列化した時刻の復元
function revivePost(stored: unknown): TwitterPost {
	const revived: unknown = JSON.parse(JSON.stringify(stored), (key, value: unknown) =>
		instantKeys.has(key) && typeof value === 'string' ? Temporal.Instant.from(value) : value,
	);
	// 自身が保存したTwitterPost
	return revived as TwitterPost;
}
