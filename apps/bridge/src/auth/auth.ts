import { randomUUID } from 'node:crypto';
import { passkey } from '@better-auth/passkey';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError } from 'better-auth/api';
import * as v from 'valibot';
import { accounts, passkeys, sessions, users, verifications } from '../db/schema.ts';
import { describePasskeyDevice } from './passkey-name.ts';
import { recoveryPhrasePlugin } from './recovery-phrase-plugin.ts';

import type { Config } from '../config.ts';
import type { Db } from '../db/client.ts';
import type { RecoveryPhraseRepository } from '../repositories/recovery-phrase-repository.ts';

export const authBasePath = '/api/auth';

const accountNameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(50));

export type AuthDependencies = {
	db: Db;
	config: Pick<Config, 'webOrigin' | 'authSecret'>;
	recoveryPhrases: RecoveryPhraseRepository;
	now: () => Temporal.Instant;
};

export function createAuth(deps: AuthDependencies) {
	const { webOrigin, authSecret } = deps.config;
	return betterAuth({
		appName: 'Rebird Bridge',
		// PasskeysのRP IDと検証対象オリジンは管理UI側
		baseURL: webOrigin,
		basePath: authBasePath,
		secret: authSecret,
		trustedOrigins: [webOrigin],
		database: drizzleAdapter(deps.db, {
			provider: 'sqlite',
			schema: { user: users, session: sessions, account: accounts, verification: verifications, passkey: passkeys },
		}),
		emailAndPassword: { enabled: false },
		rateLimit: { enabled: true, storage: 'memory' },
		telemetry: { enabled: false },
		advanced: {
			// 呼び出し元はBFFのみ, BFFが接続元IPを付与
			ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
		},
		plugins: [
			passkey({
				rpID: new URL(webOrigin).hostname,
				rpName: 'Rebird Bridge',
				origin: webOrigin,
				registration: {
					// Passkeysのみでのアカウント作成
					requireSession: false,
					resolveUser: ({ context }) => {
						const name = v.safeParse(accountNameSchema, context);
						if (!name.success) {
							throw new APIError('BAD_REQUEST', { message: 'Account name must be 1 to 50 characters' });
						}
						return { id: randomUUID(), name: name.output, displayName: name.output };
					},
					// 名前指定なしの追加時のみ適用
					afterVerification: async ({ ctx, user }) => {
						const name = describePasskeyDevice(ctx.request?.headers.get('user-agent') ?? null);
						if ((await ctx.context.internalAdapter.findUserById(user.id)) !== null) return { name };
						// メール未使用, 一意制約を満たす予約ドメインの値
						const created = await ctx.context.internalAdapter.createUser(
							{
								name: user.name,
								email: `${randomUUID()}@users.rebird.invalid`,
								emailVerified: false,
							},
							{ method: 'passkey' },
						);
						return { userId: created.id, name };
					},
				},
			}),
			recoveryPhrasePlugin({ recoveryPhrases: deps.recoveryPhrases, now: deps.now }),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;
