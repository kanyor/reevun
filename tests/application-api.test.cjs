const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const apiSource = fs.readFileSync(path.join(__dirname, '../src/api.js'), 'utf8');
function api(storage = {}) {
  const module = { exports: {} };
  vm.runInNewContext(apiSource + '\nmodule.exports.handle = handleApiRequest;', {
    module, Buffer, URL, URLSearchParams, console, process: { env: { BOT_INTERNAL_KEY: 'test-secret' } },
    require: name => name === 'node:crypto' ? require(name) : name === './storage' ? { getGuildConfig: () => ({}), ...storage } : {},
  });
  return module.exports.handle;
}
async function request({ auth = true, method = 'POST', body, callback, route = 'reject', storage } = {}) {
  const req = Readable.from([JSON.stringify(body === undefined ? { reason: 'Previously accepted', expectedUserId: '123456789012345678', expectedStatus: 'new' } : body)]);
  req.method = method;
  req.headers = auth ? { authorization: 'Bearer test-secret' } : {};
  let status, result;
  const res = { writeHead(code) { status = code; }, end(payload) { result = JSON.parse(payload); } };
  const guild = { id: '123456789012345679' };
  const client = { guilds: { cache: new Map([[guild.id, guild]]) } };
  await api(storage)(client, req, res, new URL(`http://localhost/api/guilds/${guild.id}/applications/A-123/${route}`), null, null, null, null, null, callback);
  return { status, result };
}
test('reject API requires the internal key and validates all preconditions before invoking the bot', async () => {
  let called = 0;
  const callback = async () => { called++; return { status: 200, body: { ok: true } }; };
  assert.equal((await request({ auth: false, callback })).status, 401);
  assert.equal((await request({ method: 'GET', callback })).status, 405);
  for (const body of [null, [], { reason: 'x' }, { reason: 'x', expectedUserId: '123456789012345678', expectedStatus: 'accepted' }]) {
    assert.equal((await request({ body, callback })).status, 400);
  }
  assert.equal(called, 0);
  assert.equal((await request({ callback })).status, 200);
  assert.equal(called, 1);
});

const botSource = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const start = botSource.indexOf('async function rejectApplicationViaApi(');
const fragment = botSource.slice(start, botSource.indexOf('// With standard reasons configured', start));
function fixture(overrides = {}) {
  const application = { uid: 'A-123', guildId: 'guild', userId: 'applicant', status: 'new', channelId: 'thread', ...overrides };
  const guild = { id: 'guild', channels: { fetch: async () => ({ id: 'thread' }) }, client: { user: { id: 'bot' } } };
  let calls = 0, locked = false, fail = false;
  const reject = vm.runInNewContext(fragment + '\nrejectApplicationViaApi', {
    findApplicationByUid: uid => uid === application.uid ? ['key', application] : null,
    lockTicketAction: () => { if (locked) return false; locked = true; return true; },
    releaseTicketAction: () => { locked = false; },
    rejectApplication: async (_guild, _thread, _key, record, decision) => {
      calls++; assert.equal(decision.decidedBy, 'bot');
      if (fail) throw new Error('Storage failure');
      record.status = 'rejected'; record.decisionReason = decision.reason;
    },
  });
  const run = (extra = {}) => reject(guild, { uid: 'A-123', expectedUserId: 'applicant', expectedStatus: 'new', reason: 'Previously accepted', ...extra });
  return { application, guild, run, calls: () => calls, locked: () => locked, setFail: () => { fail = true; } };
}
test('maintenance cannot act across guilds, on a different applicant, or on an accepted application', async () => {
  for (const overrides of [{ guildId: 'another-guild' }, { userId: 'another-applicant' }, { status: 'accepted' }, { status: 'in_review' }]) {
    const f = fixture(overrides);
    assert.ok([404, 409].includes((await f.run()).status));
    assert.equal(f.calls(), 0);
  }
});
test('a successful retry does not send a duplicate rejection', async () => {
  const f = fixture();
  assert.equal((await f.run()).status, 200);
  assert.equal((await f.run()).body.alreadyProcessed, true);
  assert.equal(f.calls(), 1);
  assert.equal(f.locked(), false);
});
test('failure releases the action lock', async () => {
  const f = fixture(); f.setFail();
  await assert.rejects(() => f.run(), /Storage failure/);
  assert.equal(f.locked(), false);
});

test('record-only acceptance requires authentication and explicit identity and status-only preconditions', async () => {
  let called = 0;
  const storage = { acceptApplicationRecordOnly: async () => { called++; return true; } };
  const body = { statusOnly: true, expectedStatus: 'rejected', expectedTicketId: 99, expectedUserId: '123456789012345678' };
  const options = { route: 'accept-record-only', storage, body };
  assert.equal((await request({ ...options, auth: false })).status, 401);
  for (const change of [{ statusOnly: false }, { expectedStatus: 'new' }, { expectedTicketId: -1 }, { expectedUserId: 'someone' }]) {
    assert.equal((await request({ ...options, body: { ...body, ...change } })).status, 400);
  }
  assert.equal(called, 0);
  const response = await request(options);
  assert.equal(response.status, 200);
  assert.equal(response.result.statusOnly, true);
  assert.equal(called, 1);
});

test('with standard rejection reasons configured, only those (plus an optional comment) are accepted', async () => {
  let called = 0;
  const callback = async () => { called++; return { status: 200, body: { ok: true } }; };
  const storage = { getGuildConfig: () => ({ rejectReasons: ['Возраст', 'Нет онлайна'] }) };
  const base = { expectedUserId: '123456789012345678', expectedStatus: 'new' };
  assert.equal((await request({ callback, storage, body: { ...base, reason: 'Просто не понравился' } })).status, 400);
  assert.equal(called, 0);
  assert.equal((await request({ callback, storage, body: { ...base, reason: 'Возраст' } })).status, 200);
  assert.equal((await request({ callback, storage, body: { ...base, reason: 'Нет онлайна — 2 часа в неделю' } })).status, 200);
  assert.equal(called, 2);
});

test('the internal member role lookup responds once and fails closed', async () => {
  const guildId = '123456789012345679';
  const userId = '123456789012345678';
  const roleId = '123456789012345677';
  const guild = { id: guildId, members: { async fetch({ user, force }) {
    assert.equal(force, true);
    if (user !== userId) throw Object.assign(new Error('Unknown member'), { code: 10007 });
    return { roles: { cache: new Map([[roleId, {}]]) } };
  } } };
  const client = { guilds: { cache: new Map([[guildId, guild]]) } };
  const handle = api();
  async function roles(id, method = 'GET', authenticated = true) {
    const headers = authenticated ? { authorization: 'Bearer test-secret' } : {};
    const req = { headers, method };
    let status;
    let body;
    const res = {
      writeHead(code) {
        assert.equal(status, undefined, 'only one response can be sent');
        status = code;
      },
      end(payload) { body = JSON.parse(payload); },
    };
    await handle(client, req, res, new URL(`http://localhost/api/guilds/${guildId}/member-roles/${id}`));
    return { status, body };
  }
  assert.equal((await roles(userId, 'GET', false)).status, 401);
  assert.equal((await roles(userId, 'POST')).status, 405);
  assert.equal((await roles(roleId)).status, 404);
  assert.deepEqual(await roles(userId), { status: 200, body: [roleId] });
});
