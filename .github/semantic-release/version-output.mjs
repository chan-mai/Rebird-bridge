import { appendFile } from 'node:fs/promises';

// 確定した次バージョンをステップ出力へ記録, EXPECTED_VERSIONとの不一致時は公開前に中断
export async function verifyRelease(_pluginConfig, { nextRelease }) {
	const expected = process.env.EXPECTED_VERSION;
	if (expected !== undefined && expected !== nextRelease.version) {
		throw new Error(`Next release version ${nextRelease.version} does not match the built version ${expected}`);
	}
	if (process.env.GITHUB_OUTPUT !== undefined) {
		await appendFile(process.env.GITHUB_OUTPUT, `version=${nextRelease.version}\n`);
	}
}
