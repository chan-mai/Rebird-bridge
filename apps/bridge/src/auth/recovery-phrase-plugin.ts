import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import * as v from 'valibot';
import { hashRecoveryPhrase, issueRecoveryPhrase } from '../entities/recovery-phrase.ts';

import type { RecoveryPhraseRepository } from '../repositories/recovery-phrase-repository.ts';
import type { BetterAuthPlugin } from 'better-auth';

export type RecoveryPhrasePluginDependencies = {
	recoveryPhrases: RecoveryPhraseRepository;
	now: () => Temporal.Instant;
};

const signInBodySchema = v.object({ phrase: v.pipe(v.string(), v.minLength(1), v.maxLength(200)) });

// Passkeys紛失時の復旧用, フレーズは1回限り有効
export function recoveryPhrasePlugin(deps: RecoveryPhrasePluginDependencies) {
	return {
		id: 'recovery-phrase',
		endpoints: {
			getRecoveryPhraseStatus: createAuthEndpoint('/recovery-phrase/status', { method: 'GET', use: [sessionMiddleware] }, async ctx =>
				ctx.json({ issued: deps.recoveryPhrases.exists(ctx.context.session.user.id) }),
			),
			// 再発行時は以前のフレーズを無効化
			issueRecoveryPhrase: createAuthEndpoint('/recovery-phrase/issue', { method: 'POST', use: [sessionMiddleware] }, async ctx => {
				const issued = issueRecoveryPhrase();
				deps.recoveryPhrases.replace(ctx.context.session.user.id, issued.hash, deps.now());
				return ctx.json({ phrase: issued.phrase });
			}),
			signInWithRecoveryPhrase: createAuthEndpoint('/recovery-phrase/sign-in', { method: 'POST', body: signInBodySchema }, async ctx => {
				const userId = deps.recoveryPhrases.consume(hashRecoveryPhrase(ctx.body.phrase));
				const user = userId === undefined ? null : await ctx.context.internalAdapter.findUserById(userId);
				if (user === null) {
					throw new APIError('UNAUTHORIZED', { message: 'The recovery phrase is invalid' });
				}
				const session = await ctx.context.internalAdapter.createSession(user.id);
				await setSessionCookie(ctx, { session, user });
				return ctx.json({ user: { id: user.id, name: user.name } });
			}),
		},
		rateLimit: [{ pathMatcher: path => path === '/recovery-phrase/sign-in', window: 60, max: 5 }],
	} satisfies BetterAuthPlugin;
}
