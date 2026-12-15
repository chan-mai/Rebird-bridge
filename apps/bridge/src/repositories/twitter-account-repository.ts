import { eq } from 'drizzle-orm';
import { twitterAccounts } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';

export type SignedInTwitterAccount = Pick<TwitterAccount, 'id' | 'userId' | 'twitterUserId' | 'screenName'>;

export class TwitterAccountRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	findByUserId(userId: string): TwitterAccount | undefined {
		return this.#db.select().from(twitterAccounts).where(eq(twitterAccounts.userId, userId)).get();
	}

	findById(id: string): TwitterAccount | undefined {
		return this.#db.select().from(twitterAccounts).where(eq(twitterAccounts.id, id)).get();
	}

	findByTwitterUserId(twitterUserId: string): TwitterAccount | undefined {
		return this.#db.select().from(twitterAccounts).where(eq(twitterAccounts.twitterUserId, twitterUserId)).get();
	}

	saveSignedIn(account: SignedInTwitterAccount, now: Temporal.Instant): void {
		const values = { ...account, status: 'active' as const, lastError: null, updatedAt: now };
		this.#db
			.insert(twitterAccounts)
			.values({ ...values, createdAt: now })
			.onConflictDoUpdate({ target: twitterAccounts.userId, set: values })
			.run();
	}

	markExpired(id: string, error: string, now: Temporal.Instant): void {
		this.#db.update(twitterAccounts).set({ status: 'expired', lastError: error, updatedAt: now }).where(eq(twitterAccounts.id, id)).run();
	}

	delete(id: string): void {
		this.#db.delete(twitterAccounts).where(eq(twitterAccounts.id, id)).run();
	}
}
