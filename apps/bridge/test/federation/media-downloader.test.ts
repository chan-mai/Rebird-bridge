import { createServer, get } from 'node:http';
import { UrlError } from '@fedify/fedify';
import { describe, expect, it } from 'vitest';
import { MediaDownloader, fetchPinned, toWebResponse } from '../../src/federation/media-downloader.ts';

import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

// 指定ステータスを返すローカルサーバの応答
async function receive(status: number): Promise<{ res: IncomingMessage; close: () => void }> {
	const server = createServer((_req, res) => {
		res.writeHead(status);
		res.end('body');
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	const res = await new Promise<IncomingMessage>((resolve, reject) => get(`http://127.0.0.1:${port}/`, resolve).on('error', reject));
	return { res, close: () => server.close() };
}

const publicUrl = 'https://93.184.215.14/media/a.png';

function fakeFetch(responses: Map<string, () => Response>): { fetch: typeof fetch; urls: string[] } {
	const urls: string[] = [];
	return {
		urls,
		fetch: async input => {
			const url = input instanceof Request ? input.url : String(input);
			urls.push(url);
			const response = responses.get(url);
			if (response === undefined) throw new Error(`Unexpected request to ${url}`);
			return response();
		},
	};
}

describe('toWebResponse', () => {
	it('FetchのResponseが受け付けないステータスを例外として扱い, 正常な応答を変換', async () => {
		const invalid = await receive(600);
		try {
			expect(() => toWebResponse(invalid.res, 'https://files.example/a')).toThrow('invalid HTTP status 600');
		} finally {
			invalid.res.destroy();
			invalid.close();
		}
		const ok = await receive(200);
		try {
			const response = toWebResponse(ok.res, 'https://files.example/a');
			expect(response.status).toBe(200);
			expect(await response.text()).toBe('body');
		} finally {
			ok.close();
		}
	});
});

describe('fetchPinned', () => {
	it('名前解決の結果が内部ネットワークのアドレスだけのホストへの接続を拒否', async () => {
		await expect(fetchPinned('https://localhost:9/a.png', { signal: AbortSignal.timeout(5000), headers: {} })).rejects.toThrow(
			'No public address for localhost',
		);
	});
});

describe('MediaDownloader', () => {
	it('本文と応答の形式を取得', async () => {
		const { fetch } = fakeFetch(
			new Map([[publicUrl, () => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } })]]),
		);

		await expect(new MediaDownloader('https://bridge.example', fetch).download(publicUrl, 10)).resolves.toEqual({
			data: new Uint8Array([1, 2]),
			mediaType: 'image/png',
		});
	});

	it('内部ネットワーク宛てのURLとリダイレクト先を要求前に拒否', async () => {
		const { fetch, urls } = fakeFetch(
			new Map([[publicUrl, () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } })]]),
		);
		const downloader = new MediaDownloader('https://bridge.example', fetch);

		await expect(downloader.download('https://10.0.0.1/a.png', 10)).rejects.toThrow(UrlError);
		await expect(downloader.download(publicUrl, 10)).rejects.toThrow(UrlError);
		expect(urls).toEqual([publicUrl]);
	});

	it('上限を超える応答を宣言サイズと受信サイズの両方で拒否', async () => {
		const declared = fakeFetch(new Map([[publicUrl, () => new Response('x', { headers: { 'content-length': '100' } })]]));
		const streamed = fakeFetch(new Map([[publicUrl, () => new Response(new Uint8Array(11))]]));

		await expect(new MediaDownloader('https://bridge.example', declared.fetch).download(publicUrl, 10)).rejects.toThrow(
			'exceeds the size limit of 10 bytes',
		);
		await expect(new MediaDownloader('https://bridge.example', streamed.fetch).download(publicUrl, 10)).rejects.toThrow(
			'exceeds the size limit of 10 bytes',
		);
	});

	it('失敗した応答を拒否', async () => {
		const { fetch } = fakeFetch(new Map([[publicUrl, () => new Response('', { status: 404 })]]));

		await expect(new MediaDownloader('https://bridge.example', fetch).download(publicUrl, 10)).rejects.toThrow('HTTP 404');
	});

	it('符号化なしの応答を要求, 復号が必要な応答を拒否', async () => {
		const requested: Record<string, string>[] = [];
		const respond = (encoding: string | null) => async (_url: string, init: { headers: Record<string, string> }) => {
			requested.push(init.headers);
			return new Response(new Uint8Array([1]), {
				headers: { 'content-type': 'image/jpeg', ...(encoding === null ? {} : { 'content-encoding': encoding }) },
			});
		};

		await expect(new MediaDownloader('https://bridge.example', respond('gzip')).download(publicUrl, 10)).rejects.toThrow(
			'unsupported content encoding gzip',
		);
		await expect(new MediaDownloader('https://bridge.example', respond('identity')).download(publicUrl, 10)).resolves.toMatchObject({
			data: new Uint8Array([1]),
		});
		await expect(new MediaDownloader('https://bridge.example', respond(null)).download(publicUrl, 10)).resolves.toMatchObject({
			data: new Uint8Array([1]),
		});
		expect(requested.map(headers => headers['accept-encoding'])).toEqual(['identity', 'identity', 'identity']);
	});
});
