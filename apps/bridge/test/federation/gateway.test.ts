import { describe, expect, it } from 'vitest';
import { isReplyTargetReached } from '../../src/federation/gateway.ts';

const author = 'https://social.example/users/alice';
const target = (actorId: string) => ({ actorId, inboxUrl: `${actorId}/inbox`, sharedInboxUrl: null });

describe('isReplyTargetReached', () => {
	it('フォロワー全体への配送時, 返信先がフォロワーの場合のみ配送済みとして扱う', () => {
		expect(isReplyTargetReached(author, 'followers', actorId => actorId === author)).toBe(true);
		expect(isReplyTargetReached(author, 'followers', () => false)).toBe(false);
	});

	it('配送先指定時, 返信先が配送先に含まれる場合のみ配送済みとして扱う', () => {
		expect(isReplyTargetReached(author, [target('https://other.example/users/bob'), target(author)], () => false)).toBe(true);
		expect(isReplyTargetReached(author, [target('https://other.example/users/bob')], () => true)).toBe(false);
		expect(isReplyTargetReached(author, [], () => true)).toBe(false);
	});
});
