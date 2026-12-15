import { and, eq, sql } from 'drizzle-orm';
import { fediverseAccounts } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { FediverseAccount } from '../entities/fediverse-account.ts';

export type PendingFediverseAccount = Pick<
	FediverseAccount,
	'id' | 'userId' | 'actorId' | 'handle' | 'inboxUrl' | 'verificationCodeHash' | 'verificationSentAt' | 'verificationExpiresAt'
>;

export type FediverseAccountUpdate = Partial<Omit<FediverseAccount, 'id' | 'userId' | 'createdAt'>>;

export class FediverseAccountRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	findByUserId(userId: string): FediverseAccount | undefined {
		return this.#db.select().from(fediverseAccounts).where(eq(fediverseAccounts.userId, userId)).get();
	}

	findVerifiedByActorId(actorId: string): FediverseAccount | undefined {
		return this.#db
			.select()
			.from(fediverseAccounts)
			.where(and(eq(fediverseAccounts.actorId, actorId), eq(fediverseAccounts.status, 'verified')))
			.get();
	}

	findByFollowActivityId(followActivityId: string): FediverseAccount | undefined {
		return this.#db.select().from(fediverseAccounts).where(eq(fediverseAccounts.followActivityId, followActivityId)).get();
	}

	// 確認待ちは再入力で置換, 確認済みは変更なしでfalse
	savePending(account: PendingFediverseAccount): boolean {
		const values = { ...account, status: 'pending_verification' as const, verificationAttempts: 0 };
		const result = this.#db
			.insert(fediverseAccounts)
			.values(values)
			.onConflictDoUpdate({
				target: fediverseAccounts.userId,
				set: { ...values, id: sql`${fediverseAccounts.id}` },
				setWhere: eq(fediverseAccounts.status, 'pending_verification'),
			})
			.run();
		return result.changes > 0;
	}

	update(id: string, update: FediverseAccountUpdate): void {
		this.#db.update(fediverseAccounts).set(update).where(eq(fediverseAccounts.id, id)).run();
	}

	incrementVerificationAttempts(id: string): void {
		this.#db
			.update(fediverseAccounts)
			.set({ verificationAttempts: sql`${fediverseAccounts.verificationAttempts} + 1` })
			.where(eq(fediverseAccounts.id, id))
			.run();
	}

	// 戻り値は確認待ちから更新できたか
	markVerifiedIfPending(id: string, verifiedAt: Temporal.Instant): boolean {
		const result = this.#db
			.update(fediverseAccounts)
			.set({
				status: 'verified',
				verifiedAt,
				verificationCodeHash: null,
				verificationSentAt: null,
				verificationExpiresAt: null,
				verificationAttempts: 0,
			})
			.where(and(eq(fediverseAccounts.id, id), eq(fediverseAccounts.status, 'pending_verification')))
			.run();
		return result.changes > 0;
	}

	delete(id: string): void {
		this.#db.delete(fediverseAccounts).where(eq(fediverseAccounts.id, id)).run();
	}
}
