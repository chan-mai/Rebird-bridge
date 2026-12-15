const namedEntities: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
};

export function htmlToText(html: string): string {
	const withBreaks = html
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
		.replace(/<\/?p[^>]*>/gi, '');
	const withoutTags = withBreaks.replace(/<[^>]*>/g, '');
	return decodeEntities(withoutTags).trim();
}

// FEP-e232の引用先表示, 入れ子なしが前提
const quoteInlinePattern = /<(p|span)\b[^>]*\bclass="[^"]*\bquote-inline\b[^"]*"[^>]*>[\s\S]*?<\/\1>/gi;

export function removeQuoteInline(html: string): string {
	return html.replace(quoteInlinePattern, '');
}

const urlPattern = /https?:\/\/[^\s<>"']+/g;

export function textToHtml(text: string): string {
	return text
		.split(/\n{2,}/)
		.map(paragraph => `<p>${paragraph.split('\n').map(linkify).join('<br>')}</p>`)
		.join('');
}

function linkify(line: string): string {
	let html = '';
	let lastIndex = 0;
	for (const match of line.matchAll(urlPattern)) {
		html += escapeHtml(line.slice(lastIndex, match.index));
		const url = escapeHtml(match[0]);
		html += `<a href="${url}" rel="nofollow noopener noreferrer" target="_blank">${url}</a>`;
		lastIndex = match.index + match[0].length;
	}
	return html + escapeHtml(line.slice(lastIndex));
}

export function mentionHtml(actorId: string, handle: string): string {
	return `<span class="h-card"><a href="${escapeHtml(actorId)}" class="u-url mention">${escapeHtml(handle)}</a></span>`;
}

export function escapeHtml(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, body: string) => {
		if (body.startsWith('#')) {
			const codePoint = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
		}
		return namedEntities[body.toLowerCase()] ?? entity;
	});
}
