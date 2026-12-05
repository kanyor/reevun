const { PermissionFlagsBits } = require("discord.js");
const { getGuildConfig } = require("./storage");

const DISCORD_PERMISSIONS = [
  "cabinets.view", // sees every personal cabinet and others' profiles
  "warns.manage", // /warn, warn buttons, warn-removal tickets
  "ranks.manage", // /rank, rank-change tickets
  "moderation", // /move
  "tickets.manage", // sees and closes support tickets, pinged on new ones
  "applications.review", // accepts / rejects applications, /recruitment
];
const KNOWN = new Set(DISCORD_PERMISSIONS);

function adminRoleIdList(guildId) {
  return getGuildConfig(guildId).leadershipRoleIds;
}

function rolePermissions(guildId, roleId) {
  const set = getGuildConfig(guildId).leadershipRolePermissions[roleId];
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

module.exports = { roleIdsWith, memberCan, canManageBotSettings };
