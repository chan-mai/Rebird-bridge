import type { MirroredMedia } from '../entities/mirrored-post.ts';

// Mastodonのリモート動画上限内に収まる720p相当
const maxVideoBitrate = 2_500_000;
const imageMediaTypes = new Map([
	['jpg', 'image/jpeg'],
	['jpeg', 'image/jpeg'],
	['png', 'image/png'],
	['webp', 'image/webp'],
	['gif', 'image/gif'],
]);

export type VideoVariant = { url: string; mediaType: string; bitrate: number | null };

// 長辺2048pxの縮小版
export function toImageMedia(value: string, size: Size, description: string | null): MirroredMedia | undefined {
	const url = URL.parse(value);
	if (url === null || url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com') return undefined;
	const extension = /\.([A-Za-z]+)$/.exec(url.pathname)?.[1]?.toLowerCase() ?? url.searchParams.get('format')?.toLowerCase();
	const mediaType = imageMediaTypes.get(extension ?? 'jpg');
	if (mediaType === undefined) return undefined;
	// 検証済みのURLの複製, スラッシュ2個で始まるパスでのホスト変更防止
	const resized = new URL(url.href);
	resized.search = '';
	resized.hash = '';
	resized.username = '';
	resized.password = '';
	if (!/\.[A-Za-z]+$/.test(url.pathname)) resized.searchParams.set('format', extension ?? 'jpg');
	resized.searchParams.set('name', 'large');
	return { type: 'image', url: resized.href, mediaType, ...size, description: emptyToNull(description) };
}

export function toVideoMedia(
	type: 'video' | 'gif',
	variants: readonly VideoVariant[],
	size: Size,
	description: string | null,
): MirroredMedia | undefined {
	const candidates = variants
		.filter(variant => variant.mediaType === 'video/mp4' && isTwimgVideoUrl(variant.url))
		.toSorted((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
	const picked = candidates.find(variant => (variant.bitrate ?? 0) <= maxVideoBitrate) ?? candidates.at(-1);
	if (picked === undefined) return undefined;
	return { type, url: picked.url, mediaType: 'video/mp4', ...size, description: emptyToNull(description) };
}

type Size = { width: number | null; height: number | null };

function isTwimgVideoUrl(value: string): boolean {
	const url = URL.parse(value);
	return url !== null && url.protocol === 'https:' && url.hostname === 'video.twimg.com';
}

function emptyToNull(value: string | null): string | null {
	return value === null || value.trim() === '' ? null : value;
}
