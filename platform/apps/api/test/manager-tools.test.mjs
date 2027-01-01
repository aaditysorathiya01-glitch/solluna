import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
process.env.JWT_SECRET ??= 'x'.repeat(40); process.env.DATA_ENCRYPTION_KEY ??= 'a'.repeat(40);
const { TOOLS } = createRequire(import.meta.url)('../dist/apps/api/src/chat/manager-prompt.js');
test('the manager has at most 20 strict tools (Claude refuses more), and no tool twice', () => {
  assert.ok(TOOLS.filter((t) => t.strict).length <= 20);
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, TOOLS.length);
});
