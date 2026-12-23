import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('braces are balanced in the stylesheet', () => {
    // A stray closing brace silently discards the rule that follows it
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../css/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    let depth = 0;
    css.split('\n').forEach((line, i) => {
        for (const char of line) {
            if (char === '{') depth++;
            if (char === '}') depth--;
            assert.ok(depth >= 0, `unmatched closing brace on line ${i + 1}, comments excluded`);
        }
    });
    assert.equal(depth, 0);
});
