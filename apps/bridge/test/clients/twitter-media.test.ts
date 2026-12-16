import { describe, expect, it } from 'vitest';
import { toImageMedia, toVideoMedia } from '../../src/clients/twitter-media.ts';

const size = { width: 1, height: 1 };

describe('toImageMedia', () => {
	it('pbs.twimg.comの画像をlargeサイズのURLへ変換', () => {
		expect(toImageMedia('https://pbs.twimg.com/media/a.jpg?name=orig', size, '')).toEqual({
			type: 'image',
			url: 'https://pbs.twimg.com/media/a.jpg?name=large',
			mediaType: 'image/jpeg',
			width: 1,
			height: 1,
			description: null,
		});
		expect(toImageMedia('https://pbs.twimg.com/media/b?format=png&name=small', size, 'alt')?.url).toBe(
			'https://pbs.twimg.com/media/b?format=png&name=large',
		);
	});

	it('スラッシュ2個で始まるパスでもホストを変えない', () => {
		const media = toImageMedia('https://pbs.twimg.com//evil.example/a.jpg', size, null);

		expect(new URL(media?.url ?? '').hostname).toBe('pbs.twimg.com');
	});

	it('pbs.twimg.com以外の画像と非対応の形式を除外', () => {
		expect(toImageMedia('https://evil.example/media/a.jpg', size, null)).toBeUndefined();
		expect(toImageMedia('https://pbs.twimg.com/media/a.svg', size, null)).toBeUndefined();
	});
});

describe('toVideoMedia', () => {
	it('video.twimg.comのMP4のうち2.5Mbps以下で最も高いビットレートを選択', () => {
		const media = toVideoMedia(
			'video',
			[
				{ url: 'https://video.twimg.com/a.m3u8', mediaType: 'application/x-mpegURL', bitrate: null },
				{ url: 'https://video.twimg.com/high.mp4', mediaType: 'video/mp4', bitrate: 10_000_000 },
				{ url: 'https://video.twimg.com/mid.mp4', mediaType: 'video/mp4', bitrate: 2_000_000 },
				{ url: 'https://evil.example/low.mp4', mediaType: 'video/mp4', bitrate: 100_000 },
			],
			size,
			null,
		);

		expect(media?.url).toBe('https://video.twimg.com/mid.mp4');
	});
});
