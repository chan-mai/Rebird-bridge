import { vValidator } from '@hono/valibot-validator';
import { forwardingRequestSchema, linkFediverseAccountRequestSchema, verifyFediverseAccountRequestSchema } from '@rebird/contracts';
import { Hono } from 'hono';
import { verificationResendInterval } from '../entities/fediverse-account.ts';
import { invalidRequestHook } from './validation.ts';

import type { FediverseAccount as FediverseAccountRecord } from '../entities/fediverse-account.ts';
import type { FediverseAccountService } from '../services/fediverse-account-service.ts';
import type { SessionEnv } from './session.ts';
import type { FediverseAccount, FediverseAccountResponse } from '@rebird/contracts';

export function createFediverseAccountRoutes(service: FediverseAccountService) {
	const respond = (account: FediverseAccountRecord | undefined): FediverseAccountResponse => ({
		account: account === undefined ? null : toFediverseAccount(account),
	});

	return new Hono<SessionEnv>()
		.get('/', c => c.json(respond(service.get(c.var.userId))))
		.put('/', vValidator('json', linkFediverseAccountRequestSchema, invalidRequestHook), async c =>
			c.json(respond(await service.link(c.var.userId, c.req.valid('json').handle))),
		)
		.delete('/', async c => {
			await service.unlink(c.var.userId);
			return c.body(null, 204);
		})
		.post('/verify', vValidator('json', verifyFediverseAccountRequestSchema, invalidRequestHook), c =>
			c.json(respond(service.verify(c.var.userId, c.req.valid('json').code))),
		)
		.post('/resend', async c => c.json(respond(await service.resendCode(c.var.userId))))
		.put('/forwarding', vValidator('json', forwardingRequestSchema, invalidRequestHook), async c =>
			c.json(respond(await service.setForwarding(c.var.userId, c.req.valid('json').enabled))),
		);
}

function toFediverseAccount(account: FediverseAccountRecord): FediverseAccount {
	return {
		status: account.status,
		actorId: account.actorId,
		handle: account.handle,
		verification:
			account.status !== 'pending_verification' || account.verificationExpiresAt === null || account.verificationSentAt === null
				? null
				: {
						expiresAt: account.verificationExpiresAt.toString(),
						resendAvailableAt: account.verificationSentAt.add(verificationResendInterval).toString(),
					},
		verifiedAt: account.verifiedAt?.toString() ?? null,
		forwardPosts: account.forwardPosts,
		followState: account.followState,
	};
}
