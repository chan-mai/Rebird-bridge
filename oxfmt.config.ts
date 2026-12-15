import { defineOxfmtConfig } from '@chan-mai/oxc-config';

export default defineOxfmtConfig({
	features: {
		tailwindcss: { stylesheet: './apps/web/app/assets/css/main.css' },
	},
	overrides: {
		ignorePatterns: ['**/.nuxt/**', '**/.output/**', '**/dist/**', 'apps/bridge/drizzle/**', 'pnpm-lock.yaml'],
	},
});
