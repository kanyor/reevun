const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
function fragment(start, end) { const at = source.indexOf(start); return source.slice(at, source.indexOf(end, at)); }

test('cosmetic higher roles do not grant administration; listed staff and owner still work', () => {
  const role = { id: 'staff', position: 2 };
  const member = { id: 'member', guild: { id: 'guild', ownerId: 'owner', roles: { cache: new Map([['staff', role]]) } }, permissions: { has: () => false }, roles: { cache: new Map([['vip', {}]]), highest: { position: 3 } } };
  const context = { member, getGuildConfig: () => ({ leadershipRoleIds: ['staff'] }), getSecuritySettings: () => ({ moderatorRoleIds: [], trustedAdminRoleIds: [] }), PermissionFlagsBits: { Administrator: 8 } };
  const fn = fragment('function isAdministration(', '// The "');
  assert.equal(vm.runInNewContext(fn + '\nisAdministration(member)', context), false);
  member.roles.cache.set('staff', role);
  assert.equal(vm.runInNewContext(fn + '\nisAdministration(member)', context), true);
  member.roles.cache.clear(); member.id = 'owner';
  assert.equal(vm.runInNewContext(fn + '\nisAdministration(member)', context), true);
});

test('rank roles: no Discord permission needed, but never above yourself or an integration role', async () => {
  const role = { id: 'rank', managed: false };
  const actor = { id: 'actor', roles: { highest: { comparePositionTo: () => 1 } } };
  const member = { id: 'member', roles: { highest: {} }, guild: { id: 'guild', ownerId: 'owner', roles: { cache: new Map([['rank', role]]) }, members: { fetch: async () => actor } } };
  const check = vm.runInNewContext(fragment('async function assertCanManageRankRoles(', 'async function syncMemberRankRole(') + '\nassertCanManageRankRoles', { T: text => text });
  // A recruiter or trusted admin without Manage Roles still can.
  await check(member, ['rank'], 'actor');
  role.managed = true;
  await assert.rejects(() => check(member, ['rank'], 'actor'), /интеграция/);
  role.managed = false;
  actor.roles.highest.comparePositionTo = () => 0;
  await assert.rejects(() => check(member, ['rank'], 'actor'), /не ниже вашей/);
  actor.id = 'owner'; await check(member, ['rank'], 'owner');
});

test('departure followed by another rank write preserves earlier history and warnings', async () => {
  let rankLogs = [{ reason: 'OLD_HISTORY' }];
  const client = { release() {}, query: async (sql, args) => {
    if (sql.startsWith('DELETE FROM user_logs')) rankLogs = [];
    if (sql.includes('INSERT INTO user_logs') && sql.includes("'rank'")) rankLogs.push({ reason: args[5] });
    return { rows: [], rowCount: 0 };
  } };
  const module = { exports: {} };
  const storageSource = fs.readFileSync(path.join(__dirname, '../src/storage.js'), 'utf8');
  vm.runInNewContext(storageSource + '\nmodule.exports.testState = state; module.exports.testPool = p => pool = p;', { module, exports: module.exports, require: () => ({ Pool: class {} }), console, Date });
  const storage = module.exports; storage.testPool({ connect: async () => client });
  storage.testState.ranks.guild = { member: [{ oldRank: 1, newRank: 2, reason: 'OLD_HISTORY' }] };
  storage.testState.warnings.guild = { member: { active: [], history: [{ action: 'add' }] } };
  await storage.deleteUserProfile('guild', 'member');
  const history = storage.getRankHistory('guild');
  history.member.push({ oldRank: 2, newRank: 3, reason: 'NEW_HISTORY' });
  await storage.saveRankHistory('guild', history, ['member']);
  assert.deepEqual(rankLogs, [{ reason: 'OLD_HISTORY' }, { reason: 'NEW_HISTORY' }]);
  assert.equal(storage.testState.warnings.guild.member.history.length, 1);
});
