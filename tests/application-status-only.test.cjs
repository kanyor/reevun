const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/storage.js'), 'utf8');
function fixture(query) {
  const module = { exports: {} };
  vm.runInNewContext(source + '\nmodule.exports.testState = state; module.exports.testPool = value => pool = value;', {
    module, require: () => ({ Pool: class {} }), console: { error() {} }, Date,
  });
  module.exports.testPool({ query });
  return module.exports;
}
const record = () => ({ uid: 'A-123', guildId: 'guild', userId: 'person', status: 'rejected', closedAt: '2026-10-24T14:00:00Z', decisionReason: 'Previously accepted', closedBy: 'bot', channelId: 'removed-thread', updatedAt: '2026-10-24T14:00:00Z' });
test('record correction changes only status in SQL and in the shared cache', async () => {
  const original = record();
  const storage = fixture(async (sql, params) => {
    assert.equal(sql.match(/SET\s+(.+?)\s+WHERE/s)[1].trim(), "status = 'accepted'");
    assert.ok(sql.includes("status = 'rejected' AND closed_at IS NOT NULL"));
    assert.deepEqual(Array.from(params), [99, 'guild', 'A-123', 'person', 'key']);
    return { rowCount: 1 };
  });
  storage.testState.applications.key = { ...original };
  assert.equal(await storage.acceptApplicationRecordOnly('guild', 'A-123', 99, 'person'), true);
  assert.deepEqual(storage.testState.applications.key, { ...original, status: 'accepted' });
});
test('open, wrong-person and wrong-guild records cannot be corrected', async () => {
  let calls = 0;
  const storage = fixture(async () => { calls++; return { rowCount: 1 }; });
  for (const patch of [{ status: 'new' }, { userId: 'other' }, { guildId: 'other' }, { closedAt: null }]) {
    storage.testState.applications.key = { ...record(), ...patch };
    assert.equal(await storage.acceptApplicationRecordOnly('guild', 'A-123', 99, 'person'), false);
  }
  assert.equal(calls, 0);
});
test('a database conflict or failure leaves the cached record unchanged', async () => {
  for (const query of [async () => ({ rowCount: 0 }), async () => { throw new Error('Unavailable'); }]) {
    const storage = fixture(query); const original = record();
    storage.testState.applications.key = { ...original };
    try { assert.equal(await storage.acceptApplicationRecordOnly('guild', 'A-123', 99, 'person'), false); }
    catch (error) { assert.equal(error.message, 'Unavailable'); }
    assert.deepEqual(storage.testState.applications.key, original);
  }
});
