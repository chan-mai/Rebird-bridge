import { parse } from 'acorn';

import type { GraphQLRequest } from './web-app-client.ts';
import type { ArrayExpression, Expression, ObjectExpression, Property, SpreadElement } from 'acorn';

export type GraphqlOperationName =
	| 'UserByScreenName'
	| 'UserTweets'
	| 'TweetDetail'
	| 'Favoriters'
	| 'Retweeters'
	| 'CreateTweet'
	| 'DeleteTweet'
	| 'FavoriteTweet'
	| 'UnfavoriteTweet'
	| 'CreateRetweet'
	| 'DeleteRetweet';

type ScriptFetcher = (url: string) => Promise<string>;

// Webアプリのバンドルから抽出, コード実行なし
export class GraphqlOperationCatalog {
	readonly #fetchScript: ScriptFetcher;
	// ハッシュ付きファイル名, 内容不変
	readonly #scripts = new Map<string, Promise<ReadonlyMap<string, GraphQLRequest>>>();

	constructor(fetchScript: ScriptFetcher) {
		this.#fetchScript = fetchScript;
	}

	async find(scriptUrls: readonly string[], name: GraphqlOperationName): Promise<GraphQLRequest | undefined> {
		for (const url of scriptUrls.filter(isWebAppScriptUrl)) {
			const operation = (await this.#load(url)).get(name);
			if (operation !== undefined) return operation;
		}
		return undefined;
	}

	#load(url: string): Promise<ReadonlyMap<string, GraphQLRequest>> {
		let loaded = this.#scripts.get(url);
		if (loaded === undefined) {
			loaded = this.#fetchScript(url).then(extractGraphqlOperations);
			this.#scripts.set(url, loaded);
			// 取得失敗時は次回再取得
			loaded.catch(() => this.#scripts.delete(url));
		}
		return loaded;
	}
}

export function isWebAppScriptUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return (
		url.protocol === 'https:' &&
		url.hostname === 'abs.twimg.com' &&
		url.pathname.startsWith('/responsive-web/') &&
		url.pathname.endsWith('.js')
	);
}

export function extractGraphqlOperations(source: string): ReadonlyMap<string, GraphQLRequest> {
	const operations = new Map<string, GraphQLRequest>();
	if (!source.includes('operationName')) return operations;
	const program = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
	// 深い入れ子でのスタック溢れ防止
	const stack: object[] = [program];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (isObjectExpression(node)) {
			const operation = toOperation(node);
			if (operation !== undefined) {
				operations.set(operation.operationName, operation);
				continue;
			}
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isAstNode(item)) stack.push(item);
				}
			} else if (isAstNode(value)) {
				stack.push(value);
			}
		}
	}
	return operations;
}

function toOperation(node: ObjectExpression): GraphQLRequest | undefined {
	const properties = propertyMap(node);
	const queryId = stringValue(properties.get('queryId'));
	const operationName = stringValue(properties.get('operationName'));
	const operationType = stringValue(properties.get('operationType'));
	const metadata = properties.get('metadata');
	if (queryId === undefined || operationName === undefined || (operationType !== 'query' && operationType !== 'mutation')) {
		return undefined;
	}
	const metadataProperties = metadata !== undefined && isObjectExpression(metadata) ? propertyMap(metadata) : new Map<string, Expression>();
	const featureSwitches = stringArray(metadataProperties.get('featureSwitches'));
	const fieldToggles = stringArray(metadataProperties.get('fieldToggles'));
	if (featureSwitches === undefined || fieldToggles === undefined) return undefined;
	return { queryId, operationName, operationType, metadata: { featureSwitches, fieldToggles } };
}

function propertyMap(node: ObjectExpression): Map<string, Expression> {
	const map = new Map<string, Expression>();
	for (const property of node.properties) {
		if (!isProperty(property) || property.computed) continue;
		const key = property.key.type === 'Identifier' ? property.key.name : property.key.type === 'Literal' ? property.key.value : undefined;
		if (typeof key === 'string') map.set(key, property.value);
	}
	return map;
}

function stringValue(node: Expression | undefined): string | undefined {
	return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

function stringArray(node: Expression | undefined): string[] | undefined {
	if (node === undefined) return [];
	if (!isArrayExpression(node)) return undefined;
	const values: string[] = [];
	for (const element of node.elements) {
		if (element === null || element.type === 'SpreadElement') return undefined;
		const value = stringValue(element);
		if (value === undefined) return undefined;
		values.push(value);
	}
	return values;
}

function isAstNode(value: unknown): value is object {
	return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}

function isObjectExpression(node: object): node is ObjectExpression {
	return 'type' in node && node.type === 'ObjectExpression';
}

function isArrayExpression(node: Expression): node is ArrayExpression {
	return node.type === 'ArrayExpression';
}

function isProperty(node: Property | SpreadElement): node is Property {
	return node.type === 'Property';
}
