import { Hono } from 'hono';

import type { TwitterAction as TwitterActionRecord } from '../entities/twitter-action.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { SessionEnv } from './session.ts';
import type { ActivityResponse, TwitterAction } from '@rebird/contracts';

const recentActionLimit = 50;

export function createActivityRoutes(twitterActions: Pick<TwitterActionRepository, 'listRecentByUser'>) {
	return new Hono<SessionEnv>().get('/', c =>
		c.json({ actions: twitterActions.listRecentByUser(c.var.userId, recentActionLimit).map(toTwitterAction) } satisfies ActivityResponse),
	);
}

function toTwitterAction(action: TwitterActionRecord): TwitterAction {
	return {
		id: action.id,
		kind: action.kind,
		status: action.status,
		fediverseObjectId: action.fediverseObjectId,
		targetTwitterPostId: action.targetTwitterPostId,
		resultTwitterPostId: action.resultTwitterPostId,
		text: action.text,
		error: action.error,
		createdAt: action.createdAt.toString(),
		updatedAt: action.updatedAt.toString(),
	};
}
