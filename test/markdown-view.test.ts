import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentHtml, documentMarkdown } from '../web/markdown-view.js';

const link = (href: string): string => `<a href="${href}" target="_blank" rel="noopener noreferrer">`;

test('headings, paragraphs, emphasis and inline code are formatted without their symbols', () => {
  assert.equal(documentHtml('# One\n\n###### Six ##\n\n## C#'), '<h1>One</h1><h6>Six</h6><h2>C#</h2>');
  assert.equal(documentHtml('**b** *i* _j_ __k__ `c*d`\nnext'), '<p><strong>b</strong> <em>i</em> <em>j</em> <strong>k</strong> <code>c*d</code>\nnext</p>');
  assert.equal(documentHtml('***both***'), '<p><em><strong>both</strong></em></p>');
});

test('unmatched markers and unsupported syntax stay as text', () => {
  for (const text of ['a * b', '**open', 'some_file_name', '~~text~~', '`open', '[ref][1]']) assert.equal(documentHtml(text), `<p>${text}</p>`);
  assert.equal(documentHtml('Title\n==='), '<p class="md-literal">Title\n===</p>');
  assert.equal(documentHtml('---'), '<p class="md-literal">---</p>');
  assert.equal(documentHtml('    indented\n    code'), '<p class="md-literal">    indented\n    code</p>');
});

test('front matter and fenced code are literal, and an unclosed one loses nothing', () => {
  assert.equal(documentHtml('---\nname: a\n---\n# Body'), '<pre><code>name: a</code></pre><h1>Body</h1>');
  assert.equal(documentHtml('```js\n**x** <b>\n```'), '<pre><code data-lang="js">**x** &lt;b&gt;</code></pre>');
  assert.equal(documentHtml('```"><script>\nx'), '<pre><code>```&quot;&gt;&lt;script&gt;\nx</code></pre>');
  assert.match(documentHtml('---\nname: a'), /name: a/);
});

test('bulleted, numbered, nested and task lists', () => {
  assert.equal(documentHtml('- a\n  - b\n- c'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
  assert.equal(documentHtml('1. a\n   - b\n2. c'), '<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
  assert.equal(documentHtml('3. a'), '<ol start="3"><li>a</li></ol>');
  assert.equal(
    documentHtml('- [ ] todo\n- [x] done'),
    '<ul><li class="md-task"><input type="checkbox" disabled> todo</li><li class="md-task"><input type="checkbox" disabled checked> done</li></ul>',
  );
});

test('tables keep every cell of uneven rows, and block quotes hold blocks', () => {
  assert.equal(
    documentHtml('| a | b |\n|---|:-:|\n| 1 |\n| 2 | 3 | 4 |'),
    '<div class="md-table"><table><thead><tr><th>a</th><th>b</th><th></th></tr></thead><tbody><tr><td>1</td><td></td></tr><tr><td>2</td><td>3</td><td>4</td></tr></tbody></table></div>',
  );
  assert.equal(documentHtml('> # T\n> - a'), '<blockquote><h1>T</h1><ul><li>a</li></ul></blockquote>');
});

test('raw HTML is text', () => {
  assert.equal(documentHtml('<script>alert(1)</script>'), '<p class="md-literal">&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  for (const source of ['# <img src=x onerror=y>', '| <b> |\n|---|\n| <i> |', '- [<u>](https://x)', '![<s>](https://x/y.png)']) {
    assert.doesNotMatch(documentHtml(source), /<(script|img src=x|b>|i>|u>|s>)/, source);
  }
});

test('only http, https and mailto links are clickable', () => {
  for (const url of ['http://a.test', 'HTTPS://a.test/(x)', 'mailto:a@b.test']) assert.equal(documentHtml(`[t](${url})`), `<p>${link(url)}t</a></p>`);
  for (const url of ['JavaScript:alert(1)', 'data:text/html,x', 'docs/a.md', '//host/x', '#top']) assert.equal(documentHtml(`[t](${url})`), '<p>t</p>', url);
  assert.equal(documentHtml('[t](https://a.test/"onclick="x)'), `<p>${link('https://a.test/&quot;onclick=&quot;x')}t</a></p>`);
});

test('only https images load; the others show their alt text', () => {
  assert.equal(documentHtml('![a "b"](HTTPS://x.test/i.png)'), '<p><img src="HTTPS://x.test/i.png" alt="a &quot;b&quot;" loading="lazy" referrerpolicy="no-referrer"></p>');
  for (const url of ['http://x.test/i.png', 'data:image/png;base64,AA', '//host/x.png', 'i.png']) assert.equal(documentHtml(`![alt](${url})`), '<p>alt</p>', url);
});

test('the Markdown of a document holds no HTML, and no link or image that is not allowed', () => {
  const out = documentMarkdown('<script>x</script>\n\ntext <b> [bad](javascript:x) ![img](http://x) [ok](https://a.test)\u001b[2J');
  assert.match(out, /^```\n<script>x<\/script>\n```/);
  assert.ok(out.includes('text \\<b\\> bad img [ok](https://a.test)'), out);
  assert.doesNotMatch(out, /javascript|http:\/\/x|\u001b/);
});

test('large and unusual files are parsed quickly and without a stack overflow', () => {
  const inputs = ['*a '.repeat(300_000), '*a **b _c '.repeat(90_000), 'a* '.repeat(300_000), '['.repeat(1_000_000), '[](('.repeat(250_000), '>'.repeat(1_000_000), '`a``'.repeat(250_000), ' '.repeat(1_000_000), `# a${' '.repeat(999_000)}b`, `- a\n${'\n'.repeat(999_000)}b`, Array.from({ length: 1400 }, (_, n) => `${' '.repeat(n)}- x`).join('\n')];
  for (const input of inputs) {
    const started = Date.now();
    documentHtml(input);
    documentMarkdown(input);
    assert.ok(Date.now() - started < 10_000, `${input.slice(0, 20)} took too long`);
  }
});

test('many short rows under a wide table header are not all filled up to its width', () => {
  const input = `${'|a'.repeat(100)}|\n${'|-'.repeat(100)}|\n${'|\n'.repeat(500_000)}`;
  const started = Date.now();
  for (const out of [documentHtml(input), documentMarkdown(input)]) assert.ok(out.length < 6_000_000, `${out.length} characters`);
  assert.ok(Date.now() - started < 10_000, 'took too long');
  // The bound is per document, so the next one is filled again.
  assert.match(documentHtml('| a | b |\n|---|---|\n| 1 |'), /<tr><td>1<\/td><td><\/td><\/tr>/);
});
