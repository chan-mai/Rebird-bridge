import { errorResponseSchema } from '@rebird/contracts';
import * as v from 'valibot';

const bffErrorSchema = v.object({ data: errorResponseSchema });
const authErrorSchema = v.object({ status: v.number() });

export function describeApiError(error: unknown): string {
	if (typeof error === 'object' && error !== null && 'data' in error) {
		const parsed = v.safeParse(bffErrorSchema, error.data);
		if (parsed.success) {
			return errorCodeMessages[parsed.output.data.error.code];
		}
	}
	return '管理サーバに接続できません';
}

export function describeAuthError(error: unknown): string {
	const parsed = v.safeParse(authErrorSchema, error);
	if (!parsed.success) return '管理サーバに接続できません';
	if (parsed.output.status === 429) return errorCodeMessages.too_many_requests;
	if (parsed.output.status === 401) return '認証に失敗しました';
	return '操作を完了できませんでした';
}
