import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { UrlError, getUserAgent, isValidPublicIPv4Address, isValidPublicIPv6Address, validatePublicUrl } from '@fedify/fedify';

import type { DownloadedMedia, FediverseMediaGateway } from '../services/fediverse-media-gateway.ts';
import type { LookupAddress } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';

const requestTimeout = Temporal.Duration.from({ seconds: 60 });
const maxRedirects = 5;
const nullBodyStatuses = new Set([204, 205, 304]);

export type MediaFetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

export class MediaDownloader implements FediverseMediaGateway {
	readonly #fetch: MediaFetch;
	readonly #userAgent: string;

	constructor(origin: string, fetchImpl: MediaFetch = fetchPinned) {
		this.#fetch = fetchImpl;
		this.#userAgent = getUserAgent({ software: 'RebirdBridge', url: origin });
	}

	async download(url: string, maxBytes: number): Promise<DownloadedMedia> {
		const signal = AbortSignal.timeout(requestTimeout.total('milliseconds'));
		let target = url;
		for (let redirects = 0; ; redirects++) {
			// リダイレクト先含め公開アドレスのみ
			await validatePublicUrl(target);
			// fetchPinnedはContent-Encoding未復号
			const response = await this.#fetch(target, { signal, headers: { 'user-agent': this.#userAgent, 'accept-encoding': 'identity' } });
			const location = response.headers.get('location');
			if (response.status >= 300 && response.status < 400 && location !== null) {
				await response.body?.cancel();
				if (redirects >= maxRedirects) throw new Error(`Too many redirects while downloading ${url}`);
				target = new URL(location, target).href;
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`Downloading ${url} failed with HTTP ${response.status}`);
			}
			const encoding = response.headers.get('content-encoding')?.trim().toLowerCase() ?? '';
			if (encoding !== '' && encoding !== 'identity') {
				await response.body?.cancel();
				throw new Error(`Downloading ${url} returned an unsupported content encoding ${encoding}`);
			}
			return { data: await readLimited(response, maxBytes, url), mediaType: response.headers.get('content-type') };
		}
	}
}

// 名前解決した公開アドレスへ接続を固定, リダイレクトは追従しない
export function fetchPinned(url: string, init: { signal: AbortSignal; headers: Record<string, string> }): Promise<Response> {
	return new Promise((resolve, reject) => {
		const req = request(url, { method: 'GET', headers: init.headers, signal: init.signal, lookup: publicLookup }, res => {
			// executor外の例外, 未捕捉時はプロセス停止
			try {
				resolve(toWebResponse(res, url));
			} catch (error) {
				res.destroy();
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
		req.on('error', reject);
		req.end();
	});
}

// FetchのResponseが受け付けないステータスは例外
export function toWebResponse(res: IncomingMessage, url: string): Response {
	const status = res.statusCode;
	if (status === undefined || status < 200 || status > 599) {
		throw new Error(`Downloading ${url} failed with an invalid HTTP status ${status ?? 'unknown'}`);
	}
	const headers = new Headers();
	for (const [name, value] of Object.entries(res.headers)) {
		if (value === undefined) continue;
		for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
	}
	if (nullBodyStatuses.has(status)) {
		res.resume();
		return new Response(null, { status, headers });
	}
	return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers });
}

// プライベートアドレスを除外した名前解決
const publicLookup: LookupFunction = (hostname, options, callback) => {
	lookup(hostname, { all: true, family: options.family ?? 0 })
		.then(results => {
			const addresses: LookupAddress[] = results.filter(result =>
				result.family === 6 ? isValidPublicIPv6Address(result.address) : isValidPublicIPv4Address(result.address),
			);
			const [first] = addresses;
			if (first === undefined) {
				callback(new UrlError(`No public address for ${hostname}`), '', 4);
			} else if (options.all === true) {
				callback(null, addresses);
			} else {
				callback(null, first.address, first.family);
			}
		})
		.catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), '', 4));
};

async function readLimited(response: Response, maxBytes: number, url: string): Promise<Uint8Array> {
	const declared = Number(response.headers.get('content-length') ?? Number.NaN);
	if (declared > maxBytes) {
		await response.body?.cancel();
		throw new Error(`${url} exceeds the size limit of ${maxBytes} bytes`);
	}
	if (response.body === null) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of response.body) {
		total += chunk.byteLength;
		if (total > maxBytes) {
			await response.body.cancel().catch(() => undefined);
			throw new Error(`${url} exceeds the size limit of ${maxBytes} bytes`);
		}
		chunks.push(chunk);
	}
	const data = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return data;
}
