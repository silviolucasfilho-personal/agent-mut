import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** The bodies of the rules whose selector is exactly `#generating`, with whitespace normalized. */
function generatingRules(css: string): string[] {
  // Not `#generating[hidden]` or `#generating .spinner`: only the selector itself, then `{`.
  return [...css.matchAll(/^#generating\s*\{([^}]*)\}/gm)].map((match) =>
    match[1]!.replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim(),
  );
}

test('the generating status is a pill that does not cover or lock the dashboard', () => {
  const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
  const rules = generatingRules(css);
  assert.ok(rules.length > 0, 'web/style.css has a #generating rule');
  for (const rule of rules) {
    assert.ok(!rule.includes('inset: 0'), `#generating does not fill the screen: ${rule}`);
    assert.ok(rule.includes('pointer-events: none'), `clicks pass through #generating: ${rule}`);
  }
});
