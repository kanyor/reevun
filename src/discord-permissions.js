// What each Discord admin role may do through the bot. The dashboard
// (Security → Discord) keeps, per admin role, the list of permissions it
// has; a role with no entry has all of them (as every admin role did before
// the permissions existed). The server owner and Discord administrators may
// always do everything.

const { PermissionFlagsBits } = require("discord.js");
const { getGuildConfig, getSecuritySettings } = require("./storage");

const DISCORD_PERMISSIONS = [
  "cabinets.view", // sees every personal cabinet and others' profiles
  "warns.manage", // /warn, warn buttons, warn-removal tickets
  "ranks.manage", // /rank, rank-change tickets
  "moderation", // /mute /unmute /kick /ban /unban /move
  "tickets.manage", // sees and closes support tickets, pinged on new ones
  "applications.review", // accepts / rejects applications, /recruitment
];
const KNOWN = new Set(DISCORD_PERMISSIONS);

// Every admin role of the server: "Роли администрации" (moderator roles, the
// same as the bot's leadership roles) and the old trusted admin roles.
function adminRoleIdList(guildId) {
  const { leadershipRoleIds } = getGuildConfig(guildId);
  const { moderatorRoleIds, trustedAdminRoleIds } = getSecuritySettings(guildId);
  return [...new Set([...(leadershipRoleIds ?? []), ...(moderatorRoleIds ?? []), ...(trustedAdminRoleIds ?? [])])];
}

function rolePermissions(guildId, roleId) {
  const set = getSecuritySettings(guildId).rolePermissions?.[roleId];
  return Array.isArray(set) ? set.filter((p) => KNOWN.has(p)) : [...DISCORD_PERMISSIONS];
}

// Admin roles that hold the permission; given the guild, only those still
// on the server.
function roleIdsWith(guildOrId, permission) {
  const guild = typeof guildOrId === "string" ? null : guildOrId;
  const guildId = guild ? guild.id : guildOrId;
  return adminRoleIdList(guildId)
    .filter((roleId) => !guild || guild.roles.cache.has(roleId))
    .filter((roleId) => rolePermissions(guildId, roleId).includes(permission));
}

function memberCan(member, permission) {
  if (!member?.guild || !member.roles?.cache) return false;
  if (member.id === member.guild.ownerId) return true;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  return adminRoleIdList(member.guild.id).some((roleId) =>
    member.roles.cache.has(roleId) && rolePermissions(member.guild.id, roleId).includes(permission));
}

function canManageBotSettings(interaction) {
  return interaction.user.id === interaction.guild?.ownerId
    || interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) === true;
}

function isValidRolePermissions(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 50 && entries.every(([roleId, list]) =>
    /^\d{5,25}$/.test(roleId) && Array.isArray(list) && list.length <= DISCORD_PERMISSIONS.length && list.every((p) => KNOWN.has(p)));
}

module.exports = { DISCORD_PERMISSIONS, adminRoleIdList, rolePermissions, roleIdsWith, memberCan, canManageBotSettings, isValidRolePermissions };
