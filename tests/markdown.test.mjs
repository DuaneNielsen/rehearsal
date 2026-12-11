import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../build.mjs';

const md = loadEngine().markdownHTML;

test('a GFM table renders as a table with header, alignment and padded or truncated rows', () => {
  const h = md('| name | score |\n| :--- | ---: |\n| a | 1 |\n| b |\n| c | 3 | extra |');
  assert.match(h, /^<table class="md-table"><thead><tr><th style="text-align:left">name<\/th><th style="text-align:right">score<\/th><\/tr><\/thead>/);
  assert.equal((h.match(/<tr>/g) || []).length, 4);
  assert.match(h, /<td style="text-align:right"><\/td>/);
  assert.doesNotMatch(h, /extra/);
});

test('an escaped pipe and a code span keep a pipe inside one cell', () => {
  const h = md('| a | b |\n|---|---|\n| x \\| y | `p|q` |');
  assert.match(h, /<td>x \| y<\/td><td><code>p\|q<\/code><\/td>/);
});

test('lists, headings, bold, italic and inline code', () => {
  assert.match(md('- one\n- two *x*'), /^<ul class="md-list"><li>one<\/li><li>two <em>x<\/em><\/li><\/ul>$/);
  assert.match(md('1. a\n2. b'), /^<ol class="md-list"><li>a<\/li><li>b<\/li><\/ol>$/);
  assert.match(md('## Title'), /^<p class="md-h">Title<\/p>$/);
  assert.equal(md('say **hi** and `x`'), '<p class="md-p">say <strong>hi</strong> and <code>x</code></p>');
  assert.equal(md('a\nb'), '<p class="md-p">a<br>b</p>');
});

test('fenced code is kept verbatim and escaped; paragraphs split on blank lines', () => {
  assert.equal(md('```\n<b>x</b>\n```'), '<pre class="md-code">&lt;b&gt;x&lt;/b&gt;</pre>');
  assert.equal((md('one\n\ntwo').match(/<p class="md-p">/g) || []).length, 2);
});

test('escaped by construction: markup in the source never reaches the output as markup', () => {
  const hostile = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '**<b>**', '| <i> |\n|---|\n| <u>x</u> |', '`<s>`', '- <a href="x">y</a>', '# <h1>'];
  for (const s of hostile) {
    const h = md(s);
    const tags = (h.match(/<\/?([a-z0-9]+)/g) || []).map((t) => t.replace(/[</]/g, ''));
    for (const t of tags) assert.ok(['p', 'br', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td'].includes(t), s + ' -> ' + h);
    assert.doesNotMatch(h, /<(script|img|b|i|u|s|a|h1)[ >]/);
  }
});

test('plain text and empty input are safe', () => {
  assert.equal(md(''), '');
  assert.equal(md(undefined), '');
  assert.equal(md('a & b'), '<p class="md-p">a &amp; b</p>');
});
