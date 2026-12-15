import * as v from 'valibot';

const portSchema = v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(65535));

const listenSchema = v.object({
	hostname: v.pipe(v.string(), v.minLength(1)),
	port: portSchema,
});

const originSchema = v.pipe(
	v.string(),
	v.url(),
	v.check(value => {
		const url = new URL(value);
		return (url.protocol === 'https:' || url.protocol === 'http:') && url.pathname === '/' && url.search === '' && url.hash === '';
	}, 'Expected an origin such as https://bridge.example.com'),
	v.transform(value => new URL(value).origin),
);

const secondsSchema = (min: number, max: number) => v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(min), v.maxValue(max));

const envSchema = v.object({
	REBIRD_PUBLIC_ORIGIN: originSchema,
	REBIRD_WEB_ORIGIN: v.optional(originSchema, 'http://localhost:3000'),
	REBIRD_AUTH_SECRET: v.pipe(v.string(), v.minLength(32, 'Expected at least 32 characters')),
	REBIRD_PUBLIC_HOSTNAME: v.optional(v.string(), '127.0.0.1'),
	REBIRD_PUBLIC_PORT: v.optional(v.string(), '8080'),
	REBIRD_INTERNAL_HOSTNAME: v.optional(v.string(), '127.0.0.1'),
	REBIRD_INTERNAL_PORT: v.optional(v.string(), '8081'),
	REBIRD_INTERNAL_ALLOWED_HOSTS: v.optional(v.string(), 'localhost,127.0.0.1,[::1]'),
	REBIRD_DATA_DIR: v.optional(v.pipe(v.string(), v.minLength(1)), './data'),
	REBIRD_TWITTER_POLL_INTERVAL_SECONDS: v.optional(secondsSchema(60, 86_400), '60'),
	REBIRD_TWITTER_BROWSER_HEADLESS: v.optional(v.picklist(['true', 'false']), 'false'),
	REBIRD_TWITTER_BROWSER_IDLE_SECONDS: v.optional(secondsSchema(60, 86_400), '900'),
});

export type Config = {
	publicOrigin: string;
	webOrigin: string;
	authSecret: string;
	publicListen: v.InferOutput<typeof listenSchema>;
	internalListen: v.InferOutput<typeof listenSchema>;
	internalAllowedHosts: string[];
	dataDir: string;
	twitter: {
		pollInterval: Temporal.Duration;
		browserHeadless: boolean;
		browserIdleTimeout: Temporal.Duration;
	};
};

export function loadConfig(env: Record<string, string | undefined>): Config {
	const result = v.safeParse(envSchema, env);
	if (!result.success) {
		const details = result.issues.map(issue => `${v.getDotPath(issue) ?? '(root)'}: ${issue.message}`).join('; ');
		throw new Error(`Invalid environment variables: ${details}`);
	}
	const parsed = result.output;
	return {
		publicOrigin: parsed.REBIRD_PUBLIC_ORIGIN,
		webOrigin: parsed.REBIRD_WEB_ORIGIN,
		authSecret: parsed.REBIRD_AUTH_SECRET,
		publicListen: v.parse(listenSchema, { hostname: parsed.REBIRD_PUBLIC_HOSTNAME, port: parsed.REBIRD_PUBLIC_PORT }),
		internalListen: v.parse(listenSchema, { hostname: parsed.REBIRD_INTERNAL_HOSTNAME, port: parsed.REBIRD_INTERNAL_PORT }),
		internalAllowedHosts: parsed.REBIRD_INTERNAL_ALLOWED_HOSTS.split(',')
			.map(host => host.trim().toLowerCase())
			.filter(host => host.length > 0),
		dataDir: parsed.REBIRD_DATA_DIR,
		twitter: {
			pollInterval: Temporal.Duration.from({ seconds: parsed.REBIRD_TWITTER_POLL_INTERVAL_SECONDS }),
			browserHeadless: parsed.REBIRD_TWITTER_BROWSER_HEADLESS === 'true',
			browserIdleTimeout: Temporal.Duration.from({ seconds: parsed.REBIRD_TWITTER_BROWSER_IDLE_SECONDS }),
		},
	};
}
