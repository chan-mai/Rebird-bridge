// 派生ブラウザ優先, UAに上位ブラウザ名も含有
const browsers: readonly (readonly [RegExp, string])[] = [
	[/\bEdg(?:A|iOS)?\//, 'Edge'],
	[/\bOPR\/|\bOpera\b/, 'Opera'],
	[/\bSamsungBrowser\//, 'Samsung Internet'],
	[/\bFirefox\/|\bFxiOS\//, 'Firefox'],
	[/\bChrome\/|\bCriOS\//, 'Chrome'],
	[/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];

const operatingSystems: readonly (readonly [RegExp, string])[] = [
	[/\biPhone\b/, 'iOS'],
	[/\biPad\b/, 'iPadOS'],
	[/\bAndroid\b/, 'Android'],
	[/\bCrOS\b/, 'ChromeOS'],
	[/\bWindows\b/, 'Windows'],
	[/\bMacintosh\b/, 'macOS'],
	[/\bLinux\b/, 'Linux'],
];

function match(userAgent: string, patterns: readonly (readonly [RegExp, string])[]): string | undefined {
	return patterns.find(([pattern]) => pattern.test(userAgent))?.[1];
}

export function describePasskeyDevice(userAgent: string | null): string | undefined {
	if (userAgent === null) return undefined;
	const browser = match(userAgent, browsers);
	const os = match(userAgent, operatingSystems);
	if (browser !== undefined && os !== undefined) return `${browser} (${os})`;
	return browser ?? os;
}
