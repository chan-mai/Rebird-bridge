import { describe, expect, it } from 'vitest';
import { extractGraphqlOperations, GraphqlOperationCatalog, isWebAppScriptUrl } from '../../../src/clients/twitter/operation-catalog.ts';

const scriptUrl = 'https://abs.twimg.com/responsive-web/client-web/main.abc123.js';

const source = `
(self.webpackChunk = self.webpackChunk || []).push([[1], {
	100: e => { e.exports = { queryId: "q1", operationName: "UserByScreenName", operationType: "query", metadata: { featureSwitches: ["a", "b"], fieldToggles: ["c"] } } },
	101: e => { e.exports = { "queryId": "q2", "operationName": "CreateTweet", "operationType": "mutation", "metadata": { "featureSwitches": [] } } },
	102: e => { e.exports = { queryId: "q3", operationName: "Subscription", operationType: "subscription", metadata: {} } },
	103: e => { e.exports = { queryId: "q4", operationName: "Dynamic", operationType: "query", metadata: { featureSwitches: [flag] } } },
	104: e => { e.exports = { queryId: someId, operationName: "NoQueryId", operationType: "query" } },
	105: e => { e.exports = { queryId: "q6", operationName: "FavoriteTweet", operationType: "mutation" } },
}]);
`;

describe('extractGraphqlOperations', () => {
	it('スクリプトを実行せず静的な操作定義だけを抽出', () => {
		const operations = extractGraphqlOperations(source);

		expect([...operations.keys()].toSorted()).toEqual(['CreateTweet', 'FavoriteTweet', 'UserByScreenName']);
		expect(operations.get('UserByScreenName')).toEqual({
			queryId: 'q1',
			operationName: 'UserByScreenName',
			operationType: 'query',
			metadata: { featureSwitches: ['a', 'b'], fieldToggles: ['c'] },
		});
		expect(operations.get('CreateTweet')).toEqual({
			queryId: 'q2',
			operationName: 'CreateTweet',
			operationType: 'mutation',
			metadata: { featureSwitches: [], fieldToggles: [] },
		});
		expect(operations.get('FavoriteTweet')?.metadata).toEqual({ featureSwitches: [], fieldToggles: [] });
	});

	it('操作定義を含まないスクリプトで空のMapを返却', () => {
		expect(extractGraphqlOperations('this is not parsed {').size).toBe(0);
	});
});

describe('isWebAppScriptUrl', () => {
	it.each([
		[scriptUrl, true],
		['http://abs.twimg.com/responsive-web/client-web/main.js', false],
		['https://evil.example/responsive-web/client-web/main.js', false],
		['https://abs.twimg.com/other/main.js', false],
		['https://abs.twimg.com/responsive-web/client-web/main.css', false],
		['not a url', false],
	])('%sのWebアプリスクリプトURL判定が%s', (url, expected) => {
		expect(isWebAppScriptUrl(url)).toBe(expected);
	});
});

describe('GraphqlOperationCatalog', () => {
	it('Webアプリのスクリプトだけを取得, 結果をキャッシュ', async () => {
		const fetched: string[] = [];
		const catalog = new GraphqlOperationCatalog(async url => {
			fetched.push(url);
			return source;
		});

		expect(await catalog.find(['https://evil.example/a.js', scriptUrl], 'CreateTweet')).toMatchObject({ queryId: 'q2' });
		expect(await catalog.find([scriptUrl], 'UserTweets')).toBeUndefined();
		expect(fetched).toEqual([scriptUrl]);
	});

	it('取得に失敗したスクリプトを次回呼び出しで再取得', async () => {
		let attempts = 0;
		const catalog = new GraphqlOperationCatalog(async () => {
			attempts++;
			if (attempts === 1) throw new Error('network');
			return source;
		});

		await expect(catalog.find([scriptUrl], 'CreateTweet')).rejects.toThrow('network');
		expect(await catalog.find([scriptUrl], 'CreateTweet')).toMatchObject({ queryId: 'q2' });
		expect(attempts).toBe(2);
	});
});
