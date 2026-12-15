import { eq } from 'drizzle-orm';
import { recoveryPhrases } from '../db/schema.ts';

import type { Db } from '../db/client.ts';

export class RecoveryPhraseRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	replace(userId: string, phraseHash: string, now: Temporal.Instant): void {
		this.#db
			.insert(recoveryPhrases)
			.values({ userId, phraseHash, createdAt: now })
			.onConflictDoUpdate({ target: recoveryPhrases.userId, set: { phraseHash, createdAt: now } })
			.run();
	}

	// 1回限り有効, 戻り値は一致したユーザID
	consume(phraseHash: string): string | undefined {
		const deleted = this.#db
			.delete(recoveryPhrases)
			.where(eq(recoveryPhrases.phraseHash, phraseHash))
			.returning({ userId: recoveryPhrases.userId })
			.all();
		return deleted[0]?.userId;
	}

	exists(userId: string): boolean {
		return (
			this.#db.select({ userId: recoveryPhrases.userId }).from(recoveryPhrases).where(eq(recoveryPhrases.userId, userId)).get() !==
			undefined
		);
	}
}
