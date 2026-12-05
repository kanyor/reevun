// Member area features built on top of the core bot (index.js):
// - personal cabinets: a private channel per accepted member, with a
//   welcome + guide, a profile card, three threads and a notice per active
//   warn (buttons for the administration, a proofs thread);
// - "Вызвать на обзвон" in an application thread.
//
// index.js calls setupFeatures(deps) once with the helpers it owns, then
// routes interactions here (handleFeatureInteraction) and calls the hooks
// (onWarnIssued, onWarnRemoved, onMemberAccepted, ...).

const crypto = require("node:crypto");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  MessageType,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle
} = require("discord.js");
const { formatText } = require("./message-templates");
const { memberCan, roleIdsWith } = require("./discord-permissions");
const { getPool, getGuildConfig, getWarnings, getApplications, splitCharacterInfo } = require("./storage");

let deps = null;
function setupFeatures(injected) {
  deps = injected;
}

const db = () => getPool();
const nonce = () => crypto.randomBytes(5).toString("hex");

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function cabinetRow(row) {
  return row && {
    guildId: row.guild_id,
    discordId: row.discord_id,
    channelId: row.channel_id,
    icName: row.ic_name,
    staticId: row.static_id,
    profileMessageId: row.profile_message_id,
    createdAt: row.created_at?.toISOString?.() ?? null
  };
}

async function getCabinet(guildId, discordId) {
  const { rows } = await db().query("SELECT * FROM member_cabinets WHERE guild_id = $1 AND discord_id = $2", [guildId, discordId]);
  return cabinetRow(rows[0]);
}

async function listCabinets(guildId) {
  const { rows } = await db().query("SELECT * FROM member_cabinets WHERE guild_id = $1", [guildId]);
  return rows.map(cabinetRow);
}

async function saveCabinet(cabinet) {
  await db().query(
    `INSERT INTO member_cabinets (guild_id, discord_id, channel_id, ic_name, static_id, profile_message_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (guild_id, discord_id) DO UPDATE SET channel_id = EXCLUDED.channel_id, ic_name = EXCLUDED.ic_name,
       static_id = EXCLUDED.static_id, profile_message_id = EXCLUDED.profile_message_id`,
    [cabinet.guildId, cabinet.discordId, cabinet.channelId, cabinet.icName ?? null, cabinet.staticId ?? null, cabinet.profileMessageId ?? null]
  );
}

async function deleteCabinetRow(guildId, discordId, channelId) {
  const { rowCount } = await db().query(
    `WITH removed AS (
      DELETE FROM member_cabinets WHERE guild_id = $1 AND discord_id = $2 AND channel_id = $3
      RETURNING guild_id, discord_id
    ), notices AS (
      DELETE FROM warn_notices USING removed
      WHERE warn_notices.guild_id = removed.guild_id AND warn_notices.discord_id = removed.discord_id
    )
    SELECT 1 FROM removed`, [guildId, discordId, channelId]
  );
  return rowCount > 0;
}

function noticeRow(row) {
  return row && {
    guildId: row.guild_id,
    discordId: row.discord_id,
    issuedAt: row.issued_at,
    channelId: row.channel_id,
    messageId: row.message_id,
    threadId: row.thread_id,
    reason: row.reason,
    removalCondition: row.removal_condition,
    issuedBy: row.issued_by
  };
}

async function getNotice(guildId, messageId) {
  const { rows } = await db().query("SELECT * FROM warn_notices WHERE guild_id = $1 AND message_id = $2", [guildId, messageId]);
  return noticeRow(rows[0]);
}

async function listNotices(guildId, discordId) {
  const { rows } = await db().query("SELECT * FROM warn_notices WHERE guild_id = $1 AND discord_id = $2", [guildId, discordId]);
  return rows.map(noticeRow);
}

// Shared helpers
// ---------------------------------------------------------------------------

function color(guildId) {
  return deps.systemColor(guildId);
}

// Admin roles allowed to see personal cabinets.
function adminRoleIds(guild) {
  return roleIdsWith(guild, "cabinets.view");
}

function timestamp(value, style = "f") {
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:${style}>` : "—";
}

async function fetchChannel(guild, channelId) {
  if (!channelId) return null;
  return guild.channels.cache.get(channelId) ?? guild.channels.fetch(channelId).catch(() => null);
}

const clip = (text, max) => {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

// ---------------------------------------------------------------------------
// Personal cabinets
// ---------------------------------------------------------------------------

// "Stanley Grave" + "2847" -> "stanley-grave-2847" (Discord lowercases text
// channel names and turns spaces into dashes anyway).
function cabinetChannelName(icName, staticId, fallback) {
  const base = [icName, staticId].filter(Boolean).join(" ") || fallback;
  return base
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 90) || "cabinet";
}

// IC name and static from the member's latest accepted application.
function characterFromApplications(guildId, discordId) {
  const applications = Object.values(getApplications())
    .filter((app) => app.guildId === guildId && app.userId === discordId && app.characterInfo)
    .sort((a, b) => Date.parse(b.closedAt ?? b.createdAt ?? 0) - Date.parse(a.closedAt ?? a.createdAt ?? 0));
  const accepted = applications.find((app) => app.status === "accepted") ?? applications[0];
  if (!accepted) return { icName: null, staticId: null };
  const [icName, , staticId] = splitCharacterInfo(accepted.characterInfo);
  return { icName, staticId };
}

function guideLines(guild) {
  const config = getGuildConfig(guild.id);
  const lines = [];
  const add = (channelId, text) => {
    if (channelId && guild.channels.cache.has(channelId)) lines.push(`<#${channelId}> — ${text}`);
  };
  add(config.supportPanelChannelId, "обращения к администрации: вопросы, заявки на повышение, отпуск и т. д.");
  add(config.afkPanelChannelId, "AFK-система: отметьте, если отходите от игры, и посмотрите, кто сейчас AFK.");
  return lines;
}

function buildWelcomeEmbed(guild, member, cabinet) {
  const config = getGuildConfig(guild.id);
  const familyName = config.familyName || guild.name;
  const guide = guideLines(guild);
  const embed = new EmbedBuilder()
    .setColor(color(guild.id))
    .setTitle(formatText("Добро пожаловать в {0}!", [familyName]))
    .setDescription(
      formatText("Привет, <@{0}>! Ты принят в семью **{1}**. Мы рады видеть тебя в составе.\n\n", [member.id, familyName]) +
      "Это твой **личный кабинет**. Его видишь только ты и администрация семьи. Здесь хранится твой профиль, сюда приходят варны и уведомления, а в ветках ниже можно связаться с администрацией.\n\n" +
      "**Что важно знать с первых дней:**\n" +
      "• Соблюдай правила семьи и сервера — за нарушения выдаются варны, они появятся здесь.\n" +
      "• Ходи на сборы — посещаемость учитывается при повышении.\n" +
      "• Если отходишь от игры — отметься в AFK-системе.\n" +
      "• Любой вопрос — смело пиши в ветку «Обращение к администрации»."
    )
    .setThumbnail(member.user.displayAvatarURL({ size: 128 }));
  if (guide.length) embed.addFields({ name: "Путеводитель по каналам", value: clip(guide.join("\n"), 1024) });
  return embed;
}

function buildProfileEmbed(guild, member, cabinet) {
  const rank = deps.getRankFromMemberRoles(member);
  const warnings = getWarnings(guild.id)[member.id] ?? { active: [], history: [] };
  const active = deps.activeWarnCount(member);
  const history = (warnings.history ?? []).slice(-5).reverse().map((entry) =>
    `${entry.action === "add" ? "➕" : "➖"} ${timestamp(entry.createdAt, "d")} — ${clip(entry.action === "add" ? entry.reason : (entry.warnReason ?? entry.reason), 80) || "—"}`
  );
  const embed = new EmbedBuilder()
    .setColor(color(guild.id))
    .setTitle("Профиль")
    .addFields(
      { name: "Персонаж", value: cabinet.icName || "—", inline: true },
      { name: "Статик", value: cabinet.staticId || "—", inline: true },
      { name: "Ранг", value: rank == null ? "—" : deps.rankDisplayName(guild.id, rank), inline: true },
      { name: "Активные варны", value: `${active}/3`, inline: true },
      { name: "Всего варнов", value: String((warnings.history ?? []).filter((entry) => entry.action === "add").length), inline: true },
      { name: "В семье с", value: timestamp(cabinet.createdAt ?? Date.now(), "D"), inline: true }
    )
    .setFooter({ text: "Данные на момент нажатия кнопки" });
  if (history.length) embed.addFields({ name: "История варнов (последние)", value: clip(history.join("\n"), 1024) });
  return embed;
}

// Under the welcome message: the profile opens privately on a click.
function welcomeButtonsRow(memberId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cabinet:profile:${memberId}`).setLabel("Профиль").setStyle(ButtonStyle.Secondary)
  );
}

function profileButtonsRow(guildId, memberId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cabinet:history:warn:${memberId}`).setLabel("История варнов").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`cabinet:history:rank:${memberId}`).setLabel("История рангов").setStyle(ButtonStyle.Secondary)
  );
}

const CABINET_THREADS = [
  { name: () => "Обращение к администрации", intro: () => "Пиши сюда вопросы к хай-составу, депкам и руководству семьи — администрация увидит и ответит здесь же." },
  { name: () => "Откаты", intro: () => "Скидывай сюда откаты (записи) с мероприятий: ссылкой на видео или файлом. Укажи, с какого мероприятия и когда." },
  { name: () => "Подтверждение присутствия на МП", intro: () => "Скидывай сюда скриншоты с мероприятий (МП), на которых ты был, — это подтверждение присутствия. Укажи название и время мероприятия." }
];

// Everyone sees the channel read-only: writing (text or files) happens only
// in its threads. Hidden from everyone but the member, the admin roles and
// the bot.
function cabinetOverwrites(guild, memberId, botId) {
  const read = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessagesInThreads,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AddReactions];
  const noWriting = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.CreatePrivateThreads];
  return [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: memberId, allow: read, deny: noWriting },
    {
      id: botId,
      allow: [...read, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.ManageMessages, PermissionFlagsBits.CreatePublicThreads]
    },
    ...adminRoleIds(guild).map((roleId) => ({ id: roleId, allow: [...read, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageThreads], deny: noWriting }))
  ];
}

// Overwrites are written when a cabinet is made, so a role added to (or
// taken out of) the admin roles later must be carried into the cabinets that
// already exist. Keeps any overwrite someone added by hand; drops only role
// overwrites that look like ours (the admin allow set) but whose role is no
// longer an admin role. Sequential - discord.js queues the rate limits.
const syncRuns = new Map();
function syncCabinetPermissions(guild) {
  // One run per guild at a time; a change during a run queues one more.
  const previous = syncRuns.get(guild.id) ?? Promise.resolve();
  const run = previous.catch(() => null).then(() => runCabinetPermissionSync(guild));
  syncRuns.set(guild.id, run);
  run.finally(() => { if (syncRuns.get(guild.id) === run) syncRuns.delete(guild.id); }).catch(() => null);
  return run;
}

async function runCabinetPermissionSync(guild) {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) return 0;
  const cabinets = await listCabinets(guild.id);
  let changed = 0;
  for (const cabinet of cabinets) {
    try {
      const channel = await fetchChannel(guild, cabinet.channelId);
      if (!channel?.permissionOverwrites) continue;
      const desired = cabinetOverwrites(guild, cabinet.discordId, me.id);
      const adminRoles = new Set(adminRoleIds(guild));
      const adminAllow = desired.find((o) => adminRoles.has(o.id))?.allow
        ?? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessagesInThreads,
          PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AddReactions,
          PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageThreads];
      const adminAllowBits = adminAllow.reduce((bits, flag) => bits | BigInt(flag), 0n);
      const current = channel.permissionOverwrites.cache;
      const missing = desired.filter((o) => adminRoles.has(o.id) && !current.get(o.id)?.allow.has(PermissionFlagsBits.ViewChannel));
      const stale = [...current.values()].filter((o) =>
        o.type === 0 && o.id !== guild.roles.everyone.id && !adminRoles.has(o.id) && o.allow.bitfield === adminAllowBits);
      if (!missing.length && !stale.length) continue;
      for (const o of missing) await channel.permissionOverwrites.edit(o.id, Object.fromEntries([
        ...o.allow.map((flag) => [flagName(flag), true]),
        ...o.deny.map((flag) => [flagName(flag), false])
      ]), { reason: "Роли администрации изменены" });
      for (const o of stale) await channel.permissionOverwrites.delete(o.id, "Роль больше не в администрации");
      changed++;
    } catch (error) {
      console.error(`[${guild.id}] Cabinet permission sync failed for ${cabinet.channelId}:`, error);
    }
  }
  if (changed) console.log(`[${guild.id}] Cabinet permissions synced: ${changed} channel(s) updated`);
  return changed;
}

const FLAG_NAMES = new Map(Object.entries(PermissionFlagsBits).map(([name, bit]) => [bit, name]));
function flagName(flag) {
  return FLAG_NAMES.get(flag);
}

// Cabinets made before the profile button (layout 1): read-only channel,
// the pinned profile card and its "pinned a message" notice removed, the
// welcome message without the threads field and with the Profile button.
async function migrateCabinets(guild) {
  await refreshWelcomeMessages(guild);
  await lowercaseWarnNotices(guild);
  const { rows } = await db().query("SELECT * FROM member_cabinets WHERE guild_id = $1 AND layout < 2", [guild.id]);
  if (!rows.length) return;
  const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
  if (!me) return;
  for (const row of rows) {
    const cabinet = cabinetRow(row);
    const channel = await fetchChannel(guild, cabinet.channelId);
    if (!channel) continue;
    try {
      await channel.permissionOverwrites.set(cabinetOverwrites(guild, cabinet.discordId, me.id), "Личный кабинет: только ветки");
      const messages = await channel.messages.fetch({ limit: 50 });
      for (const message of messages.values()) {
        if (message.id === cabinet.profileMessageId || message.type === MessageType.ChannelPinnedMessage) await message.delete().catch(() => null);
      }
      const welcome = [...messages.values()].filter((m) => m.author.id === me.id && m.embeds.length && m.id !== cabinet.profileMessageId)
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)[0];
      const member = await guild.members.fetch(cabinet.discordId).catch(() => null);
      if (welcome && member) await welcome.edit({ embeds: [buildWelcomeEmbed(guild, member, cabinet)], components: [welcomeButtonsRow(cabinet.discordId)] });
      await db().query("UPDATE member_cabinets SET layout = 2, profile_message_id = $3 WHERE guild_id = $1 AND discord_id = $2",
        [guild.id, cabinet.discordId, welcome?.id ?? null]);
    } catch (error) {
      console.error(`[${guild.id}] Cabinet migration failed for ${cabinet.channelId}:`, error);
    }
  }
}

// Warn notices sent before only the title was in capitals: the line and
// the reason rewritten as now. Only messages still in capitals are touched.
async function lowercaseWarnNotices(guild) {
  const { rows } = await db().query("SELECT * FROM warn_notices WHERE guild_id = $1", [guild.id]);
  for (const notice of rows.map(noticeRow)) {
    try {
      const channel = await fetchChannel(guild, notice.channelId);
      const message = channel ? await channel.messages.fetch(notice.messageId).catch(() => null) : null;
      const embed = message?.embeds[0];
      if (!embed?.description?.includes("ВАМ ВЫДАН ВАРН")) continue;
      await message.edit({
        embeds: [EmbedBuilder.from(embed).setDescription(formatText("**<@{0}>, вам выдан варн по причине:**\n> {1}", [notice.discordId, clip(notice.reason || "—", 1500)]))]
      });
    } catch (error) {
      console.error(`[${guild.id}] Warn notice rewrite failed for ${notice.messageId}:`, error);
    }
  }
}

// Layout 3: the welcome message without the character after the family's
// name (it is in the channel's name and the profile).
async function refreshWelcomeMessages(guild) {
  const { rows } = await db().query("SELECT * FROM member_cabinets WHERE guild_id = $1 AND layout = 2", [guild.id]);
  for (const row of rows) {
    const cabinet = cabinetRow(row);
    try {
      const channel = await fetchChannel(guild, cabinet.channelId);
      const member = await guild.members.fetch(cabinet.discordId).catch(() => null);
      const welcome = channel && cabinet.profileMessageId ? await channel.messages.fetch(cabinet.profileMessageId).catch(() => null) : null;
      if (welcome && member) await welcome.edit({ embeds: [buildWelcomeEmbed(guild, member, cabinet)], components: [welcomeButtonsRow(cabinet.discordId)] });
      await db().query("UPDATE member_cabinets SET layout = 3 WHERE guild_id = $1 AND discord_id = $2", [guild.id, cabinet.discordId]);
    } catch (error) {
      console.error(`[${guild.id}] Welcome refresh failed for ${cabinet.channelId}:`, error);
    }
  }
}

// Creates (or recreates) a member's personal channel. Throws with a
// readable message when it can't.
const creatingCabinets = new Set();

async function createCabinet(guild, member, details) {
  const key = `${guild.id}:${member.id}`;
  if (creatingCabinets.has(key)) throw new Error("Личный кабинет уже создаётся.");
  creatingCabinets.add(key);
  try {
    return await createMemberCabinet(guild, member, details);
  } finally {
    creatingCabinets.delete(key);
  }
}

async function createMemberCabinet(guild, member, { icName = null, staticId = null } = {}) {
  const config = getGuildConfig(guild.id);
  if (!config.cabinetCategoryId) throw new Error("Не выбрана категория личных кабинетов (Настройки → Каналы).");
  // Up to 5 categories (Discord allows 50 channels in one): the first one
  // with room takes the new cabinet.
  let category = null;
  for (const id of [config.cabinetCategoryId, ...(config.cabinetExtraCategoryIds ?? [])].slice(0, 5)) {
    const candidate = await fetchChannel(guild, id);
    if (candidate?.type !== ChannelType.GuildCategory) continue;
    if (guild.channels.cache.filter((c) => c.parentId === candidate.id).size < 50) {
      category = candidate;
      break;
    }
  }
  if (!category) {
    throw new Error("Во всех категориях личных кабинетов уже по 50 каналов — добавьте ещё категорию (Настройки → Каналы).");
  }
  const existing = await getCabinet(guild.id, member.id);
  if (existing && await fetchChannel(guild, existing.channelId)) {
    throw new Error(formatText("У участника уже есть личный кабинет: <#{0}>.", [existing.channelId]));
  }
  if (!icName && !staticId) ({ icName, staticId } = characterFromApplications(guild.id, member.id));
  const me = guild.members.me ?? await guild.members.fetchMe();
  const channel = await guild.channels.create({
    name: cabinetChannelName(icName, staticId, member.user.username),
    type: ChannelType.GuildText,
    parent: category.id,
    permissionOverwrites: cabinetOverwrites(guild, member.id, me.id),
    topic: formatText("Личный кабинет {0}", [member.user.username]),
    reason: `Личный кабинет ${member.user.tag}`
  });
  const cabinet = { guildId: guild.id, discordId: member.id, channelId: channel.id, icName, staticId, profileMessageId: null, createdAt: new Date().toISOString() };
  try {
    const welcome = await channel.send({ content: `<@${member.id}>`, embeds: [buildWelcomeEmbed(guild, member, cabinet)], components: [welcomeButtonsRow(member.id)] });
    cabinet.profileMessageId = welcome.id;
    await saveCabinet(cabinet);
  } catch (error) {
    await channel.delete("Не удалось сохранить личный кабинет").catch((cleanupError) => {
      console.error(`[${guild.id}] Cabinet creation cleanup failed:`, cleanupError);
    });
    throw error;
  }
  await db().query("UPDATE member_cabinets SET layout = 3 WHERE guild_id = $1 AND discord_id = $2", [guild.id, member.id]);
  for (const thread of CABINET_THREADS) {
    const created = await channel.threads.create({ name: thread.name(), type: ChannelType.PublicThread, autoArchiveDuration: 10080, reason: "Личный кабинет" }).catch((error) => {
      console.error(`[${guild.id}] Cabinet thread failed:`, error);
      return null;
    });
    await created?.send({ content: `<@${member.id}>`, embeds: [new EmbedBuilder().setColor(color(guild.id)).setTitle(thread.name()).setDescription(thread.intro())] }).catch(() => null);
  }
  // Warns the member already has get their notices in the new channel.
  for (const warning of getWarnings(guild.id)[member.id]?.active ?? []) {
    await postWarnNotice(guild, member, warning, { removalCondition: null }).catch(() => null);
  }
  await deps.sendLog(guild, new EmbedBuilder().setColor(0x27ae60).setTitle("Создан личный кабинет")
    .setDescription(formatText("<@{0}> — {1}", [member.id, `<#${channel.id}>`]))).catch(() => null);
  return cabinet;
}

// Name and static changed by the administration on the site: saved (the
// events list, profile and the rest read them from here), and the channel
// renamed to match. Null when the member has no cabinet.
async function updateCabinet(guild, discordId, { icName = null, staticId = null } = {}) {
  const cabinet = await getCabinet(guild.id, discordId);
  if (!cabinet) return null;
  if (staticId && !/^\d{1,10}$/.test(staticId)) throw new Error("Статик — только цифры.");
  const updated = { ...cabinet, icName, staticId };
  await saveCabinet(updated);
  const channel = await fetchChannel(guild, cabinet.channelId);
  const member = await guild.members.fetch(discordId).catch(() => null);
  const name = cabinetChannelName(icName, staticId, member?.user.username ?? "cabinet");
  if (channel && channel.name !== name) {
    // Discord allows 2 renames per channel every 10 minutes; a third waits
    // for the rate limit, so it isn't awaited by the site.
    channel.setName(name, "Изменено администратором Reevun").catch((error) => console.error(`[${guild.id}] Cabinet rename failed:`, error));
  }
  return updated;
}

async function deleteCabinet(guild, discordId, reason = "Участник исключён из семьи", { expectedChannelId } = {}) {
  const cabinet = await getCabinet(guild.id, discordId);
  if (!cabinet || (expectedChannelId && cabinet.channelId !== expectedChannelId)) return false;
  try {
    const channel = await guild.channels.fetch(cabinet.channelId, { force: true });
    await channel?.delete(reason);
  } catch (error) {
    if (error.code !== 10003) throw error;
  }
  if (!await deleteCabinetRow(guild.id, discordId, cabinet.channelId)) return false;
  await deps.sendLog(guild, new EmbedBuilder().setColor(0xeb5757).setTitle("Удалён личный кабинет")
    .setDescription(formatText("<@{0}> — {1}", [discordId, reason]))).catch(() => null);
  return true;
}

// The profile is shown on demand (the button), nothing to repaint.

function familyRoleIds(guildId) {
  const { verifiedMemberRoleId, multiServer, rpServers } = getGuildConfig(guildId);
  // Existing members can still hold the roles assigned before RP server selection was removed.
  const legacyRoles = multiServer ? (rpServers ?? []).flatMap((server) => server.roleIds ?? []) : [];
  return verifiedMemberRoleId ? [verifiedMemberRoleId, ...legacyRoles] : legacyRoles;
}

async function onMemberRolesChanged(oldMember, newMember) {
  const roles = familyRoleIds(newMember.guild.id);
  if (!roles.length) return;
  const had = roles.some((roleId) => oldMember.roles.cache.has(roleId));
  const has = roles.some((roleId) => newMember.roles.cache.has(roleId));
  if (had && !has) await deleteCabinet(newMember.guild, newMember.id, "Снята роль участника семьи");
}

async function onMemberLeft(member) {
  await deleteCabinet(member.guild, member.id, "Участник покинул сервер");
}

// ---------------------------------------------------------------------------
// Warn notices
// ---------------------------------------------------------------------------

function warnNoticeButtons(messageId, { disabled = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cabinet:warn:remove:${messageId}`).setLabel("Снять варн").setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cabinet:warn:proof:${messageId}`).setLabel("Нужны доп. доказательства").setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`cabinet:warn:remind:${messageId}`).setLabel("Напомнить").setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  );
}


async function postWarnNotice(guild, member, warning, { removalCondition = null, count = null } = {}) {
  const cabinet = await getCabinet(guild.id, member.id);
  if (!cabinet) return null;
  const channel = await fetchChannel(guild, cabinet.channelId);
  if (!channel) return null;
  // Written by whoever gives the warn (the /warn "condition" or the site).
  const condition = removalCondition;
  const active = count ?? (getWarnings(guild.id)[member.id]?.active?.length ?? 0);
  const embed = new EmbedBuilder()
    .setColor(0xeb5757)
    .setTitle("ВЫ ПОЛУЧИЛИ ВАРН")
    .setDescription(formatText("**<@{0}>, вам выдан варн по причине:**\n> {1}", [member.id, clip(warning.reason || "—", 1500)]))
    .addFields(
      { name: "Выдал", value: warning.issuedBy && warning.issuedBy !== "system" ? `<@${warning.issuedBy}>` : "Автомодерация", inline: true },
      { name: "Когда", value: timestamp(warning.issuedAt), inline: true },
      { name: "Активных варнов", value: `${active}/3`, inline: true },
      { name: "Условие снятия", value: clip(condition || "Не указано — уточните у администрации в ветке ниже.", 1024) }
    )
    .setFooter({ text: "Выполните условие и отправьте доказательства в ветку под этим сообщением. Сообщение исчезнет, когда варн снимут." });
  const message = await channel.send({ content: `<@${member.id}>`, embeds: [embed] });
  await message.edit({ components: [warnNoticeButtons(message.id)] }).catch(() => null);
  const thread = await message.startThread({ name: "Снятие варна — доказательства", autoArchiveDuration: 10080 }).catch(() => null);
  await thread?.send({
    content: `<@${member.id}>`,
    embeds: [new EmbedBuilder().setColor(color(guild.id)).setDescription("Отправьте сюда доказательства того, что условие снятия варна выполнено (скриншоты, видео, ссылки). Администрация проверит и снимет варн.")]
  }).catch(() => null);
  await db().query(
    `INSERT INTO warn_notices (guild_id, discord_id, issued_at, channel_id, message_id, thread_id, reason, removal_condition, issued_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [guild.id, member.id, warning.issuedAt, channel.id, message.id, thread?.id ?? null, warning.reason ?? null, removalCondition ?? null, warning.issuedBy ?? null]
  );
  return message;
}

// Never throws, same as onWarnRemoved.
async function onWarnIssued(member, warning, { removalCondition = null, count = null } = {}) {
  await postWarnNotice(member.guild, member, warning, { removalCondition, count }).catch((error) =>
    console.error(`[${member.guild.id}] Warn notice failed:`, error));
  await refreshCabinetProfile(member.guild, member.id).catch(() => null);
}

async function deleteNoticeMessage(guild, notice) {
  const channel = await fetchChannel(guild, notice.channelId);
  if (notice.threadId) {
    const thread = await fetchChannel(guild, notice.threadId);
    await thread?.delete("Варн снят").catch(() => null);
  }
  const message = await channel?.messages.fetch(notice.messageId).catch(() => null);
  await message?.delete().catch(() => null);
  await db().query("DELETE FROM warn_notices WHERE guild_id = $1 AND message_id = $2", [guild.id, notice.messageId]);
}

// After any warn removal: notices whose warn is no longer active go away.
// Never throws: the warn itself is already removed by the time this runs.
async function onWarnRemoved(guild, discordId) {
  try {
    const activeIssuedAt = new Set((getWarnings(guild.id)[discordId]?.active ?? []).map((warning) => warning.issuedAt));
    const notices = await listNotices(guild.id, discordId).catch(() => []);
    for (const notice of notices) {
      if (!activeIssuedAt.has(notice.issuedAt)) await deleteNoticeMessage(guild, notice);
    }
    await refreshCabinetProfile(guild, discordId);
  } catch (error) {
    console.error(`[${guild.id}] Warn notice cleanup failed:`, error);
  }
}

// ---------------------------------------------------------------------------
// Events ("сборы")
// ---------------------------------------------------------------------------

async function callToInterview(guild, application, calledBy, thread = null) {
  const config = getGuildConfig(guild.id);
  const voice = config.interviewVoiceChannelId ? await fetchChannel(guild, config.interviewVoiceChannelId) : null;
  if (!voice) throw new Error("Не выбран голосовой канал для обзвона (Настройки → Каналы).");
  const embed = new EmbedBuilder()
    .setColor(color(guild.id))
    .setTitle("Вас вызвали на обзвон")
    .setDescription(formatText("<@{0}>, администрация вызывает вас на обзвон по заявке **{1}**.\n\nЗаходите в голосовой канал: {2}", [application.userId, application.uid, `<#${voice.id}>`]))
    .addFields({ name: "Вызвал", value: `<@${calledBy}>`, inline: true });
  const link = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Зайти в канал").setURL(`https://discord.com/channels/${guild.id}/${voice.id}`)
  );
  const target = thread ?? (application.channelId ? await fetchChannel(guild, application.channelId) : null);
  await target?.send({ content: `<@${application.userId}>`, embeds: [embed], components: [link] }).catch(() => null);
  const user = await guild.client.users.fetch(application.userId).catch(() => null);
  const dmEmbed = EmbedBuilder.from(embed).setDescription(formatText("Администрация **{0}** вызывает вас на обзвон по заявке **{1}**.\n\nЗаходите в голосовой канал: {2}", [config.familyName || guild.name, application.uid, `<#${voice.id}>`]));
  const dmSent = Boolean(await user?.send({ embeds: [dmEmbed], components: [link] }).catch(() => null));
  await deps.sendLog(guild, new EmbedBuilder().setColor(color(guild.id)).setTitle("Вызов на обзвон")
    .setDescription(formatText("<@{0}> вызвал <@{1}> на обзвон (заявка {2}).", [calledBy, application.userId, application.uid]))).catch(() => null);
  return { dmSent };
}

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

const FEATURE_PREFIXES = ["cabinet:"];

function isFeatureInteraction(interaction) {
  const id = interaction.customId ?? "";
  return FEATURE_PREFIXES.some((prefix) => id.startsWith(prefix));
}

async function replyEphemeral(interaction, content) {
  const payload = { content, embeds: [], components: [], flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
  return interaction.reply(payload);
}

async function handleFeatureInteraction(interaction) {
  const parts = interaction.customId.split(":");
  const [scope, action] = parts;
  const guild = interaction.guild;

  if (scope === "cabinet" && action === "profile" && interaction.isButton()) {
    const memberId = parts[2];
    if (interaction.user.id !== memberId && !memberCan(interaction.member, "cabinets.view")) {
      return replyEphemeral(interaction, "Профиль доступен только владельцу кабинета и администрации.");
    }
    const member = await guild.members.fetch(memberId).catch(() => null);
    const cabinet = await getCabinet(guild.id, memberId);
    if (!member || !cabinet) return replyEphemeral(interaction, "Участник не найден.");
    return interaction.reply({ embeds: [buildProfileEmbed(guild, member, cabinet)], components: [profileButtonsRow(guild.id, memberId)], flags: MessageFlags.Ephemeral });
  }

  if (scope === "cabinet" && action === "history" && interaction.isButton()) {
    const [, , type, memberId] = parts;
    if (interaction.user.id !== memberId && !memberCan(interaction.member, "cabinets.view")) {
      return replyEphemeral(interaction, "Эта история доступна только владельцу кабинета и администрации.");
    }
    const payload = deps.buildProfileHistory(guild.id, type, memberId, interaction.user.id, 0);
    return interaction.reply({ ...payload, flags: (payload.flags ?? 0) | MessageFlags.Ephemeral });
  }

  if (scope === "cabinet" && action === "warn") {
    const [, , kind, messageId] = parts;
    if (!memberCan(interaction.member, "warns.manage")) {
      return replyEphemeral(interaction, "Эти кнопки доступны только администрации.");
    }
    const notice = await getNotice(guild.id, messageId);
    if (!notice) return replyEphemeral(interaction, "Этот варн уже снят или не найден.");

    if (kind === "remove" && interaction.isButton()) {
      return interaction.showModal(new ModalBuilder().setCustomId(`cabinet:warn:remove-submit:${messageId}:${nonce()}`).setTitle("Снять варн").addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId("reason").setLabel("Комментарий (необязательно)")
          .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500).setPlaceholder("Условия снятия выполнены"))
      ));
    }
    if (kind === "remove-submit" && interaction.isModalSubmit()) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const reason = interaction.fields.getTextInputValue("reason").trim() || "Условия снятия выполнены";
      try {
        const count = await deps.removeWarn(guild, { discordUserId: notice.discordId, issuedBy: interaction.user.id, reason, issuedAt: notice.issuedAt });
        const user = await guild.client.users.fetch(notice.discordId).catch(() => null);
        await user?.send({ embeds: [new EmbedBuilder().setColor(0x27ae60).setTitle("С вас снят варн")
          .setDescription(formatText("Варн «{0}» снят администратором <@{1}>. Осталось активных: **{2}/3**.", [clip(notice.reason || "—", 300), interaction.user.id, count]))
          .addFields({ name: "Комментарий", value: clip(reason, 1024) })] }).catch(() => null);
        return interaction.editReply({ content: formatText("Варн снят. У <@{0}> осталось **{1}/3**.", [notice.discordId, count]) });
      } catch (error) {
        return interaction.editReply({ content: error.message });
      }
    }
    if (kind === "proof" && interaction.isButton()) {
      const thread = notice.threadId ? await fetchChannel(guild, notice.threadId) : null;
      await thread?.send({
        content: `<@${notice.discordId}>`,
        embeds: [new EmbedBuilder().setColor(0xf2c94c).setDescription(formatText("<@{0}> просит прислать **дополнительные доказательства** выполнения условия снятия варна.", [interaction.user.id]))]
      }).catch(() => null);
      return replyEphemeral(interaction, "Игрок уведомлён в ветке.");
    }
    if (kind === "remind" && interaction.isButton()) {
      const text = formatText("Напоминание: у вас активный варн «{0}». Условие снятия ещё не выполнено — выполните его и отправьте доказательства в ветку под сообщением о варне.", [clip(notice.reason || "—", 300)]);
      const thread = notice.threadId ? await fetchChannel(guild, notice.threadId) : null;
      await thread?.send({ content: `<@${notice.discordId}>`, embeds: [new EmbedBuilder().setColor(0xf2c94c).setDescription(text)] }).catch(() => null);
      const user = await guild.client.users.fetch(notice.discordId).catch(() => null);
      const dm = await user?.send({ embeds: [new EmbedBuilder().setColor(0xf2c94c).setTitle("Напоминание о варне").setDescription(text)] }).catch(() => null);
      return replyEphemeral(interaction, dm ? "Напоминание отправлено в ЛС и в ветку." : "Напоминание отправлено в ветку (ЛС закрыты).");
    }
  }

  return replyEphemeral(interaction, "Действие не найдено.");
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

// The AFK panel as a message of its own channel: buttons only, the list of
// who's away opens privately ("Список AFK").
function buildAfkStaticPanel(guildId) {
  const embed = new EmbedBuilder()
    .setColor(color(guildId))
    .setTitle("AFK-система")
    .setDescription(
      "Используйте AFK-систему, если вы **остаётесь в игре**, но временно отходите от компьютера. Нажмите **«Уйти в AFK»**, укажите причину и время отсутствия.\n\n" +
      "Вернулись раньше — нажмите **«Вернуться из AFK»**. По окончании времени бот сам уберёт вас из списка и напишет в ЛС. Кто сейчас AFK — кнопка **«Список AFK»**."
    );
  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("afk_panel:start").setLabel("Уйти в AFK").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("afk_panel:return").setLabel("Вернуться из AFK").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("afk_panel:list").setLabel("Список AFK").setStyle(ButtonStyle.Secondary)
    )]
  };
}

module.exports = {
  setupFeatures,
  isFeatureInteraction,
  handleFeatureInteraction,
  // cabinets
  createCabinet,
  deleteCabinet,
  updateCabinet,
  getCabinet,
  listCabinets,
  migrateCabinets,
  syncCabinetPermissions,
  onMemberRolesChanged,
  onMemberLeft,
  characterFromApplications,
  // warns
  onWarnIssued,
  onWarnRemoved,
  // interview
  callToInterview,
  // panels
  buildAfkStaticPanel,
  // for tests
  _internal: { saveCabinet, listNotices, cabinetChannelName }
};
