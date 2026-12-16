import { describe, expect, it } from 'vitest';
import { htmlToText, removeQuoteInline, textToHtml } from '../../src/federation/note-content.ts';

describe('htmlToText', () => {
	it('MastodonのHTMLから段落, 改行, 省略表示されたURLを復元', () => {
		const html =
			'<p>Hello &amp; welcome<br />line two</p><p>Link: <a href="https://example.com/very/long/path" rel="nofollow noopener" target="_blank">' +
			'<span class="invisible">https://</span><span class="ellipsis">example.com/very/lo</span><span class="invisible">ng/path</span></a> &#x1F426;</p>';

		expect(htmlToText(html)).toBe('Hello & welcome\nline two\n\nLink: https://example.com/very/long/path 🐦');
	});
});

describe('removeQuoteInline', () => {
	it('MastodonとMisskeyの引用先表示を除去, 他の要素を維持', () => {
		const mastodon = '<p>body</p><p class="quote-inline">RE: <a href="https://a.example/1">https://a.example/1</a></p>';
		const misskey = '<p>body<span class="quote-inline"><br><br>RE: <a href="https://b.example/1">https://b.example/1</a></span></p>';

		expect(htmlToText(removeQuoteInline(mastodon))).toBe('body');
		expect(htmlToText(removeQuoteInline(misskey))).toBe('body');
		expect(removeQuoteInline('<p class="inline">keep</p>')).toBe('<p class="inline">keep</p>');
	});
});

describe('textToHtml', () => {
	it('HTMLを含む本文をエスケープ, URLだけをリンク化', () => {
		const html = textToHtml('<script>alert(1)</script>\nsee https://example.com/?a=1&b="2"');

		expect(html).toBe(
			'<p>&lt;script&gt;alert(1)&lt;/script&gt;<br>see <a href="https://example.com/?a=1&amp;b=" rel="nofollow noopener noreferrer" target="_blank">https://example.com/?a=1&amp;b=</a>&quot;2&quot;</p>',
		);
	});
});
