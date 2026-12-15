export type DownloadedMedia = { data: Uint8Array; mediaType: string | null };

// Fediverseの添付ファイル取得, 内部ネットワーク宛ては拒否
export interface FediverseMediaGateway {
	// maxBytes超過時は例外
	download(url: string, maxBytes: number): Promise<DownloadedMedia>;
}
