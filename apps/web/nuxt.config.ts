import tailwindcss from '@tailwindcss/vite';

// PasskeysのオリジンとしてBridgeと共通
const webOrigin = new URL(process.env.REBIRD_WEB_ORIGIN ?? 'http://localhost:3000');

export default defineNuxtConfig({
	compatibilityDate: '2026-12-01',
	ssr: false,
	modules: ['@vizejs/nuxt', '@nuxt/icon', '@nuxt/fonts'],
	vize: {
		lint: false,
	},
	icon: {
		serverBundle: { collections: ['lucide'] },
		clientBundle: { scan: true },
		provider: 'server',
		fallbackToApi: false,
	},
	fonts: {
		// ビルド時の外部取得なし
		npm: { remote: false },
		families: [
			{
				name: 'Zen Kaku Gothic New',
				provider: 'npm',
				weights: [400, 500, 700],
				subsets: ['japanese', 'cyrillic', 'latin-ext', 'latin'],
			},
		],
	},
	css: ['~/assets/css/main.css'],
	vite: {
		plugins: [tailwindcss()],
	},
	devServer: {
		host: '127.0.0.1',
		port: Number(webOrigin.port || 3000),
	},
	runtimeConfig: {
		bridgeInternalUrl: 'http://127.0.0.1:8081',
		allowedHosts: 'localhost,127.0.0.1,[::1]',
	},
	app: {
		head: {
			htmlAttrs: { lang: 'ja' },
			title: 'Rebird Bridge',
			meta: [{ name: 'robots', content: 'noindex' }],
		},
	},
	typescript: {
		strict: true,
	},
});
