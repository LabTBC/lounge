import assert from "node:assert/strict";
import { markdownHtml } from "../../apps/cloudflare/markdown";

// Headings map to h2-h5 so the task title keeps its h1.
assert.equal(markdownHtml("# Title"), "<h2>Title</h2>");
assert.equal(markdownHtml("## Sub"), "<h3>Sub</h3>");
assert.equal(markdownHtml("### Deep"), "<h4>Deep</h4>");
assert.equal(markdownHtml("#### Deeper"), "<h5>Deeper</h5>");
assert.equal(markdownHtml("##### Deepest"), "<h5>Deepest</h5>");
assert.equal(markdownHtml("###### Deepest"), "<h5>Deepest</h5>");
assert.equal(markdownHtml("#NoSpace"), "<p>#NoSpace</p>");

// Lists group consecutive item lines.
assert.equal(markdownHtml("- one\n- two"), "<ul><li>one</li><li>two</li></ul>");
assert.equal(markdownHtml("* one\n+ two"), "<ul><li>one</li><li>two</li></ul>");
assert.equal(markdownHtml("1. one\n2) two"), "<ol><li>one</li><li>two</li></ol>");
assert.equal(markdownHtml("- one\nplain"), "<ul><li>one</li></ul><p>plain</p>");

// Paragraphs: blank lines split, single newlines keep their break.
assert.equal(markdownHtml("first\nsecond"), "<p>first<br>second</p>");
assert.equal(markdownHtml("a\n\nb"), "<p>a</p><p>b</p>");

// Links: http(s) opens a new tab with noopener; mailto and relative stay in-tab.
assert.equal(markdownHtml("[Board](https://example.com)"),
  '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer">Board</a></p>');
assert.equal(markdownHtml("[Insecure](http://example.com/x)"),
  '<p><a href="http://example.com/x" target="_blank" rel="noopener noreferrer">Insecure</a></p>');
assert.equal(markdownHtml("[Room](/rooms/demo)"), '<p><a href="/rooms/demo">Room</a></p>');
assert.equal(markdownHtml("[Mail](mailto:a@b.c)"), '<p><a href="mailto:a@b.c">Mail</a></p>');
assert.equal(markdownHtml("[Query](https://e.com/?a=1&b=2)"),
  '<p><a href="https://e.com/?a=1&#38;b=2" target="_blank" rel="noopener noreferrer">Query</a></p>');

// Images are safe, clickable previews. They use the same URL allowlist as links,
// except mailto is not meaningful for an image source.
assert.equal(markdownHtml("![Release diagram](https://e.com/diagram.png)"),
  '<p><a class="markdown-image-link" href="https://e.com/diagram.png" target="_blank" rel="noopener noreferrer" aria-label="Open image: Release diagram"><img class="markdown-image" src="https://e.com/diagram.png" alt="Release diagram" loading="lazy" decoding="async"></a></p>');
assert.equal(markdownHtml("![](/images/diagram.png)"),
  '<p><a class="markdown-image-link" href="/images/diagram.png" target="_blank" rel="noopener noreferrer" aria-label="Open image"><img class="markdown-image" src="/images/diagram.png" alt="" loading="lazy" decoding="async"></a></p>');
assert.equal(markdownHtml("`![diagram](https://e.com/diagram.png)`"),
  '<p><code>![diagram](https://e.com/diagram.png)</code></p>');

// Unsafe schemes never become links or image sources, even with a trailing fragment.
assert.equal(markdownHtml("[bad](javascript:alert(1))"), "<p>bad)</p>");
assert.doesNotMatch(markdownHtml("[bad](javascript:alert(1))"), /<a /);
assert.equal(markdownHtml("[bad](data:text/html,x)"), "<p>bad</p>");
assert.equal(markdownHtml("[bad](vbscript:x)"), "<p>bad</p>");
assert.equal(markdownHtml("![bad](javascript:alert(1))"), "<p>bad)</p>");
assert.equal(markdownHtml("![bad](data:image/svg+xml,x)"), "<p>bad</p>");
assert.doesNotMatch(markdownHtml("![bad](javascript:alert(1))"), /<img/);
assert.doesNotMatch(markdownHtml("[bad](/\\evil.example)"), /<a /);
assert.doesNotMatch(markdownHtml("![bad](/\\evil.example)"), /<img/);
assert.doesNotMatch(markdownHtml("[bad](//evil.example)"), /<a /);
assert.doesNotMatch(markdownHtml("![bad](//evil.example)"), /<img/);

// Raw HTML and attributes are always escaped.
assert.equal(markdownHtml("<script>alert(1)</script>"), "<p>&#60;script&#62;alert(1)&#60;/script&#62;</p>");
assert.equal(markdownHtml('[x](https://e.com "onmouseover")'), '<p>[x](https://e.com &#34;onmouseover&#34;)</p>');
assert.doesNotMatch(markdownHtml('<img src=x onerror="alert(1)">'), /<img/);

// Inline emphasis and code.
assert.equal(markdownHtml("go **now**"), "<p>go <strong>now</strong></p>");
assert.equal(markdownHtml("run `bun test`"), "<p>run <code>bun test</code></p>");
assert.equal(markdownHtml("`**not bold** [x](https://e.com)`"), "<p><code>**not bold** [x](https://e.com)</code></p>");

// Markdown inside blocks.
assert.equal(markdownHtml("## Plan\n- [x](https://e.com)"),
  '<h3>Plan</h3><ul><li><a href="https://e.com" target="_blank" rel="noopener noreferrer">x</a></li></ul>');

// Fenced code blocks preserve spacing and escape content.
assert.equal(markdownHtml("```text\nkeep  spaces\n```"), "<pre><code>keep  spaces</code></pre>");
assert.equal(markdownHtml("```\n<script>x</script>\n```"), "<pre><code>&#60;script&#62;x&#60;/script&#62;</code></pre>");

// GFM pipe tables with header separator; pipes inside paragraphs stay text.
assert.equal(markdownHtml("| a | b |\n|---|---|\n| 1 | **2** |"),
  "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><strong>2</strong></td></tr></tbody></table>");
assert.equal(markdownHtml("| a | b |\n| :-- | --: |\n| x | [y](https://e.com) |"),
  '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>x</td><td><a href="https://e.com" target="_blank" rel="noopener noreferrer">y</a></td></tr></tbody></table>');
assert.equal(markdownHtml("| not | a | table |"), "<p>| not | a | table |</p>");

// Empty input renders nothing so callers can fall back to their empty state.
assert.equal(markdownHtml(""), "");
assert.equal(markdownHtml("  \n  "), "");

console.log("Markdown renderer passed: headings, lists, paragraphs, safe links and images, escaping, and inline styles.");
