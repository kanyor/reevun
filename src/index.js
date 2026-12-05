require("dotenv").config();

const crypto = require("node:crypto");
const { startHealthServer } = require("./api");
const { handleDiscordSettings } = require("./discord-settings");
const { memberCan, roleIdsWith } = require("./discord-permissions");
const { T, runWithGuild, variantsOf } = require("./i18n");
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  ContainerBuilder,
  EmbedBuilder,
  AuditLogEvent,
  Events,
  GatewayIntentBits,
  LabelBuilder,
  RadioGroupBuilder,
  CheckboxGroupBuilder,
  MessageFlags,
  ModalBuilder,
  Partials,
  PermissionFlagsBits,
  REST,
  Routes,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle
} = require("discord.js");
const { globalCommands: slashCommandDefinitions, REEVUN_APPLICATION_ID } = require("./register-commands");
const slashCommandNames = new Set(slashCommandDefinitions.map(({ name }) => name));
const { disableRetiredAutomodRules } = require("./native-automod");
const {
  addMemberToDepartment,
  clearDepartedMemberSnapshot,
  closeStorage,
  deleteUserProfile,
  flushStorage,
  getActiveGameAfkSessions,
  getApplications,
  getActiveRoleMute,
  getDepartedMemberSnapshot,
  getDepartmentById,
  getDepartmentsForGuild,
  getGameAfkSession,
  getGuildConfig,
  getRankHistory,
  getSecuritySettings,
  getSupportTickets,
  getUserDb,
  getWarnings,
  initStorage,
  pruneStaleDepartedMemberSnapshots,
  reloadStorage,
  removeGameAfkSession,
  saveApplications,
  saveDepartedMemberSnapshot,
  saveGameAfkSession,
  saveRankHistory,
  saveSupportTickets,
  saveUserRecord,
  saveWarnings,
  syncUserProfile,
  takeExpiredGameAfkSessions,
  getExpiredRoleMutes,
  clearExpiredRoleMute,
  updateDepartmentForGuild,
  updateGuildConfig,
  upsertGuild,
  splitCharacterInfo
} = require("./storage");

const { resolveMessageTemplate } = require("./message-templates");
const features = require("./features");
function msg(guildId, key, vars = {}) {
  return resolveMessageTemplate(guildId, key, vars);
}

const applicationEmojis = require("./application-emojis.json");

const fallbackEmojis = {
  warnings: "⚠️",
  rank_history: "📜",
  notifications_on: "🔔",
  notifications_off: "🔕",
  back: "⬅️",
  forward: "➡️",
  profile: "👤",
  create_ticket: "🎫",
  confirm: "✅",
  cancel: "❌",
  remove: "➖",
  add: "➕",
  loading: "⏳",
  number_1: "1️⃣",
  number_2: "2️⃣",
  number_3: "3️⃣",
  number_4: "4️⃣",
  number_5: "5️⃣",
  number_6: "6️⃣",
  lock: "🔒",
  unlock: "🔓",
  afk_leave: "🌙",
  afk_return: "☀️",
  notice: "ℹ️",
  recruitment: "📋",
  disk: "💾"
};

function applicationEmoji(name) {
  const applicationId = process.env.DISCORD_CLIENT_ID || REEVUN_APPLICATION_ID;
  if (applicationId !== REEVUN_APPLICATION_ID) {
    return { name: fallbackEmojis[name] ?? fallbackEmojis.notice };
  }
  return applicationEmojis[name] ?? applicationEmojis.notice;
}

function applicationEmojiMention(name) {
  const emoji = applicationEmoji(name);
  return emoji.id ? `<:${emoji.name}:${emoji.id}>` : emoji.name;
}

function loadingMessage(text) {
  return `${applicationEmojiMention("loading")} | ${text}`;
}

function successMessage(text) {
  return `${applicationEmojiMention("confirm")} | ${text}`;
}

function errorMessage(text) {
  return `${applicationEmojiMention("cancel")} | ${text}`;
}

function noticeMessage(text) {
  return `${applicationEmojiMention("notice")} | ${text}`;
}

function adminActionResult(title, completed = [], failed = []) {
  const sections = [];
  if (completed.length) {
    sections.push(`**${title}:**\n${completed.map((line) => `• ${line}`).join("\n")}`);
  }
  if (failed.length) {
    sections.push(T("**Не выполнено:**\n{0}", [failed.map((line) => `• ${line}`).join("\n")]));
  }
  const content = sections.join("\n\n") || T("Изменения не применены.");
  return completed.length ? successMessage(content) : noticeMessage(content);
}

function modalCustomId(...parts) {
  return [...parts, crypto.randomBytes(5).toString("hex")].join(":");
}

const pendingConfirmations = new Map();
// "guildId:userId" -> the open AFK panel's interaction (replies stay
// editable for 15 minutes, after which the entry is dropped).
const activeAfkPanels = new Map();
const AFK_PANEL_LIFETIME_MS = 15 * 60 * 1000;
const AFK_PANEL_REFRESH_MS = 60 * 1000;

// Open AFK panels follow who's away without anyone pressing a button. A
// panel showing a confirmation right now is left alone until it's answered.
setInterval(() => {
  const now = Date.now();
  const confirming = new Set(
    [...pendingConfirmations.values()].filter((pending) => pending.expiresAt > now).map((pending) => pending.panelKey)
  );
  const sessionsByGuild = new Map();
  for (const [panelKey, panel] of activeAfkPanels) {
    if (confirming.has(panelKey)) continue;
    const guildId = panel.guildId;
    runWithGuild(guildId, async () => {
      if (!sessionsByGuild.has(guildId)) sessionsByGuild.set(guildId, getActiveGameAfkSessions(guildId));
      await panel.editReply(buildGameAfkPanel(guildId, await sessionsByGuild.get(guildId)));
    }).catch(() => null);
  }
}, AFK_PANEL_REFRESH_MS).unref();

function confirmationPayload(id, text) {
  return {
    content: text,
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`action-confirm:${id}`)
        .setLabel(T("Подтвердить"))
        .setEmoji(applicationEmoji("confirm"))
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`action-cancel:${id}`)
        .setLabel(T("Отменить"))
        .setEmoji(applicationEmoji("cancel"))
        .setStyle(ButtonStyle.Secondary)
    )],
    flags: MessageFlags.Ephemeral
  };
}

function confirmationText(interaction) {
  if (interaction._confirmed) return null;
  if (interaction.isChatInputCommand()) {
    const command = interaction.commandName;
    if (command === "move" && memberCan(interaction.member, "moderation")) {
      return T("Вы уверены, что хотите переместить всех участников из {0} в {1}?", [interaction.options.getChannel("from", true), interaction.options.getChannel("to", true)]);
    }
    return null;
  }
  if (interaction.isButton()) {
    const id = interaction.customId;
    if (id.startsWith("support:close:") && memberCan(interaction.member, "tickets.manage")) {
      const uid = id.slice("support:close:".length);
      const ticket = Object.values(getSupportTickets()).find((item) => item.uid === uid && item.guildId === interaction.guildId);
      // rank_change opens a confirmation modal, warn_removal asks a domain-specific
      // yes/no question instead — both replace the generic confirm step here.
      if (ticket?.requestType === "rank_change" || ticket?.requestType === "warn_removal") return null;
      return T("Вы уверены, что хотите закрыть это обращение?");
    }
    if (id === "game_afk:return") return T("Вы уверены, что хотите вернуться из AFK?");
    return null;
  }
  return null;
}

function confirmedInteraction(original, button) {
  const normalize = (payload) => {
    const normalized = typeof payload === "string" ? { content: payload } : { ...payload };
    delete normalized.flags;
    if (!Object.hasOwn(normalized, "components")) normalized.components = [];
    return normalized;
  };
  return new Proxy(original, {
    get(target, property) {
      if (property === "_confirmed") return true;
      if (property === "reply") return (payload) => button.update(normalize(payload));
      if (property === "deferReply" || property === "deferUpdate") {
        return () => button.update({
          content: loadingMessage(T("Пожалуйста, подождите, действие выполняется...")),
          components: []
        });
      }
      if (property === "editReply") return (payload) => button.editReply(normalize(payload));
      if (property === "followUp") return (payload) => button.editReply(normalize(payload));
      if (property === "showModal") {
        return async (modal) => {
          await button.showModal(modal);
          await button.deleteReply().catch(() => null);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

// inPlace: the question replaces the message the button is on (a panel)
// instead of arriving as a new one; restore() rebuilds that panel if the
// answer is "cancel".
async function requestActionConfirmation(interaction, text, { inPlace = false, restore = null, panelKey = null } = {}) {
  const now = Date.now();
  for (const [pendingId, pending] of pendingConfirmations) {
    if (pending.expiresAt < now) pendingConfirmations.delete(pendingId);
  }
  const id = crypto.randomBytes(8).toString("hex");
  pendingConfirmations.set(id, {
    interaction,
    ownerId: interaction.user.id,
    expiresAt: now + 5 * 60 * 1000,
    restore,
    panelKey
  });
  const payload = confirmationPayload(id, text);
  if (inPlace) {
    delete payload.flags;
    await interaction.update({ ...payload, embeds: [] });
  } else {
    await interaction.reply(payload);
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates
    ],
  partials: [Partials.Channel, Partials.Message, Partials.User],
  // Text people write (answers, reasons, names) is posted by the bot: it
  // never pings @everyone, @here or roles unless a message lists the roles
  // it means to ping.
  allowedMentions: { parse: ["users"], repliedUser: false }
});

// "Повторная заявка после отказа" (dashboard: Recruiting settings): in
// minutes when the dashboard set it so (any unit: minutes to months), else
// the older whole-days setting.
function applicationRetryMinutes(guildId) {
  const config = getGuildConfig(guildId);
  if (Number.isInteger(config.applicationRetryMinutes)) return config.applicationRetryMinutes;
  return (config.applicationRetryDays ?? 0) * 24 * 60;
}

function applicationRetryCooldownMs(guildId) {
  return applicationRetryMinutes(guildId) * 60 * 1000;
}

// "через 10 дн." / "через 2 ч." / "сразу" - how the panel and the rejection
// DM state it, in the largest unit it divides evenly into.
function applicationRetryInText(guildId) {
  const minutes = applicationRetryMinutes(guildId);
  if (minutes <= 0) return T("сразу");
  if (minutes % (30 * 24 * 60) === 0) return T("через {0} мес.", [minutes / (30 * 24 * 60)]);
  if (minutes % (24 * 60) === 0) return T("через {0} дн.", [minutes / (24 * 60)]);
  if (minutes % 60 === 0) return T("через {0} ч.", [minutes / 60]);
  return T("через {0} мин.", [minutes]);
}
const GAME_AFK_SWEEP_INTERVAL_MS = 30 * 1000;
// Only there to pick up rows edited directly in the database - every change
// made through the bot or the site already lives in memory.
const STORAGE_RELOAD_INTERVAL_MS = 5 * 60 * 1000;
// Re-runs the startup routine per guild (panels, role sync, thread repair
// and recovery) so a bot that runs for weeks without a restart keeps
// itself in order.
const GUILD_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
// A departed-member snapshot only gets cleared by a rejoin - long enough to
// cover a real "took a break" return, short enough not to grow forever for
// members who never come back.
const DEPARTED_MEMBER_SNAPSHOT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const DEPARTED_MEMBER_SNAPSHOT_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ROLE_MUTE_SWEEP_INTERVAL_MS = 30 * 1000;
// "guildId:userId" -> until when the bot itself is changing that member's
// rank roles - the member-update handler skips logging those as manual.
const botRankChanges = new Map();
const BOT_RANK_CHANGE_WINDOW_MS = 15_000;

// The server's administration: the owner, members with the Administrator
// permission, holders of "Роли администраторов" or "Доверенные роли
// Администраторов" (dashboard: Security). Role position alone grants no
// access. Every moderation command, admin-panel
// action and application/request review goes through this one check.
// Until the owner finishes the first setup every module is off: the bot
// only answers /settings.
function isModuleEnabled(guildId, module) {
  return moduleStatesOf(guildId)[module] !== false;
}

function moduleStatesOf(guildId) {
  return getGuildConfig(guildId).moduleStates ?? {};
}

function isAdministration(member) {
  if (!member?.guild || !member.roles?.cache) return false;
  if (member.id === member.guild.ownerId) return true;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  const { leadershipRoleIds } = getGuildConfig(member.guild.id);
  const { moderatorRoleIds, trustedAdminRoleIds } = getSecuritySettings(member.guild.id);
  const roles = [...new Set([...leadershipRoleIds, ...moderatorRoleIds, ...trustedAdminRoleIds])]
    .map((roleId) => member.guild.roles.cache.get(roleId))
    .filter(Boolean);
  if (!roles.length) return false;
  if (roles.some((role) => member.roles.cache.has(role.id))) return true;
  return false;
}

// The "Роль рекрута" (dashboard: Recruiting settings) reviews applications
// to join and nothing else; the administration can review them as well.
function isApplicationReviewer(member) {
  if (memberCan(member, "applications.review")) return true;
  if (!member?.guild || !member.roles?.cache) return false;
  const { recruiterRoleId } = getGuildConfig(member.guild.id);
  return Boolean(recruiterRoleId) && member.roles.cache.has(recruiterRoleId);
}

// Who can see application threads and gets pinged on new ones.
function applicationReviewerRoleIds(guildId) {
  const { recruiterRoleId } = getGuildConfig(guildId);
  return [...new Set([...roleIdsWith(guildId, "applications.review"), ...(recruiterRoleId ? [recruiterRoleId] : [])])];
}

function createTicketUid(prefix, ...collections) {
  const alphabet = "0123456789";
  const existingUids = new Set(
    collections.flatMap((items) =>
      Object.values(items).flatMap((item) => [item.uid, item.id].filter(Boolean))
    )
  );
  let uid = "";
  do {
    const code = Array.from(
      { length: 10 },
      () => alphabet[crypto.randomInt(0, alphabet.length)]
    ).join("");
    uid = `${prefix}-${code}`;
  } while (existingUids.has(uid));
  return uid;
}

function applicationButtons(application) {
  const isClosed = ["accepted", "rejected", "closed"].includes(application.status);
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`application:accept:${application.uid}`)
        .setLabel(T("Принять"))
        .setEmoji(applicationEmoji("confirm"))
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isClosed),
      new ButtonBuilder()
        .setCustomId(`application:reject:${application.uid}`)
        .setLabel(T("Отклонить"))
        .setEmoji(applicationEmoji("cancel"))
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isClosed),
      new ButtonBuilder()
        .setCustomId(`application:call:${application.uid}`)
        .setLabel(T("Вызвать на обзвон"))
        .setEmoji(applicationEmoji("notifications_on"))
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isClosed)
    )
  ];
}

function supportTicketButtons(ticket) {
  const isClosed = ticket.status === "closed";
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`support:close:${ticket.uid}`)
        .setLabel(T("Закрыть"))
        .setEmoji(applicationEmoji("lock"))
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(isClosed)
    )
  ];
}

function findApplicationByUid(uid) {
  return Object.entries(getApplications()).find(
    ([, application]) => application.uid === uid
  ) ?? null;
}

function getLatestApplicationForUser(guildId, userId, applications = getApplications()) {
  return Object.values(applications)
    .filter((application) => application.userId === userId && application.guildId === guildId)
    .sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0))[0] ?? null;
}

function applicationStatusLabel(status) {
  const labels = {
    new: T("Новая заявка"),
    in_review: T("На рассмотрении"),
    accepted: T("Принята"),
    rejected: T("Отклонена"),
    closed: T("Закрыто")
  };
  return labels[status] ?? T("Неизвестно");
}

function discordTimestampFromMs(timestampMs, style = "R") {
  return `<t:${Math.floor(timestampMs / 1000)}:${style}>`;
}

// Read-only: a user with no stored record simply has the defaults.
function getUserRecord(userId) {
  const users = getUserDb();
  users[userId] ??= { dmNotifications: true };
  users[userId].dmNotifications ??= true;
  return users[userId];
}

async function updateUserRecord(userId, updater) {
  const record = getUserRecord(userId);
  updater(record);
  await saveUserRecord(userId);
  return record;
}

async function addUserAudit(userId, type, entry) {
  const record = { ...entry, createdAt: entry.createdAt ?? new Date().toISOString() };
  if (type === "warn") {
    const warnings = getWarnings(entry.guildId);
    warnings[userId] ??= { active: [], history: [] };
    warnings[userId].active ??= [];
    warnings[userId].history ??= [];
    warnings[userId].history.push(record);
    await saveWarnings(entry.guildId, warnings, [userId]);
    return;
  }

  const history = getRankHistory(entry.guildId);
  history[userId] ??= [];
  history[userId].push(record);
  await saveRankHistory(entry.guildId, history, [userId]);
}

function profileButtons(guildId, ownerId, targetId) {
  const notificationsEnabled = getUserRecord(targetId).dmNotifications;
  const buttons = [];
  if (isModuleEnabled(guildId, "warnings")) buttons.push(
    new ButtonBuilder().setCustomId(`profile:warn:${ownerId}:${targetId}:0`).setLabel(T("История варнов")).setEmoji(applicationEmoji("warnings")).setStyle(ButtonStyle.Secondary)
  );
  if (isModuleEnabled(guildId, "ranks")) buttons.push(
    new ButtonBuilder().setCustomId(`profile:rank:${ownerId}:${targetId}:0`).setLabel(T("История рангов")).setEmoji(applicationEmoji("rank_history")).setStyle(ButtonStyle.Secondary)
  );
  if (ownerId === targetId) buttons.push(
    new ButtonBuilder()
      .setCustomId(`profile:notify:${ownerId}:${targetId}:0`)
      .setLabel(notificationsEnabled ? T("Уведомления: вкл.") : T("Уведомления: выкл."))
      .setEmoji(applicationEmoji(notificationsEnabled ? "notifications_on" : "notifications_off"))
      .setStyle(notificationsEnabled ? ButtonStyle.Success : ButtonStyle.Danger)
  );
  return new ActionRowBuilder().addComponents(buttons);
}

function profileHistoryEntries(guildId, targetId, type) {
  const source = type === "warn"
    ? (getWarnings(guildId)[targetId]?.history ?? [])
    : (getRankHistory(guildId)[targetId] ?? []);
  return source.map((entry) => ({
    createdAt: entry.createdAt,
    text: type === "warn"
      ? T("{0} варн\nАдминистратор: {1}\nПричина: {2}{3}", [entry.action === "add" ? T("Выдан") : T("Снят"), entry.adminId === "system" ? T("Система") : `<@${entry.adminId}>`, entry.reason ?? T("Не указана"), entry.warnReason ? T("\nВарн: {0}", [entry.warnReason]) : ""])
      : T("Ранг: **{0} → {1}**\nАдминистратор: {2}\nПричина: {3}", [entry.oldRank ?? T("нет"), entry.newRank, entry.adminId === "system" ? T("Система") : `<@${entry.adminId}>`, entry.reason ?? T("Не указана")])
  }));
}

function buildProfileHistory(guildId, type, targetId, ownerId, requestedPage) {
  const titles = { warn: T("История варнов"), rank: T("История рангов") };
  const entries = profileHistoryEntries(guildId, targetId, type).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const pages = Math.max(1, Math.ceil(entries.length / 10));
  const page = Math.min(Math.max(requestedPage, 0), pages - 1);
  const lines = entries.slice(page * 10, page * 10 + 10).map((entry, index) => {
    const timestamp = Date.parse(entry.createdAt);
    const date = Number.isFinite(timestamp) ? `<t:${Math.floor(timestamp / 1000)}:F>` : T("Дата неизвестна");
    return `**${page * 10 + index + 1}. ${date}**\n${entry.text}`;
  });
  const embed = new EmbedBuilder()
    .setColor(systemColor(guildId))
    .setTitle(titles[type])
    .setDescription(lines.join("\n\n") || T("История пока пуста."))
    .setFooter({ text: T("Страница {0}/{1} • Записей: {2}", [page + 1, pages, entries.length]) });
  const components = [];
  if (pages > 1) components.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`profile:${type}:${ownerId}:${targetId}:${page - 1}`).setLabel(T("Назад")).setEmoji(applicationEmoji("back")).setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(`profile:${type}:${ownerId}:${targetId}:${page + 1}`).setLabel(T("Вперёд")).setEmoji(applicationEmoji("forward")).setStyle(ButtonStyle.Secondary).setDisabled(page === pages - 1)
  ));
  components.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`profile:home:${ownerId}:${targetId}:0`).setLabel(T("К профилю")).setEmoji(applicationEmoji("profile")).setStyle(ButtonStyle.Secondary)
  ));
  return embedToComponentPayload(embed, components);
}

// rank_role_ids is {"<rank>": {roleIds: [...], label}} - an
// arbitrary-length, self-describing ladder (any rank count, any labels),
// not a fixed 1-7 structure, since a different family's rank ladder can
// look nothing like this one's.
function rankDefinitionsFor(guildId) {
  return getGuildConfig(guildId).rankRoleIds;
}

function rankOrderFor(guildId) {
  return Object.keys(rankDefinitionsFor(guildId)).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
}

// The rank directly above `rank` in the ladder, or null at the top.
function nextRankFor(guildId, rank) {
  return rankOrderFor(guildId).find((candidate) => candidate > rank) ?? null;
}

// Why a rank-change request can't promote this member, or null if it can.
function rankChangeUnavailableReason(guildId, rank) {
  if (rank === null) return T("Изменение ранга недоступно: участник не в семье.");
  if (nextRankFor(guildId, rank) === null) return T("Изменение ранга недоступно: у участника уже высший ранг.");
  return null;
}

function rankRoleIdsFor(guildId, rank) {
  return rankDefinitionsFor(guildId)[String(rank)]?.roleIds ?? [];
}

// Who may run the action (administration, recruiters) is checked before
// this; here, the people involved: nobody changes the roles of someone at
// or above them (only the owner may), and no role managed by an
// integration is ever given or taken. Which roles are ranks is the owner's
// choice on the dashboard.
async function assertCanManageRankRoles(member, roleIds, actorId) {
  const actor = actorId && await member.guild.members.fetch(actorId).catch(() => null);
  if (!actor) throw new Error(T("Участник не найден на сервере"));
  if (actor.id === member.guild.ownerId) return;
  if (member.id !== actor.id && (member.id === member.guild.ownerId || actor.roles.highest.comparePositionTo(member.roles.highest) <= 0)) {
    throw new Error(T("Нельзя изменять роли участника с ролью не ниже вашей."));
  }
  for (const id of roleIds) {
    const role = member.guild.roles.cache.get(id);
    if (!role || role.managed || role.id === member.guild.id) {
      throw new Error(T("Эту роль нельзя выдать: ею управляет интеграция."));
    }
  }
}

async function syncMemberRankRole(member, rank, actorId) {
  if (!member || !rank) return;
  const definitions = rankDefinitionsFor(member.guild.id);
  const configuredRoles = Object.values(definitions)
    .flatMap((def) => def.roleIds ?? [])
    .map((roleId) => member.guild.roles.cache.get(roleId))
    .filter(Boolean);
  const currentRankRoles = configuredRoles.filter((role) => member.roles.cache.has(role.id));
  // When a rank lists multiple roles, only the first one is ever
  // auto-assigned here. The rest are manual-only markers — an admin grants
  // them by hand and they still count toward that rank, but the bot never
  // adds them on its own. All of them are still removed automatically once
  // the member leaves that rank.
  const targetRoleIds = rankRoleIdsFor(member.guild.id, rank);
  const targetRoles = targetRoleIds
    .map((roleId) => member.guild.roles.cache.get(roleId))
    .filter(Boolean);
  if (!targetRoles.length) throw new Error(T("Роль для {0} ранга не найдена на Discord-сервере.", [rank]));
  const primaryTargetRole = member.guild.roles.cache.get(targetRoleIds[0]);
  const unmanageableRole = [...new Set([...currentRankRoles, ...targetRoles])]
    .find((role) => !role.editable);
  if (unmanageableRole) {
    throw new Error(T("Бот не может управлять ролью «{0}»: роль бота расположена ниже неё.", [unmanageableRole.name]));
  }
  await assertCanManageRankRoles(member, [...new Set([...currentRankRoles, ...targetRoles])].map((role) => role.id), actorId);
  const rankChangeKey = `${member.guild.id}:${member.id}`;
  botRankChanges.set(rankChangeKey, Date.now() + BOT_RANK_CHANGE_WINDOW_MS);
  setTimeout(() => {
    if ((botRankChanges.get(rankChangeKey) ?? 0) <= Date.now()) botRankChanges.delete(rankChangeKey);
  }, BOT_RANK_CHANGE_WINDOW_MS + 1000).unref();

  const targetRoleIdSet = new Set(targetRoles.map((role) => role.id));
  if (primaryTargetRole && !member.roles.cache.has(primaryTargetRole.id)) {
    await member.roles.add(primaryTargetRole);
  }
  for (const role of currentRankRoles) {
    if (!targetRoleIdSet.has(role.id)) await member.roles.remove(role.id);
  }
}

function getRankFromMemberRoles(member) {
  if (!member?.roles?.cache || !member.guild) return null;

  const ranks = Object.entries(rankDefinitionsFor(member.guild.id))
    .filter(([, def]) => (def.roleIds ?? []).some((id) => id && member.roles.cache.has(id)))
    .map(([rank]) => Number.parseInt(rank, 10))
    .filter(Number.isFinite);

  if (!ranks.length) return null;
  return Math.max(...ranks);
}

async function listGuildMembers(guild) {
  if (guild.members.cache.size >= guild.memberCount) {
    return [...guild.members.cache.values()];
  }
  const members = [];
  let after;
  let hasMore = true;

  while (hasMore) {
    const batch = await guild.members.list({ limit: 1000, ...(after ? { after } : {}) });
    members.push(...batch.values());
    if (batch.size < 1000) {
      hasMore = false;
      continue;
    }

    const nextAfter = batch.lastKey();
    if (!nextAfter || nextAfter === after) {
      hasMore = false;
      continue;
    }
    after = nextAfter;
  }

  return members;
}

// A new application or request goes to everyone allowed at once, and whoever
// handles it closes it - there's no owner. This only stops a second click from running the same final action while the
// first is still going (duplicate roles, DMs, log entries); once that action
// finishes the ticket is closed anyway.
const TICKET_ACTION_LOCK_MS = 30_000;
const ticketActionLocks = new Map();

function lockTicketAction(ticketKey) {
  const now = Date.now();
  if ((ticketActionLocks.get(ticketKey) ?? 0) > now) return false;
  ticketActionLocks.set(ticketKey, now + TICKET_ACTION_LOCK_MS);
  return true;
}

// For an action that stopped before closing the ticket, so it can be retried
// right away.
function releaseTicketAction(ticketKey) {
  ticketActionLocks.delete(ticketKey);
}

// Accent color for the bot's "system" (neutral, non-status) embeds and
// containers - configurable per guild via the dashboard. Never used for
// status colors (success/error/warning/info), those stay fixed.
function systemColor(guildId) {
  const hex = getGuildConfig(guildId).systemMessageColor;
  const parsed = hex ? parseInt(String(hex).replace(/^#/, ""), 16) : NaN;
  return Number.isFinite(parsed) ? parsed : 0x000000;
}

function rankDisplayName(guildId, rank) {
  if (!rank) return T("Не в семье");
  return rankDefinitionsFor(guildId)[String(rank)]?.label ?? String(rank);
}

async function getRankFromUser(guild, userId) {
  const member = await guild.members.fetch(userId).catch(() => null);
  return getRankFromMemberRoles(member);
}

// Warn roles are the source of truth for a member's active warn count only
// when the guild actually configured them - with none set there's nothing
// to read, and treating "no role" as "0 warnings" used to wipe every
// member's warnings before each new warn and on every restart.
function hasWarnRoles(guildId) {
  const warnRoleIds = getGuildConfig(guildId).warnRoleIds ?? {};
  return Boolean(warnRoleIds[1] || warnRoleIds[2]);
}

// Active warn count as the bot should act on it: the warn role when roles
// are configured, otherwise the stored warnings.
function activeWarnCount(member) {
  if (!member?.guild) return 0;
  const stored = getWarnings(member.guild.id)[member.id]?.active?.length ?? 0;
  if (hasWarnRoles(member.guild.id)) return warnCountFromRoles(member, stored);
  return stored;
}

// Warn roles exist only for warns 1 and 2 (or just 1), so they can show a
// count only up to the highest configured one: above it (the 3rd warn, or
// the 2nd when only the 1st has a role) the stored count stands - reading
// the roles there would wipe it. Below it the roles win, so an admin adding
// or removing a warn role by hand is picked up.
function warnCountFromRoles(member, stored) {
  const warnRoleIds = getGuildConfig(member.guild.id).warnRoleIds ?? {};
  const highestWithRole = warnRoleIds[2] ? 2 : warnRoleIds[1] ? 1 : 0;
  return stored > highestWithRole ? stored : getWarnCountFromMemberRoles(member);
}

function getWarnCountFromMemberRoles(member) {
  if (!member?.roles?.cache || !member.guild) return 0;

  const warnRoleIds = getGuildConfig(member.guild.id).warnRoleIds;
  for (const warnCount of [2, 1]) {
    const roleId = warnRoleIds[warnCount];
    if (roleId && member.roles.cache.has(roleId)) return warnCount;
  }

  return 0;
}

function normalizeWarningsForRole(userId, warnCount, existingWarnings, guildId) {
  if (warnCount <= 0) return [];

  const current = Array.isArray(existingWarnings) ? existingWarnings.slice(0, warnCount) : [];
  while (current.length < warnCount) {
    current.push({
      reason: "Синхронизация по роли варна",
      issuedBy: client.user?.id ?? "system",
      issuedAt: new Date().toISOString(),
      synced: true,
      guildId
    });
  }

  return current;
}

async function syncWarningsFromMemberRoles(member) {
  if (!member) return 0;
  if (!hasWarnRoles(member.guild.id)) return activeWarnCount(member);

  const warnings = getWarnings(member.guild.id);
  warnings[member.id] ??= { active: [], history: [] };
  warnings[member.id].active ??= [];
  warnings[member.id].history ??= [];
  const warnCount = warnCountFromRoles(member, warnings[member.id].active.length);
  if (warnings[member.id].active.length === warnCount) return warnCount;
  warnings[member.id].active = normalizeWarningsForRole(member.id, warnCount, warnings[member.id].active, member.guild.id);

  await saveWarnings(member.guild.id, warnings, [member.id]);
  return warnCount;
}

async function syncWarnRoles(member, warnCount) {
  if (!member) return;

  const warnRoleIds = getGuildConfig(member.guild.id).warnRoleIds;
  for (const roleId of Object.values(warnRoleIds)) {
    if (roleId && member.roles.cache.has(roleId)) {
      await member.roles.remove(roleId);
    }
  }

  const roleId = warnRoleIds[warnCount];
  if (roleId) await member.roles.add(roleId);
}

// What happens on a member's 3rd active warn - configurable per guild
// (dashboard: Security page, "Роли варнов" block). Defaults to stripping
// every role.
// actorId: whoever issued the 3rd warn - the ban then counts as theirs
// (so a warn the owner was allowed to give can also escalate).
async function applyThirdWarnPunishment(member, auditReason, actorId) {
  const { warnPunishmentMode, warnPunishmentRoleId } = getGuildConfig(member.guild.id);
  if (warnPunishmentMode === "kick") {
    await member.kick(auditReason);
  } else if (warnPunishmentMode === "ban") {
    await applyBan(member, auditReason, actorId);
  } else if (warnPunishmentMode === "assignRole") {
    // Just adds the role - this mode was specced as "assign a role without
    // touching the member's other roles/access" (unlike stripRoles, which
    // deliberately wipes everything), so .set([...]) here would be wrong.
    // With no role chosen it does nothing rather than strip every role.
    if (warnPunishmentRoleId) await member.roles.add(warnPunishmentRoleId, auditReason);
  } else {
    await member.roles.set([], auditReason);
  }
}

// Shared warn-issuance core, used by both the admin panel's warn action and
// automod's "warn" punishment. Caller must already have called
// syncWarningsFromMemberRoles(member) so warnings[member.id] reflects their
// current role-based count. Throws if a warn can't be issued (already at
// 3, or Discord won't let the bot manage them at 2).
// Whether a member holds one of the guild's "Неприкосновенные роли" -
// immune to warns, mutes and auto-moderation kicks/bans from anyone but
// the server owner.
// Part of the "Безопасность" module, like automod and the command cooldown.
function isProtectedMember(member) {
  if (!isModuleEnabled(member.guild.id, "security")) return false;
  const { protectedRoleIds } = getGuildConfig(member.guild.id);
  return protectedRoleIds?.some((roleId) => member.roles.cache.has(roleId)) ?? false;
}

// Who may punish whom. actorId is the member handing out the punishment,
// or "system"/undefined for the bot itself (automod, 3rd-warn escalation).
// - The server owner may punish anyone, protected roles included.
// - Nobody else may punish a protected member.
// - A moderator punishing another moderator needs "Разрешить модераторам с
//   более высокой ролью наказывать модераторов ниже" on, and a higher top
//   role than the target.
async function assertCanPunish(target, actorId, protectedMessage) {
  const guild = target.guild;
  if (actorId && actorId === guild.ownerId) return;
  if (isProtectedMember(target)) throw new Error(protectedMessage);
  if (!actorId || actorId === "system" || !isAdministration(target)) return;
  if (!getSecuritySettings(guild.id).allowHigherModsToModerateLower) {
    throw new Error(T("Модераторов может наказывать только владелец сервера."));
  }
  const actor = await guild.members.fetch(actorId).catch(() => null);
  if (!actor || actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new Error(T("Можно наказывать только модераторов с ролью ниже вашей."));
  }
}

async function issueWarn(member, { reason, issuedBy, removalCondition = null }) {
  await assertCanPunish(member, issuedBy, T("Этот участник защищён от предупреждений."));
  if (moduleStatesOf(member.guild.id).warnings === false) {
    throw new Error(T("Модуль предупреждений отключён на этом сервере"));
  }
  const warnings = getWarnings(member.guild.id);
  warnings[member.id] ??= { active: [], history: [] };
  const current = warnings[member.id].active.length;
  if (current >= 3 || (current === 2 && !member.manageable)) {
    throw new Error(T("Варн выдать нельзя"));
  }
  const issuedAt = new Date().toISOString();
  const warning = { reason, issuedBy, issuedAt, guildId: member.guild.id };
  warnings[member.id].active.push(warning);
  await saveWarnings(member.guild.id, warnings, [member.id]);
  await addUserAudit(member.id, "warn", { action: "add", adminId: issuedBy === "system" ? null : issuedBy, reason, createdAt: issuedAt, guildId: member.guild.id });
  const count = warnings[member.id].active.length;
  if (count < 3) await syncWarnRoles(member, count);
  // A warn from auto-moderation has no administrator to name.
  await dmUser(member, {
    embeds: [new EmbedBuilder().setColor(systemColor(member.guild.id)).setTitle(T("Получен варн")).setDescription(
      issuedBy === "system"
        ? msg(member.guild.id, "warn.automod.dm", { reason, count })
        : msg(member.guild.id, "warn.issued.dm", { reason, count, issuedByLabel: `<@${issuedBy}>` })
    )]
  });
  // The notice in the member's cabinet goes out before a 3rd-warn kick/ban.
  await features.onWarnIssued(member, warning, { removalCondition, count });
  if (count >= 3) {
    await applyThirdWarnPunishment(member, `3/3 варнов. Причина: ${reason}`, issuedBy);
  }
  return count;
}

// Entry point for the dashboard's "issue a warning" action - same
// issueWarn() core the admin panel's warn button uses, just reached over
// HTTP instead of a Discord interaction. Throws (caught by the API layer)
// if the target isn't a current member or issueWarn itself rejects it.
async function issueWarnViaApi(guild, { discordUserId, reason, issuedBy, removalCondition = null }) {
  const member = await guild.members.fetch(discordUserId).catch(() => null);
  if (!member) throw new Error(T("Участник не найден на сервере"));
  await syncWarningsFromMemberRoles(member);
  const count = await issueWarn(member, { reason, issuedBy, removalCondition });
  await sendLog(guild, new EmbedBuilder()
    .setColor(0xeb5757)
    .setTitle(T("Варн выдан через сайт"))
    .setDescription(msg(guild.id, "warn.viaApi.adminlog", {
      memberMention: `<@${member.id}>`,
      count,
      reason,
      adminMention: `<@${issuedBy}>`
    })));
  return count;
}

// The dashboard's warnings pop-up: a member's active warnings (oldest
// first, so an index names the same warning the pop-up shows) and their
// full warn history.
async function listWarningsViaApi(guild, { discordUserId }) {
  const member = await guild.members.fetch(discordUserId).catch(() => null);
  if (member) await syncWarningsFromMemberRoles(member);
  const entry = getWarnings(guild.id)[discordUserId] ?? { active: [], history: [] };
  return {
    discordUserId,
    max: 3,
    active: (entry.active ?? []).map((warning, index) => ({
      index,
      reason: warning.reason ?? null,
      issuedBy: warning.issuedBy ?? "system",
      issuedAt: warning.issuedAt ?? null,
      synced: warning.synced === true
    })),
    history: (entry.history ?? []).map((item) => ({
      action: item.action,
      adminId: item.adminId ?? "system",
      reason: item.reason ?? null,
      warnReason: item.warnReason ?? null,
      createdAt: item.createdAt ?? null
    })).reverse()
  };
}

// The dashboard's "Снять" on a warning - the same removal the Discord admin
// panel's "Снять варн" does (history entry, warn roles re-synced, a log), for
// one chosen active warning or, without an index, the latest.
async function removeWarnViaApi(guild, { discordUserId, issuedBy, reason, index = null, issuedAt = null }) {
  if (moduleStatesOf(guild.id).warnings === false) {
    throw new Error(T("Модуль предупреждений отключён на этом сервере"));
  }
  const member = await guild.members.fetch(discordUserId).catch(() => null);
  if (!member) throw new Error(T("Участник не найден на сервере"));
  await syncWarningsFromMemberRoles(member);
  const warnings = getWarnings(guild.id);
  warnings[member.id] ??= { active: [], history: [] };
  const active = warnings[member.id].active;
  if (!active.length) throw new Error(T("У участника нет активных предупреждений."));
  const position = issuedAt ? active.findIndex((warning) => warning.issuedAt === issuedAt) : index == null ? active.length - 1 : index;
  if (!Number.isInteger(position) || position < 0 || position >= active.length) {
    throw new Error(T("Предупреждение не найдено - список изменился, обновите страницу."));
  }
  const count = active.length - 1;
  // The warn role first: while the member still holds it, the next sync
  // from roles would bring the warning straight back - so if Discord won't
  // let the bot change it, nothing is removed and the site is told why.
  try {
    await syncWarnRoles(member, count);
  } catch (error) {
    console.error(`[${guild.id}] Warn role sync on removal failed:`, error);
    throw new Error(T("Не удалось снять роль варна: роль бота должна быть выше ролей варнов, и у него должно быть право «Управлять ролями»."));
  }
  const [removed] = active.splice(position, 1);
  await saveWarnings(guild.id, warnings, [member.id]);
  await addUserAudit(member.id, "warn", { action: "remove", adminId: issuedBy, reason, warnReason: removed.reason, guildId: guild.id });
  // The notice cleanup and the log line don't hold the answer back: done
  // after it, so a slow channel can't make the site time out on a removal
  // that already happened.
  void (async () => {
    await features.onWarnRemoved(guild, member.id);
    await sendLog(guild, new EmbedBuilder()
      .setColor(0x27ae60)
      .setTitle(issuedAt ? T("Варн снят") : T("Варн снят через сайт"))
      .setDescription(T("<@{0}> снял варн у <@{1}>, осталось **{2}/3**.", [issuedBy, member.id, count]))
      .addFields(
        { name: T("Причина снятия"), value: String(reason).slice(0, 1024) },
        { name: T("Причина варна"), value: String(removed.reason ?? "—").slice(0, 1024) }
      ));
  })().catch((error) => console.error(`[${guild.id}] Warn removal log failed:`, error));
  return count;
}

// Entry point for the dashboard's rank drag-and-drop - same
// syncMemberRankRole core the admin panel's rank
// buttons use, just set to an arbitrary target rank instead of only
// stepping one tier up or down.
async function setMemberRankViaApi(guild, { memberId, rank, reason, issuedBy }) {
  const member = await guild.members.fetch(memberId).catch(() => null);
  if (!member) throw new Error(T("Участник не найден на сервере"));
  if (!rankOrderFor(guild.id).includes(rank)) throw new Error(T("Такого ранга нет в лестнице рангов"));
  const oldRank = getRankFromMemberRoles(member);
  if (oldRank === rank) return { oldRank, newRank: rank };
  await syncMemberRankRole(member, rank, issuedBy);
  await addUserAudit(member.id, "rank", { oldRank, newRank: rank, adminId: issuedBy, reason, guildId: guild.id });
  await dmUser(member, {
    embeds: [new EmbedBuilder().setColor(systemColor(guild.id)).setTitle(T("Ваш ранг изменён"))
      .setDescription(`**${rankDisplayName(guild.id, oldRank)} → ${rankDisplayName(guild.id, rank)}**`)
      .addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${issuedBy}>` })]
  }).catch(() => null);
  await sendLog(guild, new EmbedBuilder()
    .setColor(0xf2c94c)
    .setTitle(T("Ранг изменён через сайт"))
    .setDescription(`<@${member.id}> — **${rankDisplayName(guild.id, oldRank)} → ${rankDisplayName(guild.id, rank)}**`)
    .addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${issuedBy}>` }));
  return { oldRank, newRank: rank };
}

// Strips every configured rank role the member holds - "no rank" isn't
// itself a rank with a role to assign, so this can't reuse
// syncMemberRankRole(member, rank), which requires a truthy target rank.
async function removeMemberRankViaApi(guild, { memberId, reason, issuedBy }) {
  const member = await guild.members.fetch(memberId).catch(() => null);
  if (!member) throw new Error(T("Участник не найден на сервере"));
  const oldRank = getRankFromMemberRoles(member);
  if (oldRank == null) return { oldRank: null };
  const definitions = rankDefinitionsFor(guild.id);
  const configuredRoles = Object.values(definitions)
    .flatMap((def) => def.roleIds ?? [])
    .map((roleId) => guild.roles.cache.get(roleId))
    .filter(Boolean);
  const currentRankRoles = configuredRoles.filter((role) => member.roles.cache.has(role.id));
  const unmanageableRole = currentRankRoles.find((role) => !role.editable);
  if (unmanageableRole) throw new Error(T("Бот не может управлять ролью «{0}»: роль бота расположена ниже неё.", [unmanageableRole.name]));
  await assertCanManageRankRoles(member, currentRankRoles.map((role) => role.id), issuedBy);
  for (const role of currentRankRoles) {
    await member.roles.remove(role.id);
  }
  await addUserAudit(member.id, "rank", { oldRank, newRank: null, adminId: issuedBy, reason, guildId: guild.id });
  await dmUser(member, {
    embeds: [new EmbedBuilder().setColor(systemColor(guild.id)).setTitle(T("Ваш ранг снят"))
      .addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${issuedBy}>` })]
  }).catch(() => null);
  await sendLog(guild, new EmbedBuilder()
    .setColor(0xf2c94c)
    .setTitle(T("Ранг снят через сайт"))
    .setDescription(T("<@{0}> — было **{1}**", [member.id, rankDisplayName(guild.id, oldRank)]))
    .addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${issuedBy}>` }));
  return { oldRank, newRank: null };
}

// Ban resolution for the 3rd-warn
// escalation: a real Discord ban by default, or - if the guild configured
// a ban role instead - just assigning that role without removing the
// member from the server.
async function applyBan(member, reason, actorId) {
  await assertCanPunish(member, actorId, T("Этот участник защищён от бана."));
  const { banMode, banRoleId, banDeleteMessages } = getSecuritySettings(member.guild.id);
  if (banMode === "role") {
    if (!banRoleId || !member.guild.roles.cache.has(banRoleId)) {
      throw new Error(T("Роль бана не настроена или больше не существует на сервере."));
    }
    await member.roles.add(banRoleId, reason);
  } else {
    await member.ban({ reason, ...(banDeleteMessages ? { deleteMessageSeconds: 24 * 60 * 60 } : {}) });
  }
}

function applicationTitle(application) {
  return T("Заявка на вступление | {0}", [application.uid ?? T("без UID")]);
}

function supportTicketTitle(ticket) {
  return `${supportTypeTitle()} | ${ticket.uid ?? T("без UID")}`;
}

function buildApplicationMessagePayload(application, user = null) {
  const closed = ["accepted", "rejected", "closed"].includes(application.status);
  const value = (input) => String(input || T("Не указано")).slice(0, 500);
  const answersText = application.customAnswers?.length
    ? application.customAnswers.map((answer) => `**${answer.label}:** ${value(answer.value)}`).join("\n")
    : T("**OOC возраст:** {0}\n", [value(application.oocAge)]) +
      T("**Почему хочет вступить:** {0}\n", [value(application.reason)]) +
      T("**Ссылка на скриншот со списком персонажей:** {0}", [value(application.charactersLink)]);
  // A general application (no department picked, requestType "general")
  // gets departmentName defaulted to the literal "семью" - not a real
  // department, so it shouldn't get its own line at all. Only a genuine
  // department pick shows one, labeled "Отдел" rather than "Состав".
  const departmentLine =
    application.requestType !== "general" && application.departmentName
      ? T("\nОтдел: **{0}**", [application.departmentName])
      : "";
  const serverLine = application.rpServerLabel ? T("\nСервер: **{0}**", [application.rpServerLabel]) : "";
  const container = new ContainerBuilder()
    .setAccentColor(systemColor(application.guildId))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${applicationTitle(application)}\n` +
        T("Статус: **{0}**", [applicationStatusLabel(application.status)]) +
        departmentLine +
        serverLine
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        T("**Кандидат:** {0}<@{1}>\n", [user ? `${user.tag} · ` : "", application.userId]) +
        `**Discord ID:** ${application.userId}\n` +
        T("**IC имя / уровень / Static ID:** {0}\n", [value(application.characterInfo)]) +
        answersText
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `-# ${applicationReviewerRoleIds(application.guildId).map((roleId) => `<@&${roleId}>`).join(" · ")}`
      )
    );
  if (!closed) container.addActionRowComponents(...applicationButtons(application));
  return {
    content: null,
    embeds: [],
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { roles: applicationReviewerRoleIds(application.guildId) }
  };
}

function buildApplicationDmEmbed(application, title, description, color, fields = []) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .addFields(fields)
    ;
}

function embedToComponentPayload(embed, actionRows = []) {
  return {
    content: null,
    embeds: [embed],
    components: actionRows,
    allowedMentions: { parse: [], users: [], roles: [] }
  };
}

// Shared between the panel itself (always visible there) and the "О
// системе" button's ephemeral reply (a quick-reference popup for anyone
// who dismissed the panel text already). The server line comes from the
// dashboard's own Settings page (project/server pick) - "—" if the owner
// hasn't set one yet.
// Age/review-time lines fall back to these defaults until the family
// configures its own criteria on the dashboard (Settings > "Критерии для
// вступления") - purely informational, the bot never validates against them.
function applicationInfoText(guildId) {
  const config = getGuildConfig(guildId);

  const ageLine = config.joinCriteriaAgeMin || config.joinCriteriaAgeMax
    ? config.joinCriteriaAgeMin && config.joinCriteriaAgeMax
      ? T("• Возраст — **от {0} до {1} лет**.\n", [config.joinCriteriaAgeMin, config.joinCriteriaAgeMax])
      : config.joinCriteriaAgeMin
        ? T("• Возраст — **от {0} лет**.\n", [config.joinCriteriaAgeMin])
        : T("• Возраст — **до {0} лет**.\n", [config.joinCriteriaAgeMax])
    : T("• Возраст — **от 16 лет**, возможны исключения.\n");

  const reviewTimeLine = config.joinCriteriaReviewTime
    ? T("• Рассмотрение анкеты занимает **{0}**.\n", [config.joinCriteriaReviewTime])
    : T("• В среднем анкета рассматривается в течение **24 часов**.\n");

  const notesLine = config.joinCriteriaNotes ? `• ${config.joinCriteriaNotes}\n` : "";

  return (
    T("### Что важно знать перед подачей\n") +
    ageLine +
    reviewTimeLine +
    notesLine +
    T("• Если нужный состав недоступен — набор в него временно закрыт.\n\n") +
    T("### После подачи заявки\n") +
    T("• Заявка будет направлена администрации на рассмотрение.\n") +
    T("• Следите за личными сообщениями и не закрывайте ЛС от сервера.\n") +
    T("• Отвечайте в анкете развёрнуто — это ускорит рассмотрение.\n\n") +
    T("### Повторная подача\n") +
    T("После отклонения новую заявку можно подать **{0}**.", [applicationRetryInText(guildId)])
  );
}

// The "О системе" button - explains how review actually works, for
// someone who's never dealt with the bot before. Deliberately no
// technical detail (channels, buttons, statuses) - just what happens and
// in what order.
// Department-driven: any department configured for this guild becomes an
// application section (name, open/closed, everything editable from the
// dashboard). A guild with zero departments
// (new, or departments explicitly disabled) gets one generic "apply to
// the family" button instead of a section picker.
// A department with its own questions asks those; every other application
// (including the no-department flow) asks the guild's standard questions.
function applicationQuestionsFor(guildId, department) {
  return department?.questions?.length ? department.questions : getGuildConfig(guildId).standardQuestions;
}

function isFamilyRecruitmentOpen(guildId) {
  return getGuildConfig(guildId).recruitmentOpen !== false;
}

async function buildApplicationPanel(guildId) {
  const departments = await getDepartmentsForGuild(guildId);
  const useDepartments = departments.length > 0;
  const openDepartments = departments.filter((d) => d.recruitmentOpen);

  const status = (open) =>
    T("{0} | Набор {1}", [applicationEmojiMention(open ? "unlock" : "lock"), open ? T("открыт") : T("закрыт")]);

  let recruitmentStatus;
  let actionComponent = null;

  // Applications to join aren't part of the "Обращения" module: recruiting
  // is opened and closed on its own (recruitmentOpen, departments).
  if (!useDepartments && !isFamilyRecruitmentOpen(guildId)) {
    recruitmentStatus = T("### Статус набора\n{0} | Набор в семью закрыт", [applicationEmojiMention("lock")]);
  } else if (useDepartments) {
    recruitmentStatus = openDepartments.length === 0
      ? T("### Статус набора\n{0} | Набор закрыт во все составы", [applicationEmojiMention("lock")])
      : T("### Статус набора\n{0}", [departments.map((d) => `**${d.name}:** ${status(d.recruitmentOpen)}`).join("\n")]);
    if (openDepartments.length > 0) {
      const select = new StringSelectMenuBuilder()
        .setCustomId("application:start")
        .setPlaceholder(T("Подать заявку"));
          openDepartments.slice(0, 25).forEach((department, i) => {
        select.addOptions({
          label: T("Заявка в {0}", [department.name]).slice(0, 100),
          emoji: applicationEmoji(`number_${i + 1}`),
          value: String(department.id)
        });
      });
      actionComponent = select;
    }
  } else {
    recruitmentStatus = T("### Статус набора\n{0} | Приём заявок открыт", [applicationEmojiMention("unlock")]);
    actionComponent = [
      new ButtonBuilder()
        .setCustomId("application:start:general")
        .setLabel(T("Подать заявку в семью"))
        .setEmoji(applicationEmoji("recruitment"))
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("application:info")
        .setLabel(T("О системе"))
        .setEmoji(applicationEmoji("notice"))
        .setStyle(ButtonStyle.Secondary)
    ];
  }

  const familyName = getGuildConfig(guildId).familyName || client.guilds.cache.get(guildId)?.name || T("семью");
  const container = new ContainerBuilder()
    .setAccentColor(systemColor(guildId))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        T("## Оформление заявки в {0}\n", [familyName]) +
        T("Выберите состав и заполните анкету для рассмотрения руководством.")
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        recruitmentStatus
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(applicationInfoText(guildId))
    );

  if (actionComponent) {
    container
      .addSeparatorComponents(
        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
      )
      .addActionRowComponents(new ActionRowBuilder().addComponents(...[].concat(actionComponent)));
  }

  return {
    content: null,
    embeds: [],
    components: [container],
    flags: MessageFlags.IsComponentsV2
  };
}

function supportTypeTitle() {
  return T("Обращение");
}

// The guild's configured request types (dashboard: Settings > request
// settings), including disabled ones so existing tickets keep their label.
function findSupportType(guildId, type) {
  return getGuildConfig(guildId).supportTypes.find((entry) => entry.id === type) ?? null;
}

function supportRequestTypeLabel(guildId, type) {
  if (!type) return T("Не указано");
  return findSupportType(guildId, type)?.label ?? T("Неизвестный тип");
}

// The requests channel: a card with the request types in a menu right on
// it - picking one opens that type's form (the member's own access is
// checked then). The menu's id stays "support:create" so the panel is found
// and refreshed, and the module/cooldown rules apply to it. (The profile
// lives in each member's personal channel, AFK in its own channel - see
// features.js.)
function buildSupportPanel(guildId) {
  const enabled = isModuleEnabled(guildId, "tickets");
  const types = getGuildConfig(guildId).supportTypes
    .filter((type) =>
      type.enabled !== false &&
      !(type.id === "warn_removal" && !isModuleEnabled(guildId, "warnings")) &&
      !(type.id === "rank_change" && !isModuleEnabled(guildId, "ranks"))
    )
    .slice(0, 25);
  const select = new StringSelectMenuBuilder()
    .setCustomId("support:create")
    .setPlaceholder(T("Выберите тип заявки"))
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(!enabled || types.length === 0)
    .addOptions(
      types.length
        ? types.map((type, index) => ({
          label: type.label.slice(0, 100),
          value: type.id,
          ...(SUPPORT_TYPE_OPTION_EMOJIS[index] ? { emoji: SUPPORT_TYPE_OPTION_EMOJIS[index] } : {})
        }))
        : [{ label: T("Нет доступных типов"), value: "none" }]
    );
  const container = new ContainerBuilder()
    .setAccentColor(systemColor(guildId))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### ${applicationEmojiMention("create_ticket")} ${T("Обращения")}\n` +
        T("Нужна помощь администрации, хотите повышение, отпуск или снять варн? Выберите тип заявки ниже и опишите ситуацию — бот откроет приватную ветку, где ответит администрация.")
      )
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
    .addActionRowComponents(new ActionRowBuilder().addComponents(select));
  return { content: null, embeds: [], components: [container], flags: MessageFlags.IsComponentsV2 };
}

// The dashboard's "Условия снятия варнов" as an embed field, or null when
// none are set - the section is then left out instead of saying it's empty.
function warnRemovalConditionsField(guildId, name) {
  const conditions = getGuildConfig(guildId).warnRemovalConditions ?? [];
  return conditions.length ? { name, value: conditions.map((line) => `• ${line}`).join("\n") } : null;
}

// The dashboard's "Условия повышения" as bullet lines, or null when none are set.
function rankUpConditionsText(guildId) {
  const conditions = getGuildConfig(guildId).rankUpConditions ?? [];
  return conditions.length ? conditions.map((line) => `• ${line}`).join("\n") : null;
}

// Personal cabinet → "Варны": what warns are, the member's own count and
// how to get one removed.
function buildWarningsInfo(member) {
  const guildId = member.guild.id;
  const embed = new EmbedBuilder()
    .setColor(systemColor(guildId))
    .setTitle(T("Варны"))
    .setDescription(
      T("Варн — это предупреждение за нарушение правил сервера. Его выдаёт администрация, а активные варны видны в вашем профиле.") +
      " " + thirdWarnPunishmentText(guildId) + "\n\n" +
      T("У вас сейчас: **{0}/3**.", [activeWarnCount(member)])
    )
  const conditions = warnRemovalConditionsField(guildId, T("Как снять варн"));
  if (conditions) embed.addFields(conditions);
  return { embeds: [embed], flags: MessageFlags.Ephemeral };
}

// What the 3rd active warn does on this server - matches the Settings
// page's "punishment for the 3rd warn" choice.
function thirdWarnPunishmentText(guildId) {
  switch (getGuildConfig(guildId).warnPunishmentMode) {
    case "kick": return T("При третьем активном варне участник исключается с Discord-сервера.");
    case "ban": return T("При третьем активном варне участник получает бан.");
    case "assignRole": {
      // Without a role picked the bot falls back to stripping roles (see
      // applyThirdWarnPunishment), so the text does too.
      const roleId = getGuildConfig(guildId).warnPunishmentRoleId;
      if (roleId) return T("При третьем активном варне участнику выдаётся роль <@&{0}>.", [roleId]);
    }
    // falls through
    default: return T("При третьем активном варне с участника снимаются все роли на Discord-сервере.");
  }
}

// Recruitment switch (admin panel "Составы" and /recruitment), visible only
// to the person using it. Without departments it toggles the family-wide
// recruitment; with departments it first asks which one. Each view shows
// the current state and both buttons.
async function buildRecruitmentPayload(guildId, selectedDepartmentId = null) {
  const departments = await getDepartmentsForGuild(guildId);
  const status = (open) => (open ? T("открыт") : T("закрыт"));
  const buttons = (target) => new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`recruitment:set:${target}:1`).setLabel(T("Открыть набор")).setEmoji(applicationEmoji("unlock")).setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`recruitment:set:${target}:0`).setLabel(T("Закрыть набор")).setEmoji(applicationEmoji("lock")).setStyle(ButtonStyle.Secondary)
  );
  const embed = new EmbedBuilder().setColor(systemColor(guildId)).setTitle(T("Управление набором"));
  if (!departments.length) {
    return {
      embeds: [embed.setDescription(T("Набор в семью сейчас **{0}**.", [status(isFamilyRecruitmentOpen(guildId))]))],
      components: [buttons("family")],
      flags: MessageFlags.Ephemeral
    };
  }
  const selected = departments.find((department) => String(department.id) === String(selectedDepartmentId)) ?? null;
  const select = new StringSelectMenuBuilder()
    .setCustomId("recruitment:pick")
    .setPlaceholder(T("Выберите отдел"))
    .addOptions(departments.slice(0, 25).map((department) => ({
      label: department.name.slice(0, 100),
      value: String(department.id),
      description: T("Сейчас набор {0}", [status(department.recruitmentOpen)]),
      default: selected ? department.id === selected.id : false
    })));
  const components = [new ActionRowBuilder().addComponents(select)];
  if (selected) components.push(buttons(selected.id));
  return {
    embeds: [embed.setDescription(selected
      ? T("Набор в **{0}** сейчас **{1}**.", [selected.name, status(selected.recruitmentOpen)])
      : T("Выберите отдел, чтобы открыть или закрыть в него набор."))],
    components,
    flags: MessageFlags.Ephemeral
  };
}

function gameAfkTimestamp(value, style = "R") {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    ? `<t:${Math.floor(milliseconds / 1000)}:${style}>`
    : T("время не определено");
}

const AFK_LOOKUP_TIMEOUT = Symbol("afk-lookup-timeout");

async function getGameAfkSessionQuick(guildId, userId, timeoutMs = 750) {
  let timer;
  try {
    return await Promise.race([
      getGameAfkSession(guildId, userId).catch(() => AFK_LOOKUP_TIMEOUT),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(AFK_LOOKUP_TIMEOUT), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildGameAfkPanel(guildId, sessions = []) {
  // Who's away, until when and why - kept within Discord's 1024-character
  // field limit, the rest summed up in a last line.
  const lines = sessions.map((session) =>
    T("• <@{0}> — вернётся {1} ({2}): {3}", [
      session.userId, gameAfkTimestamp(session.expiresAt), gameAfkTimestamp(session.expiresAt, "t"),
      String(session.reason ?? "").replace(/\s+/g, " ").slice(0, 100)
    ])
  );
  // Room is kept for the "…and N more" line.
  const shown = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > 1024 - 40) break;
    shown.push(line);
    length += line.length + 1;
  }
  if (shown.length < lines.length) shown.push(T("…и ещё {0}", [lines.length - shown.length]));
  const activeList = shown.join("\n") || T("Никто сейчас не в AFK.");

  const embed = new EmbedBuilder()
    .setColor(systemColor(guildId))
    .setTitle(T("AFK-система"))
    .setDescription(
      T("Используйте AFK-систему, если вы **остаётесь в игре**, но временно отходите от компьютера. Нажмите **«Уйти в AFK»**, укажите причину и время отсутствия — они будут видны в этой панели. Список обновляется каждую минуту.\n\n") +
      T("Если вернулись раньше — нажмите **«Вернуться из AFK»**. По окончании времени бот автоматически уберёт вас из списка и отправит уведомление в ЛС.")
    )
    .addFields({ name: T("Сейчас в AFK"), value: activeList });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("game_afk:start")
      .setLabel(T("Уйти в AFK"))
      .setEmoji(applicationEmoji("afk_leave"))
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("game_afk:return")
      .setLabel(T("Вернуться из AFK"))
      .setEmoji(applicationEmoji("afk_return"))
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    content: null,
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [], users: [], roles: [] }
  };
}

function buildGameAfkModal(guildId, scope = "game_afk") {
  const maxHours = getGuildConfig(guildId).afkMaxHours;
  const modal = new ModalBuilder()
    .setCustomId(modalCustomId(scope, "start-submit"))
    .setTitle(T("Уйти в AFK"));
  const reason = new TextInputBuilder()
    .setCustomId("reason")
    .setLabel(T("Причина"))
    .setPlaceholder(T("Кратко укажите, почему вы отходите"))
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(2)
    .setMaxLength(500)
    .setRequired(true);
  const duration = new TextInputBuilder()
    .setCustomId("duration")
    .setLabel(T("Длительность в часах (максимум {0})", [maxHours]))
    .setPlaceholder(T("Например: 1 или 0,5"))
    .setStyle(TextInputStyle.Short)
    .setMaxLength(4)
    .setRequired(true);
  modal.addComponents(
    new ActionRowBuilder().addComponents(reason),
    new ActionRowBuilder().addComponents(duration)
  );
  return modal;
}

function isValidLinkUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// departmentId is null for the generic (no-department) apply flow - the
// modal's customId carries "general" in that slot instead of a real id, so
// the submit handler downstream can tell the two apart.
// The character field (IC name / level / Static ID by default) is always
// present. That leaves at most 4 of Discord's 5-field modal cap for a
// department's own custom questions (the caller passes a department's own,
// or the guild's standard ones).
function buildApplicationModal(departmentId, departmentName, questions = [], characterQuestion = {}) {
  const modal = new ModalBuilder()
    .setCustomId(modalCustomId("family_application", departmentId ?? "general"))
    .setTitle(T("Заявка в {0}", [departmentName]).slice(0, 45));

  const rows = [buildQuestionField("character", {
    label: characterQuestion.label || T("IC имя / уровень персонажа / Static ID"),
    placeholder: characterQuestion.placeholder,
    style: "short",
    required: true
  })];
  const customQuestions = Array.isArray(questions) ? questions.slice(0, 4) : [];
  customQuestions.forEach((question, index) => rows.push(buildQuestionField(`q${index}`, question)));
  modal.addComponents(...rows);
  return modal;
}

// A choice question needs at least two options; anything else falls back to a
// plain text box so a half-configured question never breaks the whole form.
function isChoiceQuestion(question) {
  return ["select", "radio", "checkbox"].includes(question.style) &&
    Array.isArray(question.options) && question.options.length >= 2;
}

// One modal field for a question: a text box, a dropdown, one-of-several radio
// buttons or several-of-several checkboxes. Choice answers travel as the
// option's position, so the option text can be anything.
function buildQuestionField(customId, question, { maxLength } = {}) {
  const required = question.required !== false;
  const hint = question.placeholder ? String(question.placeholder).slice(0, 100) : "";
  if (isChoiceQuestion(question)) {
    const field = new LabelBuilder().setLabel(String(question.label).slice(0, 45));
    const options = question.options.slice(0, 10).map((text, index) => ({ label: String(text).slice(0, 100), value: String(index) }));
    if (question.style === "select") {
      const select = new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setRequired(required)
        .setMinValues(required ? 1 : 0)
        .setMaxValues(1)
        .addOptions(options);
      if (hint) select.setPlaceholder(hint);
      return field.setStringSelectMenuComponent(select);
    }
    if (hint) field.setDescription(hint);
    if (question.style === "radio") {
      return field.setRadioGroupComponent(new RadioGroupBuilder().setCustomId(customId).setRequired(required).addOptions(options));
    }
    return field.setCheckboxGroupComponent(
      new CheckboxGroupBuilder().setCustomId(customId).setRequired(required).setMinValues(required ? 1 : 0).setMaxValues(options.length).addOptions(options)
    );
  }
  // Plain text stays on the classic ActionRow+TextInput shape (proven,
  // unchanged for years) rather than the newer Label wrapper above, which
  // only choice-style fields actually need (a select/radio/checkbox group
  // can't go in a modal any other way).
  const input = new TextInputBuilder()
    .setCustomId(customId)
    .setLabel(String(question.label).slice(0, 45))
    .setStyle(question.style === "paragraph" ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(required);
  if (maxLength) input.setMaxLength(maxLength);
  if (hint) input.setPlaceholder(hint);
  return new ActionRowBuilder().addComponents(input);
}

// Render the selected choices or the submitted text.
function readQuestionAnswer(fields, customId, question) {
  if (isChoiceQuestion(question)) {
    const pick = (value) => question.options[Number(value)] ?? "";
    if (question.style === "select") return pick(fields.getStringSelectValues(customId)[0]);
    if (question.style === "radio") {
      const value = fields.getRadioGroup(customId);
      return value == null ? "" : pick(value);
    }
    return fields.getCheckboxGroup(customId).map(pick).filter(Boolean).join(", ");
  }
  return fields.getTextInputValue(customId).trim();
}

// Rejects an open application: records the decision, updates its card,
// removes the announcement, tells the applicant, logs it and closes the
// thread. Used by the "Reject" button.
async function rejectApplication(guild, thread, applicationKey, application, { reason, decidedBy }) {
  const applications = getApplications();
  application.status = "rejected";
  application.closedBy = decidedBy;
  application.closedAt = new Date().toISOString();
  application.updatedAt = application.closedAt;
  application.decisionReason = reason;
  applications[applicationKey] = application;
  const announcementRemoved = await deleteApplicationAnnouncement(guild, application);
  if (announcementRemoved) {
    application.announcementChannelId = null;
    application.announcementMessageId = null;
  }
  await saveApplications(applications, guild.id);

  const user = await guild.client.users.fetch(application.userId).catch(() => null);
  if (thread && application.messageId) {
    const message = await thread.messages.fetch(application.messageId).catch(() => null);
    if (message) {
      await message.edit(buildApplicationMessagePayload(application, user)).catch(() => null);
    }
  }
  await dmUserEmbed(
    user,
    buildApplicationDmEmbed(
      application,
      T("Заявка {0} отклонена", [application.uid]),
      msg(guild.id, "application.rejected.dm", { retryIn: applicationRetryInText(guild.id) }),
      0xeb5757
    )
  );
  await sendLog(
    guild,
    new EmbedBuilder()
      .setColor(0xeb5757)
      .setTitle(T("Заявка отклонена | {0}", [application.uid]))
      .setDescription(msg(guild.id, "application.rejected.adminlog", {
        adminMention: `<@${decidedBy}>`,
        applicantMention: `<@${application.userId}>`,
        reason,
        channel: thread ? String(thread) : "—"
      }))
  );
  if (!thread) return;
  await thread.send(
    successMessage(msg(guild.id, "application.rejected.channel.notice", {
      uid: application.uid,
      adminMention: `<@${decidedBy}>`
    }))
  );
  if (!await closeApplicationThread(thread, "Заявка отклонена")) {
    throw new Error(T("Заявка отклонена, но ветку не удалось закрыть"));
  }
}

// Internal maintenance uses the same decision path as Discord, with identity
// and status preconditions so a stale request cannot reject another decision.
async function rejectApplicationViaApi(guild, { uid, reason, expectedUserId, expectedStatus }) {
  const entry = findApplicationByUid(uid);
  if (!entry || entry[1].guildId !== guild.id) return { status: 404, body: { error: "Application not found" } };
  const [key, application] = entry;
  if (application.userId !== expectedUserId) return { status: 409, body: { error: "Applicant changed" } };
  if (!lockTicketAction(key)) return { status: 409, body: { error: "Application is busy" } };
  try {
    if (application.status === "rejected" && application.decisionReason === reason) {
      return { status: 200, body: { uid, status: "rejected", alreadyProcessed: true } };
    }
    if (!["new", "in_review"].includes(application.status) || application.status !== expectedStatus) {
      return { status: 409, body: { error: "Application status changed" } };
    }
    const thread = application.channelId ? await guild.channels.fetch(application.channelId).catch(() => null) : null;
    // Attribute an automated operation to the bot, not to an invented person.
    await rejectApplication(guild, thread, key, application, { reason, decidedBy: guild.client.user.id });
    return { status: 200, body: { uid, status: application.status, decisionReason: application.decisionReason } };
  } finally {
    releaseTicketAction(key);
  }
}

// With standard reasons configured (dashboard: Recruiting -> "Причины
// отказа"), the reviewer picks one from a list - so rejections read the same
// across reviewers - and may add a short comment. Without any, a free-text
// reason as before.
function applicationRejectReasons(guildId) {
  return (getGuildConfig(guildId).rejectReasons ?? []).filter((line) => typeof line === "string" && line.trim()).slice(0, 25);
}

function buildApplicationRejectionModal(uid, guildId) {
  const modal = new ModalBuilder()
    .setCustomId(modalCustomId("application", "reject-reason", uid))
    .setTitle(T("Отклонить заявку"));
  const reasons = applicationRejectReasons(guildId);
  if (reasons.length) {
    const select = new StringSelectMenuBuilder()
      .setCustomId("reason_choice")
      .setRequired(true)
      .setMinValues(1)
      .setMaxValues(1)
      .setPlaceholder(T("Выберите причину"))
      .addOptions(reasons.map((text, index) => ({ label: text.slice(0, 100), value: String(index) })));
    const comment = new TextInputBuilder()
      .setCustomId("reason_comment")
      .setLabel(T("Комментарий (необязательно)"))
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(300)
      .setRequired(false);
    modal.addComponents(
      new LabelBuilder().setLabel(T("Причина отклонения")).setStringSelectMenuComponent(select),
      new ActionRowBuilder().addComponents(comment)
    );
    return modal;
  }
  const reason = new TextInputBuilder()
    .setCustomId("reason")
    .setLabel(T("Причина отклонения"))
    .setPlaceholder(T("Укажите причину, по которой заявка отклонена"))
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true);
  modal.addComponents(new ActionRowBuilder().addComponents(reason));
  return modal;
}

// The reason from the rejection modal: the picked standard reason (plus the
// optional comment), or the free text. Null if the picked reason no longer
// exists (the list was edited while the form was open).
function readApplicationRejectReason(interaction) {
  if (!interaction.fields.fields.has("reason_choice")) return interaction.fields.getTextInputValue("reason").trim();
  const picked = applicationRejectReasons(interaction.guildId)[Number(interaction.fields.getStringSelectValues("reason_choice")[0])];
  if (!picked) return null;
  const comment = (interaction.fields.getTextInputValue("reason_comment") ?? "").trim();
  return comment ? `${picked.trim()} — ${comment}` : picked.trim();
}

// Why a request type isn't open to this member (its rank range, role and
// warning rules from the site), or null when it is.
function supportTypeDenial(type, member) {
  if (!type || type.enabled === false) return T("Этот тип заявки сейчас отключён.");
  const guildId = member.guild.id;
  if (type.id === "warn_removal" && !isModuleEnabled(guildId, "warnings")) return T("Этот тип заявки сейчас отключён.");
  if (type.id === "rank_change" && !isModuleEnabled(guildId, "ranks")) return T("Этот тип заявки сейчас отключён.");
  const rules = type.visibility ?? {};
  if (isModuleEnabled(guildId, "ranks")) {
    const rank = getRankFromMemberRoles(member) ?? 0;
    if (rules.minRank && rank < rules.minRank) return T("Эта заявка доступна с ранга {0}.", [rules.minRank]);
    if (rules.maxRank && rank > rules.maxRank) return T("Эта заявка доступна до ранга {0} включительно.", [rules.maxRank]);
  }
  if (rules.anyRoleIds?.length && !rules.anyRoleIds.some((id) => member.roles.cache.has(id))) {
    return T("Эта заявка доступна только с ролью {0}.", [rules.anyRoleIds.map((id) => `<@&${id}>`).join(T(" или "))]);
  }
  const blocked = rules.noneRoleIds?.find((id) => member.roles.cache.has(id));
  if (blocked) return T("С ролью {0} эта заявка недоступна.", [`<@&${blocked}>`]);
  if (!isModuleEnabled(guildId, "warnings")) return null;
  const warnings = activeWarnCount(member);
  if (rules.warnings === "has" && warnings < 1) return T("У вас нет активных варнов.");
  if (rules.warnings === "none" && warnings > 0) return T("Эта заявка недоступна, пока у вас есть активные варны.");
  return null;
}

function isSupportTypeAvailable(type, member) {
  return supportTypeDenial(type, member) === null;
}

const SUPPORT_TYPE_OPTION_EMOJIS = [
  applicationEmoji("number_1"),
  applicationEmoji("number_2"),
  applicationEmoji("number_3"),
  applicationEmoji("number_4"),
  applicationEmoji("number_5"),
  applicationEmoji("number_6")
];

function buildSupportTypeSelectPayload(nonce, member) {
  const available = getGuildConfig(member.guild.id).supportTypes
    .filter((type) => isSupportTypeAvailable(type, member))
    .slice(0, 25);
  if (available.length === 0) {
    return { content: noticeMessage(T("Сейчас для вас нет доступных типов обращений.")), flags: MessageFlags.Ephemeral };
  }
  const typeSelect = new StringSelectMenuBuilder()
    .setCustomId(`support:type_select:${nonce}`)
    .setPlaceholder(T("Выберите тип заявки"))
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      available.map((type, index) => ({
        label: type.label.slice(0, 100),
        value: type.id,
        ...(SUPPORT_TYPE_OPTION_EMOJIS[index] ? { emoji: SUPPORT_TYPE_OPTION_EMOJIS[index] } : {})
      }))
    );
  const container = new ContainerBuilder()
    .setAccentColor(systemColor(member.guild.id))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(T("{0} | Создать обращение", [applicationEmojiMention("create_ticket")]))
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addActionRowComponents(new ActionRowBuilder().addComponents(typeSelect));
  return {
    content: null,
    embeds: [],
    components: [container],
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2
  };
}

function buildSupportDetailsModal(nonce, type) {
  const modal = new ModalBuilder()
    .setCustomId(`support:create-submit:${nonce}:${type.id}`)
    .setTitle(type.label.slice(0, 45));
  modal.addComponents(
    type.questions.slice(0, 5).map((question, index) =>
      buildQuestionField(`f${index}`, question, { maxLength: question.style === "paragraph" ? 4000 : 300 })
    )
  );
  return modal;
}

function yesNoSelect(customId, yesLabel, noLabel) {
  return new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(T("Выберите ответ"))
    .setRequired(true)
    .addOptions(
      { label: yesLabel, value: "yes" },
      { label: noLabel, value: "no" }
    );
}

// Closing a rank-change request: the admin confirms the member meets the
// server's own promotion conditions (set on the dashboard), shown above.
function buildRankChangeCloseModal(guildId, uid) {
  const modal = new ModalBuilder()
    .setCustomId(`support:rank-change-close:${uid}`)
    .setTitle(T("Изменение ранга"));
  const conditions = rankUpConditionsText(guildId);
  if (conditions) {
    modal.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${T("Условия повышения")}**\n${conditions}`.slice(0, 4000)));
  }
  modal.addLabelComponents(
    new LabelBuilder()
      .setLabel(T("Участник выполнил условия повышения?"))
      .setStringSelectMenuComponent(yesNoSelect("conditions_met", T("Да, выполнил"), T("Нет, не выполнил")))
  );
  return modal;
}

function buildWarnRemovalCloseModal(uid) {
  const modal = new ModalBuilder()
    .setCustomId(`support:warn-close:${uid}`)
    .setTitle(T("Снятие варна"));
  modal.addComponents(
    new LabelBuilder()
      .setLabel(T("Участник выполнил условия снятия варна?"))
      .setStringSelectMenuComponent(yesNoSelect("condition_met", T("Да, выполнил"), T("Нет, не выполнил")))
  );
  return modal;
}

async function closeApplicationThread(channel, reason) {
  if (!channel?.isThread()) return false;
  try {
    await channel.edit({ archived: true, locked: true }, reason);
    return true;
  } catch (error) {
    console.error(`Failed to close application thread ${channel.id}:`, error);
  }

  try {
    if (!channel.archived) await channel.setArchived(true, reason);
    if (!channel.locked) await channel.setLocked(true, reason);
    return true;
  } catch (error) {
    console.error(`Failed to close application thread ${channel.id} using fallback:`, error);
    return false;
  }
}

async function addTicketThreadMembers(thread, userIds) {
  await Promise.allSettled(
    [...new Set(userIds.filter(Boolean))].map(async (userId) => {
      const member = await thread.guild.members.fetch(userId).catch(() => null);
      if (!member || thread.members.cache.has(userId)) return;
      await thread.members.add(userId).catch((error) => {
        if (error.code !== 50001 && error.code !== 10007) {
          console.error(`Failed to add ${userId} to ticket thread ${thread.id}:`, error);
        }
      });
    })
  );
}

async function ensureTicketReviewerParentAccess(parent, reviewerRoleIds) {
  // A role id here can go stale (role deleted/renamed on Discord since it
  // was configured) - resolving against the guild's live role cache first
  // means one bad id just gets skipped instead of throwing "Supplied
  // parameter is not a User nor a Role" and failing every other role in
  // the same Promise.all along with it.
  const validRoleIds = reviewerRoleIds.filter((roleId) => parent.guild.roles.cache.has(roleId));
  const staleRoleIds = reviewerRoleIds.filter((roleId) => !validRoleIds.includes(roleId));
  if (staleRoleIds.length) {
    console.error(`[${parent.guild.id}] Пропущены несуществующие роли руководства: ${staleRoleIds.join(", ")}`);
  }
  await Promise.all(validRoleIds.map(async (roleId) => {
    const permissions = parent.permissionsFor(roleId);
    if (
      permissions?.has(PermissionFlagsBits.ViewChannel) &&
      permissions?.has(PermissionFlagsBits.ManageThreads)
    ) return;
    await parent.permissionOverwrites.edit(roleId, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessagesInThreads: true,
      ManageThreads: true
    });
  }));
}

// Threads always open under the configured panel channel - not wherever the
// interaction happened, since /apply and /ticket can be used in any channel.
async function createPrivateTicketThread(interaction, name, panelChannelId, reviewerRoleIds = roleIdsWith(interaction.guildId, "tickets.manage")) {
  const parent = panelChannelId
    ? await interaction.guild.channels.fetch(panelChannelId).catch(() => null)
    : interaction.channel;
  if (!parent?.isTextBased() || !parent.threads) {
    throw new Error(T("Панель заявок должна находиться в обычном текстовом канале с поддержкой веток."));
  }

  await ensureTicketReviewerParentAccess(parent, reviewerRoleIds);

  const thread = await parent.threads.create({
    name,
    type: ChannelType.PrivateThread,
    // The creator must be allowed to populate the private thread. Invitations
    // are disabled again immediately after the applicant has been added.
    invitable: true,
    autoArchiveDuration: 10080,
    reason: `Приватная заявка от ${interaction.user.tag} (${interaction.user.id})`
  });
  return thread;
}

async function createApplicationChannel(interaction, uid) {
  return createPrivateTicketThread(
    interaction,
    uid,
    getGuildConfig(interaction.guildId).applicationPanelChannelId,
    applicationReviewerRoleIds(interaction.guildId)
  );
}

async function refreshApplicationPanel(guild) {
  const channel = await guild.channels.fetch(getGuildConfig(guild.id).applicationPanelChannelId).catch(() => null);
  if (!channel?.isTextBased()) return null;
  const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  // Matched on the container's heading (in any language, so a language
  // switch edits the old panel instead of posting a second one), not on "application:start" -
  // that select menu is only rendered when a department has recruitment
  // open (see buildApplicationPanel), so a message posted while every
  // department was closed would never match again, and every refresh
  // after that would send a new panel instead of editing the old one.
  const panels = messages?.filter((message) => {
    if (message.author.id !== guild.client.user.id) return false;
    const json = JSON.stringify(message.components);
    return variantsOf("## Оформление заявки в {0}\n").some((heading) =>
      heading.split("{0}").every((part) => json.includes(JSON.stringify(part).slice(1, -1)))
    );
  });
  const current = panels?.first() ?? null;
  const duplicates = panels?.filter((message) => message.id !== current?.id) ?? [];
  await Promise.allSettled(duplicates.map((message) => message.delete()));
  const panelPayload = await buildApplicationPanel(guild.id);
  if (current) {
    const updated = await current.edit(panelPayload).catch(() => null);
    if (updated) return updated;
    await current.delete().catch(() => null);
  }
  return channel.send(panelPayload);
}

// componentId identifies the panel's message: a button every version of
// that panel has (the profile buttons stay even when modules are off).
async function refreshStaticPanel(guild, channelId, componentId, payloadBuilder) {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased()) return null;
  const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  const current = messages?.find((message) =>
    message.author.id === guild.client.user.id &&
    (JSON.stringify(message.components).includes(componentId) ||
      JSON.stringify(message.embeds).includes(componentId))
  );
  if (current) {
    const updated = await current.edit(payloadBuilder(guild.id)).catch(() => null);
    if (updated) return updated;
    await current.delete().catch(() => null);
  }
  return channel.send(payloadBuilder(guild.id));
}

// Config edits made through the dashboard update the bot's in-memory
// config immediately (updateGuildConfig writes state.guildConfigs
// synchronously), so anything read fresh on the next interaction already
// sees the new value. But the panel messages already sitting in Discord
// (application/support/admin) don't repaint themselves - they only used
// to get regenerated on bot startup. Called (fire-and-forget) after any
// site-initiated config or department write, so a color/department/
// channel change shows up on the already-posted panels within seconds
// instead of needing a restart or a manual click to force a re-render.
// The requests and AFK panels; the old Discord admin
// panel (gone - slash commands and the dashboard do the same) is removed once
// and its setting cleared.
async function refreshStaticGuildPanels(guild) {
  const { supportPanelChannelId, adminPanelChannelId, afkPanelChannelId } = getGuildConfig(guild.id);
  if (supportPanelChannelId) {
    await refreshStaticPanel(guild, supportPanelChannelId, "support:create", buildSupportPanel).catch((error) => {
      console.error(`[${guild.id}] Не удалось обновить панель обращений:`, error);
    });
  }
  if (afkPanelChannelId) {
    await refreshStaticPanel(guild, afkPanelChannelId, "afk_panel:start", features.buildAfkStaticPanel).catch((error) => {
      console.error(`[${guild.id}] Не удалось обновить панель AFK:`, error);
    });
  }
  if (adminPanelChannelId) {
    const channel = await guild.channels.fetch(adminPanelChannelId).catch(() => null);
    const messages = channel?.isTextBased() ? await channel.messages.fetch({ limit: 100 }).catch(() => null) : null;
    const panels = messages?.filter((message) => message.author.id === guild.client.user.id && JSON.stringify(message.components).includes("admin:profile"));
    await Promise.allSettled([...(panels?.values() ?? [])].map((message) => message.delete()));
    await updateGuildConfig(guild.id, { adminPanelChannelId: null }).catch(() => null);
  }
}

async function refreshGuildPanels(guild) {
  const { applicationPanelChannelId } = getGuildConfig(guild.id);
  if (applicationPanelChannelId) {
    // Leadership roles may have just changed - they need to see the threads.
    const applicationParent = await guild.channels.fetch(applicationPanelChannelId).catch(() => null);
    if (applicationParent?.isTextBased()) {
      await ensureTicketReviewerParentAccess(applicationParent, applicationReviewerRoleIds(guild.id)).catch((error) => {
        console.error(`[${guild.id}] Не удалось выдать доступ к панели заявок:`, error);
      });
    }
    await refreshApplicationPanel(guild).catch((error) => {
      console.error(`[${guild.id}] Не удалось обновить панель заявок:`, error);
    });
  }
  await refreshStaticGuildPanels(guild);
}

// Role mutes whose time is up: take the mute role off (members who left
// meanwhile just have their record dropped - a rejoin won't bring back an
// expired mute).
async function liftExpiredRoleMutes(readyClient) {
  const expired = await getExpiredRoleMutes();
  for (const { guildId, userId } of expired) {
    // Server briefly unavailable: the row stays and the next sweep retries.
    const guild = readyClient.guilds.cache.get(guildId);
    if (!guild) continue;
    await runWithGuild(guildId, async () => {
      // Re-muted since this sweep read the list: leave the new mute alone.
      if (await getActiveRoleMute(guildId, userId)) return;
      const member = await guild.members.fetch(userId).catch((error) => (error.code === 10007 ? null : Promise.reject(error)));
      const { muteRoleId } = getSecuritySettings(guildId);
      if (!member || !muteRoleId || !member.roles.cache.has(muteRoleId)) {
        await clearExpiredRoleMute(guildId, userId);
        return;
      }
      await member.roles.remove(muteRoleId, "Срок мьюта истёк");
      await clearExpiredRoleMute(guildId, userId);
      await sendLog(guild, new EmbedBuilder()
        .setColor(0x27ae60)
        .setTitle(T("Мьют снят автоматически"))
        .setDescription(T("<@{0}> — срок мьюта истёк.", [userId]))
      ).catch(() => null);
    }).catch((error) => {
      console.error(`[${guildId}] Не удалось снять истёкший мьют с ${userId}:`, error);
    });
  }
}

async function processExpiredGameAfkSessions(guild) {
  const expired = await takeExpiredGameAfkSessions(guild.id);
  if (!expired.length) return;

  for (const session of expired) {
    const user = await guild.client.users.fetch(session.userId).catch(() => null);
    if (user) {
      await user.send({
        embeds: [new EmbedBuilder()
          .setColor(systemColor(guild.id))
          .setTitle(T("Время AFK завершилось"))
          .setDescription(msg(guild.id, "afk.expired.dm"))],
        allowedMentions: { parse: [], users: [], roles: [] }
      }).catch(() => null);
    }
    await sendLog(guild, new EmbedBuilder()
      .setColor(0xf2c94c)
      .setTitle(T("AFK завершён автоматически"))
      .setDescription(msg(guild.id, "afk.expired.adminlog", {
        userMention: `<@${session.userId}>`,
        reason: String(session.reason).slice(0, 1024),
        startedAt: gameAfkTimestamp(session.startedAt, "F"),
        expiresAt: gameAfkTimestamp(session.expiresAt, "F")
      })));
  }
}

function buildSupportTicketMessagePayload(ticket, user) {
  const statusLabels = {
    new: T("Новая"),
    in_review: T("На рассмотрении"),
    closed: T("Закрыто")
  };
  const closed = ticket.status === "closed";
  const reviewerMention = ticket.status === "new"
    ? ` | ${roleIdsWith(ticket.guildId, "tickets.manage").map((roleId) => `<@&${roleId}>`).join(" ")}`
    : "";
  const container = new ContainerBuilder()
    .setAccentColor(systemColor(ticket.guildId))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${supportTicketTitle(ticket)}\n` +
        T("Статус: **{0}**{1}", [statusLabels[ticket.status] ?? T("Неизвестно"), reviewerMention])
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        T("**Заявитель:** {0}<@{1}>\n", [user ? `${user.tag} · ` : "", ticket.userId]) +
        T("**Тип заявки:** {0}\n\n", [supportRequestTypeLabel(ticket.guildId, ticket.requestType)]) +
        T("**Детали:**\n{0}", [String(ticket.details ?? T("Не указаны")).slice(0, 3000)])
      )
    );
  if (!closed) {
    container.addActionRowComponents(...supportTicketButtons(ticket));
  }
  return {
    content: null,
    embeds: [],
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { roles: roleIdsWith(ticket.guildId, "tickets.manage") }
  };
}

async function createSupportTicketChannel(interaction, ticket) {
  return createPrivateTicketThread(interaction, ticket.uid, getGuildConfig(interaction.guildId).supportPanelChannelId);
}

async function finalizeSupportTicketClose(interaction, ticketKey, ticket, tickets, sideEffectNote = "") {
  ticket.status = "closed";
  ticket.closedBy = interaction.user.id;
  ticket.closedAt = new Date().toISOString();
  ticket.updatedAt = ticket.closedAt;
  tickets[ticketKey] = ticket;
  await saveSupportTickets(tickets, interaction.guildId);

  const user = await interaction.client.users.fetch(ticket.userId).catch(() => null);
  const ticketMessage = ticket.messageId
    ? await interaction.channel.messages.fetch(ticket.messageId).catch(() => null)
    : null;
  if (ticketMessage) await ticketMessage.edit(buildSupportTicketMessagePayload(ticket, user)).catch(() => null);
  const sideEffectLine = sideEffectNote ? `\n${sideEffectNote}` : "";
  await dmUserEmbed(
    user,
    new EmbedBuilder()
      .setColor(systemColor(interaction.guildId))
      .setTitle(T("Обращение {0} закрыто", [ticket.uid]))
      .setDescription(msg(interaction.guildId, "ticket.close.dm", {
        adminMention: `<@${interaction.user.id}>`,
        sideEffectLine
      }))
  );
  await sendLog(
    interaction.guild,
    new EmbedBuilder()
      .setColor(systemColor(interaction.guildId))
      .setTitle(T("Обращение закрыто | {0}", [ticket.uid]))
      .setDescription(msg(interaction.guildId, "ticket.close.adminlog", {
        adminMention: `<@${interaction.user.id}>`,
        openerMention: `<@${ticket.userId}>`,
        channel: String(interaction.channel),
        sideEffectLine
      }))
  );
  await interaction.channel.send(
    successMessage(msg(interaction.guildId, "ticket.close.thread.notice", {
      uid: ticket.uid,
      adminMention: `<@${interaction.user.id}>`
    }))
  );
  if (interaction.channel.isThread()) {
    await interaction.channel.setLocked(true, "Обращение закрыто");
    await interaction.channel.setArchived(true, "Обращение закрыто");
  }
}

async function createGeneralSupportTicket(interaction, requestType, details) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const tickets = getSupportTickets();
  const activeTicket = Object.values(tickets).find(
    (ticket) => ticket.userId === interaction.user.id && ticket.guildId === interaction.guildId &&
      ["new", "in_review"].includes(ticket.status)
  );
  if (activeTicket) {
    const existingChannel = activeTicket.channelId
      ? await interaction.guild.channels.fetch(activeTicket.channelId).catch(() => null)
      : null;
    await interaction.editReply({
      content: existingChannel
        ? noticeMessage(T("У вас уже есть активное обращение: {0}.", [existingChannel]))
        : noticeMessage(T("У вас уже есть активное обращение. Дождитесь ответа администрации."))
    });
    return;
  }

  await interaction.editReply({
    content: loadingMessage(T("Пожалуйста, подождите, ваше обращение создаётся..."))
  });
  const uid = createTicketUid("S", tickets, getApplications());
  const ticketId = `${interaction.user.id}-${Date.now()}`;
  const ticket = {
    id: ticketId,
    guildId: interaction.guildId,
    uid,
    userId: interaction.user.id,
    status: "new",
    requestType,
    details,
    channelId: null,
    messageId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const channel = await createSupportTicketChannel(interaction, ticket);
  ticket.channelId = channel.id;
  tickets[ticketId] = ticket;
  await saveSupportTickets(tickets, interaction.guildId);

  const message = await channel.send(buildSupportTicketMessagePayload(ticket, interaction.user));
  ticket.messageId = message.id;
  tickets[ticketId] = ticket;
  await saveSupportTickets(tickets, interaction.guildId);

  await addTicketThreadMembers(channel, [interaction.user.id]);
  await channel.setInvitable(false, "Все участники обращения добавлены").catch(() => null);
  await interaction.editReply({
    content: successMessage(msg(interaction.guildId, "ticket.create.confirm.channel", { channel: String(channel) }))
  });
  await dmUserEmbed(
    interaction.user,
    buildApplicationDmEmbed(
      ticket,
      T("Обращение создано"),
      msg(interaction.guildId, "ticket.create.dm", { channel: String(channel) }),
      0x56ccf2
    )
  );
  await sendLog(
    interaction.guild,
    new EmbedBuilder()
      .setColor(systemColor(interaction.guildId))
      .setTitle(T("Новое обращение | {0}", [uid]))
      .setDescription(msg(interaction.guildId, "ticket.create.adminlog", {
        openerMention: `<@${interaction.user.id}>`,
        requestTypeLabel: supportRequestTypeLabel(interaction.guildId, requestType),
        channel: String(channel)
      }))
  );
}

async function dmUser(user, payload) {
  if (!user) return;
  if (!getUserRecord(user.id).dmNotifications) return;
  return user.send(payload).catch(() => null);
}

async function dmUserEmbed(user, embed) {
  await dmUser(user, {
    embeds: [embed],
    allowedMentions: { parse: [], users: [], roles: [] }
  });
}

async function deleteApplicationAnnouncement(guild, application) {
  if (!application?.announcementChannelId || !application?.announcementMessageId) return true;

  const channel = await guild.channels.fetch(application.announcementChannelId).catch(() => null);
  if (!channel?.isTextBased()) return false;

  const message = await channel.messages.fetch(application.announcementMessageId).catch(() => null);
  if (!message) return true;
  return message.delete().then(() => true).catch((error) => {
    console.error(`Failed to delete application announcement ${application.announcementMessageId}:`, error);
    return false;
  });
}

// Reconcile stored tickets with their Discord threads.
async function synchronizeStoredTicketThreads(guild) {
  const applications = getApplications();
  let applicationsChanged = false;
  // An application stored twice under one number (a copy recovered from its
  // thread next to the real record): the open copy of a decided application
  // is dropped, so it doesn't hang as "open" on the site.
  const byUid = new Map();
  for (const [key, application] of Object.entries(applications)) {
    if (application.guildId !== guild.id || !application.uid) continue;
    byUid.set(application.uid, [...(byUid.get(application.uid) ?? []), key]);
  }
  for (const [uid, keys] of byUid) {
    if (keys.length < 2) continue;
    const decided = keys.find((key) => ["accepted", "rejected", "closed"].includes(applications[key].status));
    if (!decided) continue;
    for (const key of keys) {
      if (key === decided || ["accepted", "rejected", "closed"].includes(applications[key].status)) continue;
      console.log(`[${guild.id}] ${uid}: dropping an open duplicate of a ${applications[decided].status} application`);
      delete applications[key];
      applicationsChanged = true;
    }
  }
  for (const application of Object.values(applications)) {
    if (application.guildId !== guild.id) continue;
    // Decided (who and why are recorded) but the status was left open.
    if (["new", "in_review"].includes(application.status) && application.closedAt && application.decisionReason) {
      console.log(`[${guild.id}] ${application.uid}: status ${application.status} with a decision recorded - marking rejected`);
      application.status = "rejected";
      applicationsChanged = true;
    }
    const isClosed = ["closed", "accepted", "rejected"].includes(application.status);
    if (isClosed && (application.announcementChannelId || application.announcementMessageId)) {
      const removed = await deleteApplicationAnnouncement(guild, application);
      if (removed) {
        application.announcementChannelId = null;
        application.announcementMessageId = null;
        applicationsChanged = true;
      }
    }
    if (!application.channelId) continue;
    const channel = await guild.channels.fetch(application.channelId).catch(() => null);
    if (!channel?.isThread()) continue;
    // Its thread was locked by hand in Discord (not with the bot's buttons):
    // the application counts as closed, so it doesn't hang open on the site.
    if (["new", "in_review"].includes(application.status) && channel.locked) {
      console.log(`[${guild.id}] ${application.uid}: ${application.status} but its thread is locked - marking closed`);
      application.status = "closed";
      application.closedAt ??= new Date(channel.archiveTimestamp ?? Date.now()).toISOString();
      application.updatedAt = new Date().toISOString();
      applicationsChanged = true;
    }

    if (!channel.archived && application.uid && channel.name !== application.uid) {
      await channel.setName(application.uid, "Единый формат номера заявки").catch(() => null);
    }
    if (application.messageId) {
      const message = await channel.messages.fetch(application.messageId).catch(() => null);
      if (message) {
        const user = await guild.client.users.fetch(application.userId).catch(() => null);
        await message.edit(buildApplicationMessagePayload(application, user)).catch(() => null);
      }
    }
    if (isClosed && (!channel.archived || !channel.locked)) {
      await closeApplicationThread(channel, "Заявка уже закрыта");
    }
  }
  if (applicationsChanged) await saveApplications(applications, guild.id);

  for (const ticket of Object.values(getSupportTickets())) {
    if (ticket.guildId !== guild.id || !ticket.channelId) continue;
    const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
    if (!channel?.isThread()) continue;
    if (ticket.messageId) {
      const message = await channel.messages.fetch(ticket.messageId).catch(() => null);
      const user = await guild.client.users.fetch(ticket.userId).catch(() => null);
      if (message) {
        await message.edit(buildSupportTicketMessagePayload(ticket, user)).catch(() => null);
      }
    }
    if (ticket.status === "closed" && (!channel.archived || !channel.locked)) {
      await closeApplicationThread(channel, "Обращение уже обработано");
    }
  }
}

async function sendLog(guild, embed) {
  const { logChannelId } = getGuildConfig(guild.id);
  if (!logChannelId || !isModuleEnabled(guild.id, "logs")) return;
  const channel = await guild.channels.fetch(logChannelId).catch(() => null);
  if (channel?.isTextBased()) {
    await channel.send({
      embeds: [embed],
      allowedMentions: { parse: [], users: [], roles: [] }
    });
  }
}

function memberEmbed(user, rank, warnCount, member = null) {
  const embed = new EmbedBuilder()
    .setColor(systemColor(member?.guild?.id))
    .setTitle(T("Профиль: {0}", [user.username]))
    .setThumbnail(user.displayAvatarURL())
    .addFields({ name: "Discord", value: `<@${user.id}>`, inline: true });
  if (!member || isModuleEnabled(member.guild.id, "ranks")) {
    embed.addFields({ name: T("Ранг"), value: rankDisplayName(member?.guild?.id, rank), inline: true });
  }
  if (!member || isModuleEnabled(member.guild.id, "warnings")) {
    embed.addFields({ name: T("Варны"), value: String(warnCount), inline: true });
  }
  return embed;
}

async function registerSlashCommands() {
  const { DISCORD_TOKEN } = process.env;
  // The Reevun application (public; a variable of the same name overrides it).
  const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || REEVUN_APPLICATION_ID;
  if (!DISCORD_TOKEN) {
    console.error("Не удалось авто-зарегистрировать slash-команды: не задан DISCORD_TOKEN.");
    return;
  }
  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), {
    body: slashCommandDefinitions
  });
  console.log(`Slash-команды зарегистрированы автоматически: ${slashCommandDefinitions.length} глобальных.`);
}

// Runs the per-guild boot sequence (panels, role sync, ticket thread sync)
// for one guild - called once per guild the bot is in.
function initializeGuild(guild) {
  return runWithGuild(guild.id, () => initializeGuildInLanguage(guild));
}

async function initializeGuildInLanguage(guild) {
  await disableRetiredAutomodRules(guild).catch((error) => {
    console.error(`[${guild.id}] Could not disable retired Reevun AutoMod rules:`, error.message);
  });
  await processExpiredGameAfkSessions(guild).catch((error) => {
    console.error(`[${guild.id}] Не удалось обработать просроченные AFK-сессии при старте:`, error);
  });

  const { applicationPanelChannelId } = getGuildConfig(guild.id);
  const applicationParent = applicationPanelChannelId
    ? await guild.channels.fetch(applicationPanelChannelId).catch(() => null)
    : null;
  if (applicationParent?.isTextBased()) {
    await ensureTicketReviewerParentAccess(applicationParent, applicationReviewerRoleIds(guild.id)).catch((error) => {
      console.error(`[${guild.id}] Не удалось выдать доступ к панели заявок:`, error);
    });
    await refreshApplicationPanel(guild).catch((error) => {
      console.error(`[${guild.id}] Не удалось обновить панель заявок:`, error);
    });
  } else if (applicationPanelChannelId) {
    console.error(`[${guild.id}] Канал панели заявок (${applicationPanelChannelId}) недоступен: проверьте права бота и ID канала.`);
  }

  await refreshStaticGuildPanels(guild);
  await features.migrateCabinets(guild).catch((error) => console.error(`[${guild.id}] Cabinet migration failed:`, error));
  // Cabinets made before an admin role was added get it now.
  void features.syncCabinetPermissions(guild).catch((error) => console.error(`[${guild.id}] Cabinet permission sync failed:`, error));

  await synchronizeStoredTicketThreads(guild).catch((error) => {
    console.error(`[${guild.id}] Не удалось синхронизировать ветки обращений:`, error);
  });
}

let guildMaintenanceRunning = false;

// One guild at a time, and never two sweeps at once - this touches a lot of
// Discord messages and must not starve interactions.
async function runGuildMaintenance(readyClient) {
  if (guildMaintenanceRunning) return;
  guildMaintenanceRunning = true;
  try {
    for (const guild of readyClient.guilds.cache.values()) {
      await initializeGuild(guild).catch((error) => {
        console.error(`[${guild.id}] Плановое обслуживание гильдии не удалось:`, error);
      });
    }
  } finally {
    guildMaintenanceRunning = false;
  }
}

async function handleClientReady(readyClient) {
  console.log(`Бот запущен как ${readyClient.user.tag}`);
  await registerSlashCommands().catch((error) => {
    console.error("Не удалось авто-зарегистрировать slash-команды:", error);
  });
  for (const guild of readyClient.guilds.cache.values()) {
    await upsertGuild({ id: guild.id, name: guild.name, icon: guild.icon, ownerDiscordId: guild.ownerId }).catch((error) => {
      console.error(`[${guild.id}] Не удалось зарегистрировать гильдию:`, error);
    });
    await initializeGuild(guild).catch((error) => {
      console.error(`[${guild.id}] Ошибка инициализации гильдии при старте:`, error);
    });
  }
  const gameAfkSweep = setInterval(() => {
    for (const guild of readyClient.guilds.cache.values()) {
      runWithGuild(guild.id, () => processExpiredGameAfkSessions(guild)).catch((error) => {
        console.error(`[${guild.id}] Failed to process expired AFK sessions:`, error);
      });
    }
  }, GAME_AFK_SWEEP_INTERVAL_MS);
  gameAfkSweep.unref?.();

  // Periodically (rather than before every single interaction) pick up data changed
  // directly in the database, so manual edits still apply without a restart but without
  // adding a blocking PostgreSQL round-trip in front of every button/command's 3-second ack window.
  const storageReloadSweep = setInterval(() => {
    reloadStorage().catch((error) => {
      console.error("Background storage reload failed:", error);
    });
  }, STORAGE_RELOAD_INTERVAL_MS);
  storageReloadSweep.unref?.();

  const guildMaintenanceSweep = setInterval(() => {
    runGuildMaintenance(readyClient).catch((error) => {
      console.error("Guild maintenance sweep failed:", error);
    });
  }, GUILD_MAINTENANCE_INTERVAL_MS);
  guildMaintenanceSweep.unref?.();

  const roleMuteSweep = setInterval(() => {
    liftExpiredRoleMutes(readyClient).catch((error) => {
      console.error("Failed to lift expired role mutes:", error);
    });
  }, ROLE_MUTE_SWEEP_INTERVAL_MS);
  roleMuteSweep.unref?.();

  const departedMemberSweep = setInterval(() => {
    pruneStaleDepartedMemberSnapshots(DEPARTED_MEMBER_SNAPSHOT_MAX_AGE_MS).catch((error) => {
      console.error("Failed to prune stale departed-member snapshots:", error);
    });
  }, DEPARTED_MEMBER_SNAPSHOT_SWEEP_INTERVAL_MS);
  departedMemberSweep.unref?.();
}

client.once(Events.ClientReady, (readyClient) => {
  handleClientReady(readyClient).catch((error) => {
    console.error("Bot initialization after login failed:", error);
  });
});

// A guild the bot is added to after boot never goes through
// handleClientReady's loop - this is that same registration + panel setup,
// run once for just the new guild.
client.on(Events.GuildCreate, (guild) => {
  upsertGuild({ id: guild.id, name: guild.name, icon: guild.icon, ownerDiscordId: guild.ownerId })
    .then(() => reloadStorage())
    .then(() => initializeGuild(guild))
    .catch((error) => {
      console.error(`[${guild.id}] Не удалось инициализировать новую гильдию:`, error);
    });
});

client.on(Events.Error, (error) => {
  console.error("Discord client error:", error);
});

// The connection to Discord, in the log: a login that never completes would
// otherwise be silent.
client.on(Events.ShardReady, (shardId) => console.log(`Discord: shard ${shardId} connected.`));
client.on(Events.ShardDisconnect, (event, shardId) => console.warn(`Discord: shard ${shardId} disconnected (code ${event.code}).`));
client.on(Events.ShardReconnecting, (shardId) => console.warn(`Discord: shard ${shardId} reconnecting.`));
client.on(Events.ShardError, (error, shardId) => console.error(`Discord: shard ${shardId} error:`, error));
client.rest.on("rateLimited", (info) => console.warn(`Discord: rate limited on ${info.method} ${info.route}, retry in ${info.timeToReset} ms.`));
client.rest.on("invalidRequestWarning", (info) => console.warn(`Discord: ${info.count} invalid requests in the last ${info.remainingTime} ms.`));

async function handleGuildMemberRemove(member) {
  const {
    restoreNicknameOnRejoin, restoreOldRolesOnRejoin, exemptRoleIds,
    restoreWarningsOnRejoin
  } = getGuildConfig(member.guild.id);
  // Read before deleteUserProfile below wipes this guild's warn state for them.
  const warningRecord = getWarnings(member.guild.id)[member.id];
  const warnings = restoreWarningsOnRejoin && isModuleEnabled(member.guild.id, "warnings") && warningRecord?.active?.length
    ? warningRecord
    : null;
  if (restoreNicknameOnRejoin || restoreOldRolesOnRejoin || warnings) {
    const roleIds = [...member.roles.cache.keys()].filter(
      (id) => id !== member.guild.id && !exemptRoleIds.includes(id)
    );
    await saveDepartedMemberSnapshot(member.guild.id, member.id, { nickname: member.nickname, roleIds, warnings }).catch((error) => {
      console.error(`[${member.guild.id}] Не удалось сохранить снимок участника ${member.id} для восстановления при перезаходе:`, error);
    });
  }
  await deleteUserProfile(member.guild.id, member.id);
  await features.onMemberLeft(member).catch((error) => console.error(`[${member.guild.id}] Cabinet cleanup failed:`, error));
}

client.on(Events.GuildMemberRemove, (member) => {
  runWithGuild(member.guild.id, () => handleGuildMemberRemove(member)).catch((error) => {
    console.error("Guild member removal processing failed:", error);
  });
});

client.on(Events.GuildBanAdd, (ban) => {
  runWithGuild(ban.guild.id, () => deleteUserProfile(ban.guild.id, ban.user.id)).catch((error) => {
    console.error("Guild ban user cleanup failed:", error);
  });
});

async function handleGuildMemberAdd(member) {
  if (member.user.bot) return;

  await syncUserProfile(member.guild.id, member.id, {
    username: member.user.username,
    currentRank: getRankFromMemberRoles(member)
  });
  await syncWarningsFromMemberRoles(member);
  await flushStorage();

  const {
    defaultRoleIds, alwaysAssignDefaultRoles,
    restoreNicknameOnRejoin, restoreOldRolesOnRejoin, restorableRoleIds,
    restoreWarningsOnRejoin
  } = getGuildConfig(member.guild.id);

  const snapshot = await getDepartedMemberSnapshot(member.guild.id, member.id).catch(() => null);
  const isRejoin = Boolean(snapshot);

  // "Всегда назначать начальные роли, даже перезашедшим участникам" - off by
  // default means default roles only go to genuinely new joins, not rejoins.
  if (defaultRoleIds.length && (alwaysAssignDefaultRoles || !isRejoin)) {
    const rolesToAdd = defaultRoleIds.filter((id) => member.guild.roles.cache.has(id));
    if (rolesToAdd.length) {
      await member.roles.add(rolesToAdd, "Начальные роли при вступлении").catch((error) => {
        console.error(`[${member.guild.id}] Не удалось выдать начальные роли участнику ${member.id}:`, error);
      });
    }
  }

  if (isRejoin) {
    if (restoreNicknameOnRejoin && snapshot.nickname) {
      await member.setNickname(snapshot.nickname, "Восстановление ника при перезаходе").catch(() => null);
    }
    if (restoreOldRolesOnRejoin && restorableRoleIds.length) {
      const rolesToRestore = snapshot.roleIds.filter(
        (id) => restorableRoleIds.includes(id) && member.guild.roles.cache.has(id)
      );
      if (rolesToRestore.length) {
        await member.roles.add(rolesToRestore, "Восстановление ролей при перезаходе").catch((error) => {
          console.error(`[${member.guild.id}] Не удалось восстановить роли участнику ${member.id}:`, error);
        });
      }
    }
    const restoredWarnings = snapshot.warnings?.active ?? [];
    if (restoreWarningsOnRejoin && restoredWarnings.length) {
      const warnings = getWarnings(member.guild.id);
      warnings[member.id] = { active: restoredWarnings, history: snapshot.warnings.history ?? [] };
      await saveWarnings(member.guild.id, warnings, [member.id]);
      await flushStorage();
      await syncWarnRoles(member, restoredWarnings.length).catch((error) => {
        console.error(`[${member.guild.id}] Не удалось восстановить роль варна участнику ${member.id}:`, error);
      });
      await sendLog(member.guild, new EmbedBuilder()
        .setColor(0xf2c94c)
        .setTitle(T("Предупреждения восстановлены при перезаходе"))
        .setDescription(T("<@{0}> вернулся на сервер — восстановлено **{1}/3** активных предупреждений.", [member.id, restoredWarnings.length]))
      ).catch(() => null);
    }

    await clearDepartedMemberSnapshot(member.guild.id, member.id).catch(() => null);
  }
}

client.on(Events.GuildMemberAdd, (member) => {
  runWithGuild(member.guild.id, () => handleGuildMemberAdd(member)).catch((error) => {
    console.error("Guild member addition processing failed:", error);
  });
});

async function handleGuildMemberUpdate(oldMember, newMember) {
  if (!oldMember.partial && !oldMember.roles.cache.equals(newMember.roles.cache)) {
    await features.onMemberRolesChanged(oldMember, newMember).catch((error) => console.error(`[${newMember.guild.id}] Cabinet role check failed:`, error));
    await features.refreshCabinetProfile(newMember.guild, newMember.id).catch(() => null);
  }
  if (!isModuleEnabled(newMember.guild.id, "ranks")) return;
  const oldRank = getRankFromMemberRoles(oldMember);
  const newRank = getRankFromMemberRoles(newMember);
  if (oldRank === newRank) return;
  if ((botRankChanges.get(`${newMember.guild.id}:${newMember.id}`) ?? 0) > Date.now()) return;

  const auditLogs = await newMember.guild.fetchAuditLogs({
    type: AuditLogEvent.MemberRoleUpdate,
    limit: 6
  }).catch(() => null);
  const auditEntry = auditLogs?.entries.find((entry) =>
    entry.target?.id === newMember.id && Date.now() - entry.createdTimestamp < 15_000
  );
  if (auditEntry?.executor?.id === newMember.client.user.id) return;

  await addUserAudit(newMember.id, "rank", {
    oldRank,
    newRank,
    adminId: auditEntry?.executor?.id ?? "system",
    reason: "Ранг изменён вручную через роли Discord",
    guildId: newMember.guild.id
  });
  await sendLog(
    newMember.guild,
    new EmbedBuilder()
      .setColor(0xf2c94c)
      .setTitle(T("Ранг изменён через роли Discord"))
      .setDescription(`<@${newMember.id}>: **${oldRank ?? T("нет")} → ${newRank ?? T("нет")}**.`)
      .addFields({
        name: T("Администратор"),
        value: auditEntry?.executor?.id ? `<@${auditEntry.executor.id}>` : T("Не удалось определить"),
        inline: true
      })
  );
}

client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
  runWithGuild(newMember.guild.id, () => handleGuildMemberUpdate(oldMember, newMember)).catch((error) => {
    console.error("Guild member update processing failed:", error);
  });
});

// Modules toggled off from the dashboard's Settings page block their
// interactions in the bot. Gated at customId level here (one place) instead
// of inside each handler - buttons posted before the switch was flipped may
// still be on screen. issueWarn() checks the warnings module too, for the
// paths that don't go through a button (automod, the dashboard).
const AFK_MODULE_CUSTOM_IDS = ["game_afk:start", "game_afk:return", "support:afk", "afk_panel:start", "afk_panel:return", "afk_panel:list"];
const AFK_MODULE_CUSTOM_ID_PREFIXES = ["game_afk:start-submit:", "afk_panel:start-submit:"];
const WARNINGS_MODULE_CUSTOM_IDS = ["support:warnings", "cabinet:warn"];
const RANKS_MODULE_CUSTOM_IDS = [];
// Recruitment (open/close) belongs to applications, i.e. "Обращения".
const RANKS_MODULE_CUSTOM_ID_PREFIXES = ["profile:rank:", "cabinet:history:rank:"];
const WARNINGS_MODULE_CUSTOM_ID_PREFIXES = ["profile:warn:", "cabinet:warn:", "cabinet:history:warn:"];
// "Обращения" covers requests only - applications to join are opened and
// closed on their own (recruitmentOpen), not by this module.
const TICKETS_MODULE_CUSTOM_IDS = ["support:create"];
const TICKETS_MODULE_CUSTOM_ID_PREFIXES = [
  "support:type_select:", "support:close:", "support:warn-close:", "support:rank-change-close:",
  "support:create-submit:"
];

function matchesModuleCustomId(customId, ids, prefixes) {
  return ids.includes(customId) || prefixes.some((prefix) => customId.startsWith(prefix));
}

async function replyModuleDisabled(interaction, label) {
  const message = { content: noticeMessage(T("Модуль «{0}» отключён на этом сервере.", [label])), flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) await interaction.editReply(message).catch(() => null);
  else await interaction.reply(message).catch(() => null);
}

// Panel buttons that start something (open a form, a profile, an AFK) -
// the ones worth rate-limiting. Paging, in-form buttons and follow-up
// selects (e.g. picking a department right after /apply) aren't.
function describeCommandOptions(options) {
  return options.map((option) => {
    if (option.options?.length) return `${option.name} ${describeCommandOptions(option.options)}`;
    const value = option.user ? `<@${option.user.id}>`
      : option.channel ? `<#${option.channel.id}>`
        : option.role ? `<@&${option.role.id}>`
          : String(option.value);
    return `${option.name}: ${value}`;
  }).join(", ");
}

async function logCommandUsage(interaction) {
  if (!getGuildConfig(interaction.guildId).logCommandUsage) return;
  const options = describeCommandOptions(interaction.options.data);
  await sendLog(interaction.guild, new EmbedBuilder()
    .setColor(0x2f80ed)
    .setTitle(T("Использована команда"))
    .setDescription(T("<@{0}> использовал **/{1}** в <#{2}>", [interaction.user.id, interaction.commandName, interaction.channelId]))
    .addFields({ name: T("Параметры"), value: (options || T("Нет")).slice(0, 1024) })
  ).catch(() => null);
}

// Opens the application form - from the panel's button (no department),
// or its department selector. A null department means a general application.
async function startApplication(interaction, departmentIdRaw) {
  // Clicked on the public panel: put its selector back to the placeholder.
  // From /apply (an ephemeral reply, or no message at all) there is nothing
  // to reset.
  const fromPanel = Boolean(interaction.message) && !interaction.message.flags?.has(MessageFlags.Ephemeral);
  const resetApplicationPanel = () =>
    fromPanel
      ? buildApplicationPanel(interaction.guildId)
        .then((payload) => interaction.message.edit(payload))
        .catch((error) => {
          console.error("Failed to reset application section selector:", error);
        })
      : Promise.resolve();

  // The general (no-department) path is the only one the family-wide
  // switch still governs - a specific department (the select-menu path)
  // is governed purely by its own toggle once departments exist.
  if (!departmentIdRaw && !isFamilyRecruitmentOpen(interaction.guildId)) {
    await interaction.reply({
      content: noticeMessage(T("Набор в семью сейчас закрыт.")),
      flags: MessageFlags.Ephemeral
    });
    void resetApplicationPanel();
    return;
  }

  let departmentId = null;
  let departmentName = T("семью");
  let department = null;
  if (departmentIdRaw) {
    departmentId = departmentIdRaw;
    department = await getDepartmentById(interaction.guildId, departmentId);
    if (!department?.recruitmentOpen) {
      await interaction.reply({
        content: noticeMessage(T("Этот состав сейчас закрыт для набора.")),
        flags: MessageFlags.Ephemeral
      });
      void resetApplicationPanel();
      return;
    }
    departmentName = department.name;
  }

  const rank = getRankFromMemberRoles(interaction.member);
  if (rank) {
    await interaction.reply({
      content: noticeMessage(T("Подать заявку на вступление можно только участникам без роли в семье.")),
      flags: MessageFlags.Ephemeral
    });
    void resetApplicationPanel();
    return;
  }

  const applications = getApplications();
  const existingApplication = getLatestApplicationForUser(interaction.guildId, interaction.user.id, applications);
  if (existingApplication && !["accepted", "rejected", "closed"].includes(existingApplication.status)) {
    await interaction.reply({
      content: noticeMessage(T("У вас уже есть активная заявка на вступление.")),
      flags: MessageFlags.Ephemeral
    });
    void resetApplicationPanel();
    return;
  }

  if (existingApplication?.status === "rejected") {
    const rejectedApplicationClosedAt = Date.parse(existingApplication.closedAt ?? "");
    const retryAt = rejectedApplicationClosedAt + applicationRetryCooldownMs(interaction.guildId);
    if (Number.isFinite(rejectedApplicationClosedAt) && Date.now() < retryAt) {
      await interaction.reply({
        content: noticeMessage(T("После отклонения заявки новую можно подать {0}.", [discordTimestampFromMs(retryAt)])),
        flags: MessageFlags.Ephemeral
      });
      void resetApplicationPanel();
      return;
    }
  }

  await interaction.showModal(buildApplicationModal(
    departmentId,
    departmentName,
    applicationQuestionsFor(interaction.guildId, department),
    getGuildConfig(interaction.guildId).characterQuestion
  ));
  if (departmentIdRaw) void resetApplicationPanel();
}

// Warn add/remove and rank up/down for a list of members - shared by the
// admin panel's forms and the /warn and /rank commands. Returns the summary
// to show the moderator; logs and DMs are sent here.
async function runMemberAction(interaction, system, action, members, reason, { removalCondition = null } = {}) {
  if (system === "rank") {
    const rankOrder = rankOrderFor(interaction.guildId);
    const completed = [];
    const failed = [];
    const logLines = [];
    for (const member of members) {
      const oldRank = getRankFromMemberRoles(member);
      const currentIndex = rankOrder.indexOf(oldRank);
      const nextIndex = action === "add" ? currentIndex + 1 : currentIndex - 1;
      if (currentIndex < 0 || nextIndex < 0 || nextIndex >= rankOrder.length) {
        failed.push(T("<@{0}> — ранг изменить нельзя", [member.id]));
        continue;
      }
      const newRank = rankOrder[nextIndex];
      try {
        await syncMemberRankRole(member, newRank, interaction.user.id);
        await addUserAudit(member.id, "rank", { oldRank, newRank, adminId: interaction.user.id, reason, guildId: member.guild.id });
        await dmUser(member, { embeds: [new EmbedBuilder().setColor(systemColor(interaction.guildId)).setTitle(T("Ваш ранг изменён")).setDescription(`**${rankDisplayName(interaction.guildId, oldRank)} → ${rankDisplayName(interaction.guildId, newRank)}**`).addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${interaction.user.id}>` })] });
        completed.push(`<@${member.id}> — **${rankDisplayName(interaction.guildId, oldRank)} → ${rankDisplayName(interaction.guildId, newRank)}**`);
        logLines.push(`<@${member.id}> — **${oldRank} → ${newRank}**`);
      } catch (error) {
        failed.push(`<@${member.id}> — ${error.message}`);
      }
    }
    if (logLines.length) await sendLog(interaction.guild, new EmbedBuilder().setColor(0xf2c94c).setTitle(action === "add" ? T("Участники повышены") : T("Участники понижены")).setDescription(logLines.join("\n")).addFields({ name: T("Причина"), value: reason }, { name: T("Администратор"), value: `<@${interaction.user.id}>` }));
    return adminActionResult(
        action === "add" ? T("Ранг повышен у следующих участников") : T("Ранг понижен у следующих участников"),
        completed,
        failed
      );
  }

  if (system === "warn") {
    const completed = [];
    const failed = [];
    const logLines = [];
    for (const member of members) {
      await syncWarningsFromMemberRoles(member);
      const warnings = getWarnings(member.guild.id);
      warnings[member.id] ??= { active: [], history: [] };
      if (action === "add") {
        try {
          const count = await issueWarn(member, { reason, issuedBy: interaction.user.id, removalCondition });
          completed.push(T("<@{0}> — выдан варн **{1}/3**", [member.id, count]));
          logLines.push(`<@${member.id}> — **${count}/3**`);
        } catch (error) {
          failed.push(T("<@{0}> — варн выдать нельзя: {1}", [member.id, error.message]));
        }
      } else {
        const removed = warnings[member.id].active.pop();
        await saveWarnings(member.guild.id, warnings, [member.id]);
        if (removed) await addUserAudit(member.id, "warn", { action: "remove", adminId: interaction.user.id, reason, warnReason: removed.reason, guildId: member.guild.id });
        await syncWarnRoles(member, warnings[member.id].active.length);
        if (removed) await features.onWarnRemoved(member.guild, member.id);
        if (removed) completed.push(T("<@{0}> — варн снят, осталось **{1}/3**", [member.id, warnings[member.id].active.length]));
        else failed.push(T("<@{0}> — активных варнов нет", [member.id]));
        if (removed) logLines.push(T("<@{0}> — осталось **{1}/3**", [member.id, warnings[member.id].active.length]));
      }
    }
    if (logLines.length) await sendLog(interaction.guild, new EmbedBuilder().setColor(action === "add" ? 0xeb5757 : 0x27ae60).setTitle(action === "add" ? T("Варны выданы") : T("Варны сняты")).setDescription(msg(interaction.guildId, action === "add" ? "warn.bulkAdd.adminlog" : "warn.bulkRemove.adminlog", {
      entriesList: logLines.join("\n"),
      reason,
      moderatorMention: `<@${interaction.user.id}>`
    })));
    return adminActionResult(
        action === "add" ? T("Варны выданы следующим участникам") : T("Варны сняты у следующих участников"),
        completed,
        failed
      );
  }
  return errorMessage(T("Действие административной панели не найдено."));
}

// The member-facing and moderation slash commands - each one mirrors a
// panel button, reusing the same logic. Returns true when it handled the
// command.
async function handleMemberCommand(interaction) {
  const { commandName, guildId } = interaction;
  // Multi-action commands (/afk and /rank) take the action
  // as their first option; the options it needs are checked below.
  const sub = interaction.options.getString("action");
  const moduleStates = moduleStatesOf(guildId);
  const deny = (text) => interaction.reply({ content: noticeMessage(text), flags: MessageFlags.Ephemeral });
  const fail = (text) => interaction.reply({ content: errorMessage(text), flags: MessageFlags.Ephemeral });

  if (commandName === "profile") {
    const target = interaction.options.getMember("member") ?? interaction.member;
    if (target.id !== interaction.user.id && !memberCan(interaction.member, "cabinets.view")) {
      await deny(T("Чужой профиль может смотреть только администрация сервера."));
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const rank = getRankFromMemberRoles(target);
    const warnCount = await syncWarningsFromMemberRoles(target);
    await interaction.editReply(embedToComponentPayload(
      memberEmbed(target.user, rank, warnCount, target),
      [profileButtons(interaction.guildId, interaction.user.id, target.id)]
    ));
    return true;
  }

  if (commandName === "afk") {
    if (moduleStates.afk === false) {
      await replyModuleDisabled(interaction, T("AFK-лист"));
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (sub === "return") {
      const session = await removeGameAfkSession(guildId, interaction.user.id);
      if (!session) {
        await interaction.editReply({ content: noticeMessage(T("Вы сейчас не находитесь в AFK.")) });
        return true;
      }
      await interaction.editReply({ content: successMessage(T("Вы вернулись из AFK.")) });
      await sendLog(interaction.guild, new EmbedBuilder()
        .setColor(0x27ae60)
        .setTitle(T("Пользователь вернулся из AFK"))
        .setDescription(msg(guildId, "afk.return.adminlog", {
          userMention: `<@${interaction.user.id}>`,
          reason: String(session.reason).slice(0, 1024),
          startedAt: gameAfkTimestamp(session.startedAt, "F"),
          plannedUntil: gameAfkTimestamp(session.expiresAt, "F")
        })));
      return true;
    }
    const minutes = interaction.options.getInteger("minutes");
    const reason = interaction.options.getString("reason")?.trim();
    if (!minutes || !reason) {
      await interaction.editReply({ content: errorMessage(T("Чтобы уйти в AFK, укажите минуты и причину.")) });
      return true;
    }
    const maxHours = getGuildConfig(guildId).afkMaxHours;
    if (minutes > maxHours * 60) {
      await interaction.editReply({ content: errorMessage(T("Укажите не больше {0} мин. — это лимит AFK на сервере.", [maxHours * 60])) });
      return true;
    }
    const current = await getGameAfkSession(guildId, interaction.user.id);
    if (current && Date.parse(current.expiresAt) > Date.now()) {
      await interaction.editReply({ content: noticeMessage(T("Вы уже находитесь в AFK и вернётесь {0}.", [gameAfkTimestamp(current.expiresAt)])) });
      return true;
    }
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + minutes * 60 * 1000);
    await saveGameAfkSession({ guildId, userId: interaction.user.id, reason, startedAt, expiresAt });
    await interaction.editReply({ content: successMessage(T("Вы ушли в AFK и вернётесь {0}.", [gameAfkTimestamp(expiresAt.toISOString())])) });
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(0x2f80ed)
      .setTitle(T("Пользователь ушёл в AFK"))
      .setDescription(msg(guildId, "afk.start.adminlog", {
        userMention: `<@${interaction.user.id}>`,
        expiresAt: gameAfkTimestamp(expiresAt.toISOString(), "F"),
        reason: reason.slice(0, 1024),
        durationLabel: T("{0} мин.", [minutes])
      })));
    return true;
  }

  if (commandName === "rank" && moduleStates.ranks === false) {
    await replyModuleDisabled(interaction, T("Ранги"));
    return true;
  }

  if (commandName === "rank") {
    if (!memberCan(interaction.member, "ranks.manage")) {
      await deny(T("Эта команда доступна только администрации сервера."));
      return true;
    }
    const target = interaction.options.getMember("member");
    if (!target) {
      await fail(T("Участник не найден на сервере."));
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const action = sub === "up" ? "add" : "remove";
    const reason = interaction.options.getString("reason", true).trim();
    await interaction.editReply({ content: await runMemberAction(interaction, "rank", action, [target], reason) });
    return true;
  }

  if (commandName === "recruitment") {
    if (!memberCan(interaction.member, "applications.review")) {
      await deny(T("Эта команда доступна только администрации сервера."));
      return true;
    }
    await interaction.reply(await buildRecruitmentPayload(guildId));
    return true;
  }

  return false;
}

// Accepts an application with the chosen rank (null: no ranks) - from the
// "Accept" button, or the rank picker it opens.
async function acceptApplication(interaction, uid, rank) {
  const applicationEntry = findApplicationByUid(uid);
  if (!applicationEntry || applicationEntry[1].channelId !== interaction.channelId) {
    await interaction.reply({
      content: errorMessage(T("Заявка не найдена или не относится к этой ветке.")),
      flags: MessageFlags.Ephemeral
    });
    return;
  }
  const [applicationKey, application] = applicationEntry;
  if (["accepted", "rejected", "closed"].includes(application.status)) {
    await interaction.reply({ content: noticeMessage(T("Заявка уже закрыта.")), flags: MessageFlags.Ephemeral });
    return;
  }
  if (!lockTicketAction(applicationKey)) {
    await interaction.reply({ content: noticeMessage(T("Этим уже занимается другой администратор, подождите.")), flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferUpdate();
  const applications = getApplications();
  const member = interaction.guild.members.cache.get(application.userId)
    ?? await interaction.guild.members.fetch(application.userId).catch(() => null);
  if (!member) {
    releaseTicketAction(applicationKey);
    await interaction.followUp({
      content: errorMessage(T("Кандидат больше не находится на Discord-сервере.")),
      flags: MessageFlags.Ephemeral
    });
    return;
  }
  try {
    const { verifiedMemberRoleId } = getGuildConfig(member.guild.id);
    const acceptedRoleIds = verifiedMemberRoleId ? [verifiedMemberRoleId] : [];
    if (acceptedRoleIds.length) {
      await assertCanManageRankRoles(member, acceptedRoleIds, interaction.user.id);
      await member.roles.add(acceptedRoleIds, `Принята заявка в ${application.departmentName ?? T("семью")}`);
    }
    if (rank !== null && isModuleEnabled(member.guild.id, "ranks")) {
      const oldRank = getRankFromMemberRoles(member);
      await syncMemberRankRole(member, rank, interaction.user.id);
      await addUserAudit(member.id, "rank", {
        oldRank,
        newRank: rank,
        adminId: interaction.user.id,
        reason: "Принята заявка на вступление",
        guildId: member.guild.id
      });
    }
    // requestType is the department id for a real department, or the
    // "general" sentinel for the no-department flow - only append to a
    // real department's roster.
    if (application.requestType !== "general") {
      await addMemberToDepartment(interaction.guildId, application.requestType, member.id);
    }
  } catch (error) {
    releaseTicketAction(applicationKey);
    await interaction.followUp({
      content: errorMessage(T("Не удалось принять заявку: не получилось выдать роли кандидату. {0}", [error.message])),
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  application.status = "accepted";
  application.closedBy = interaction.user.id;
  application.closedAt = new Date().toISOString();
  application.updatedAt = application.closedAt;
  application.decisionReason = null;
  applications[applicationKey] = application;
  const announcementRemoved = await deleteApplicationAnnouncement(interaction.guild, application);
  if (announcementRemoved) {
    application.announcementChannelId = null;
    application.announcementMessageId = null;
  }
  await saveApplications(applications, interaction.guildId);

  const user = await interaction.client.users.fetch(application.userId).catch(() => null);
  if (application.messageId) {
    const applicationMessage = await interaction.channel.messages.fetch(application.messageId).catch(() => null);
    if (applicationMessage) {
      await applicationMessage.edit(buildApplicationMessagePayload(application, user)).catch(() => null);
    }
  }
  await dmUserEmbed(
    user,
    buildApplicationDmEmbed(
      application,
      T("Заявка {0} принята", [application.uid]),
      msg(interaction.guildId, "application.accepted.dm", { adminMention: `<@${interaction.user.id}>` }),
      0x27ae60
    )
  );
  const acceptedLog = new EmbedBuilder()
      .setColor(0x27ae60)
      .setTitle(T("Заявка принята | {0}", [application.uid]))
      .setDescription(msg(interaction.guildId, "application.accepted.adminlog", {
        adminMention: `<@${interaction.user.id}>`,
        applicantMention: `<@${application.userId}>`,
        channel: String(interaction.channel),
        rank: rank !== null && isModuleEnabled(interaction.guildId, "ranks") ? rankDisplayName(interaction.guildId, rank) : "—"
      }));
  await sendLog(interaction.guild, acceptedLog);
  // The rank picker closes with what was done.
  if (interaction.isStringSelectMenu()) {
    await interaction.editReply({
      content: successMessage(T("Заявка принята, ранг: {0}.", [rankDisplayName(interaction.guildId, rank)])),
      components: []
    }).catch(() => null);
  }
  // Public note in the application thread, so the applicant sees the
  // decision where they applied.
  await interaction.channel.send(successMessage(
    T("Заявку **{0}** принял <@{1}>.", [application.uid, interaction.user.id])
  )).catch(() => null);
  // The new member's personal channel.
  if (getGuildConfig(interaction.guildId).cabinetCategoryId) {
    const [icName, , staticId] = splitCharacterInfo(application.characterInfo);
    await features.createCabinet(interaction.guild, member, { icName, staticId }).catch(async (error) => {
      console.error(`[${interaction.guildId}] Personal cabinet failed:`, error);
      await interaction.followUp({
        content: noticeMessage(T("Заявка принята, но личный кабинет создать не удалось: {0}", [error.message])),
        flags: MessageFlags.Ephemeral
      }).catch(() => null);
    });
  }
  if (!await closeApplicationThread(interaction.channel, "Заявка принята")) {
    throw new Error(T("Заявка принята, но ветку не удалось закрыть"));
  }
  return;
}

async function handleInteraction(interaction) {
  const retiredComponent = /^(?:setup:|event:|application:(?:server(?:-pick|:)|start-in:))/;
  if (retiredComponent.test(interaction.customId ?? "")) {
    await interaction.reply({ content: noticeMessage(T("Эта кнопка больше не используется.")), flags: MessageFlags.Ephemeral });
    return;
  }
  const settings = interaction.isChatInputCommand() && interaction.commandName === "settings"
    || interaction.customId?.startsWith("settings:");
  if (interaction.guildId && settings) {
    await handleDiscordSettings(interaction, {
      onConfigChanged: refreshGuildPanels,
    });
    return;
  }
  if (interaction.isChatInputCommand() && !slashCommandNames.has(interaction.commandName)) {
    await interaction.reply({ content: noticeMessage("Эта команда больше не используется."), flags: MessageFlags.Ephemeral });
    return;
  }
  if (interaction.guildId && !interaction._confirmed && interaction.isChatInputCommand()) {
    void logCommandUsage(interaction);
  }

  if (interaction.guildId && (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit())) {
    const customId = interaction.customId ?? "";
    const moduleStates = moduleStatesOf(interaction.guildId);
    if (moduleStates?.afk === false && matchesModuleCustomId(customId, AFK_MODULE_CUSTOM_IDS, AFK_MODULE_CUSTOM_ID_PREFIXES)) {
      await replyModuleDisabled(interaction, T("AFK-лист"));
      return;
    }
    if (moduleStates?.tickets === false && matchesModuleCustomId(customId, TICKETS_MODULE_CUSTOM_IDS, TICKETS_MODULE_CUSTOM_ID_PREFIXES)) {
      await replyModuleDisabled(interaction, T("Обращения"));
      return;
    }
    if (moduleStates?.warnings === false && matchesModuleCustomId(customId, WARNINGS_MODULE_CUSTOM_IDS, WARNINGS_MODULE_CUSTOM_ID_PREFIXES)) {
      await replyModuleDisabled(interaction, T("Варны"));
      return;
    }
    if (moduleStates?.ranks === false && matchesModuleCustomId(customId, RANKS_MODULE_CUSTOM_IDS, RANKS_MODULE_CUSTOM_ID_PREFIXES)) {
      await replyModuleDisabled(interaction, T("Ранги"));
      return;
    }
  }

  if (interaction.isButton() && interaction.customId.startsWith("action-cancel:")) {
    const id = interaction.customId.slice("action-cancel:".length);
    const pending = pendingConfirmations.get(id);
    if (!pending || pending.ownerId !== interaction.user.id) {
      await interaction.deferUpdate().catch(() => null);
      return;
    }
    pendingConfirmations.delete(id);
    if (pending.restore) {
      await interaction.update(await pending.restore());
      return;
    }
    await interaction.deferUpdate();
    await interaction.deleteReply().catch(() => null);
    return;
  }
  if (interaction.isButton() && interaction.customId.startsWith("action-confirm:")) {
    const id = interaction.customId.slice("action-confirm:".length);
    const pending = pendingConfirmations.get(id);
    if (!pending || pending.ownerId !== interaction.user.id || pending.expiresAt < Date.now()) {
      pendingConfirmations.delete(id);
      await interaction.update({ content: noticeMessage(T("Время подтверждения истекло.")), components: [] }).catch(() => null);
      return;
    }
    pendingConfirmations.delete(id);
    try {
      await handleInteraction(confirmedInteraction(pending.interaction, interaction));
    } catch (error) {
      console.error("Confirmed interaction processing failed:", error);
      await interaction.editReply({
        content: errorMessage(T("Не удалось выполнить действие из-за внутренней ошибки. Попробуйте ещё раз.")),
        components: []
      }).catch(() => null);
    }
    return;
  }
  // Personal cabinets (features.js).
  if (interaction.guildId && (interaction.isButton() || interaction.isModalSubmit()) && features.isFeatureInteraction(interaction)) {
    await features.handleFeatureInteraction(interaction);
    return;
  }

  // "Вызвать на обзвон" in an application thread.
  if (interaction.isButton() && interaction.customId.startsWith("application:call:")) {
    if (!isApplicationReviewer(interaction.member)) {
      await interaction.reply({ content: noticeMessage(T("Вызывать на обзвон может только тот, кто рассматривает заявки.")), flags: MessageFlags.Ephemeral });
      return;
    }
    const entry = findApplicationByUid(interaction.customId.slice("application:call:".length));
    if (!entry || entry[1].channelId !== interaction.channelId || ["accepted", "rejected", "closed"].includes(entry[1].status)) {
      await interaction.reply({ content: errorMessage(T("Заявка не найдена или уже закрыта.")), flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const { dmSent } = await features.callToInterview(interaction.guild, entry[1], interaction.user.id, interaction.channel);
      await interaction.editReply({ content: successMessage(dmSent ? T("Кандидат вызван на обзвон: уведомление отправлено в ветку и в ЛС.") : T("Кандидат вызван на обзвон в ветке (ЛС у него закрыты).")) });
    } catch (error) {
      await interaction.editReply({ content: errorMessage(error.message) });
    }
    return;
  }

  // The AFK channel's own panel: every answer is private, the panel itself
  // never changes.
  if (interaction.isButton() && interaction.customId === "afk_panel:list") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const panel = buildGameAfkPanel(interaction.guildId, await getActiveGameAfkSessions(interaction.guildId));
    const embed = EmbedBuilder.from(panel.embeds[0]).setTitle(T("Список AFK")).setDescription(null);
    await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    return;
  }
  if (interaction.isButton() && interaction.customId === "afk_panel:start") {
    const current = await getGameAfkSessionQuick(interaction.guildId, interaction.user.id);
    if (current !== AFK_LOOKUP_TIMEOUT && current && Date.parse(current.expiresAt) > Date.now()) {
      await interaction.reply({
        content: noticeMessage(T("Вы уже находитесь в AFK и вернётесь {0}.", [gameAfkTimestamp(current.expiresAt)])),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (current && current !== AFK_LOOKUP_TIMEOUT) void removeGameAfkSession(interaction.guildId, interaction.user.id);
    await interaction.showModal(buildGameAfkModal(interaction.guildId, "afk_panel"));
    return;
  }
  if (interaction.isButton() && interaction.customId === "afk_panel:return") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const session = await removeGameAfkSession(interaction.guildId, interaction.user.id);
    if (!session) {
      await interaction.editReply({ content: noticeMessage(T("Вы сейчас не находитесь в AFK.")) });
      return;
    }
    await interaction.editReply({ content: successMessage(T("Вы вернулись из AFK.")) });
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(0x27ae60)
      .setTitle(T("Пользователь вернулся из AFK"))
      .setDescription(msg(interaction.guildId, "afk.return.adminlog", {
        userMention: `<@${interaction.user.id}>`,
        reason: String(session.reason).slice(0, 1024),
        startedAt: gameAfkTimestamp(session.startedAt, "F"),
        plannedUntil: gameAfkTimestamp(session.expiresAt, "F")
      })));
    return;
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith("afk_panel:start-submit:")) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reason = interaction.fields.getTextInputValue("reason").trim();
    const hours = Number(interaction.fields.getTextInputValue("duration").trim().replace(",", "."));
    const maxHours = getGuildConfig(interaction.guildId).afkMaxHours;
    if (!Number.isFinite(hours) || hours <= 0 || hours > maxHours) {
      await interaction.editReply({ content: errorMessage(T("Укажите длительность больше 0 и не более {0} ч., например: 1 или 0,5.", [maxHours])) });
      return;
    }
    const current = await getGameAfkSession(interaction.guildId, interaction.user.id);
    if (current && Date.parse(current.expiresAt) > Date.now()) {
      await interaction.editReply({ content: noticeMessage(T("Вы уже находитесь в AFK и вернётесь {0}.", [gameAfkTimestamp(current.expiresAt)])) });
      return;
    }
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + hours * 60 * 60 * 1000);
    await saveGameAfkSession({ guildId: interaction.guildId, userId: interaction.user.id, reason, startedAt, expiresAt });
    await interaction.editReply({ content: successMessage(T("Вы ушли в AFK и вернётесь {0}.", [gameAfkTimestamp(expiresAt.toISOString())])) });
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(0x2f80ed)
      .setTitle(T("Пользователь ушёл в AFK"))
      .setDescription(msg(interaction.guildId, "afk.start.adminlog", {
        userMention: `<@${interaction.user.id}>`,
        expiresAt: gameAfkTimestamp(expiresAt.toISOString(), "F"),
        reason: reason.slice(0, 1024),
        durationLabel: T("{0} ч.", [hours])
      })));
    return;
  }

  if (interaction.isButton() && interaction.customId === "game_afk:return" && !interaction._confirmed) {
    const current = await getGameAfkSessionQuick(interaction.guildId, interaction.user.id);
    if (current !== AFK_LOOKUP_TIMEOUT && (!current || Date.parse(current.expiresAt) <= Date.now())) {
      if (current) {
        void removeGameAfkSession(interaction.guildId, interaction.user.id);
      }
      await interaction.reply({
        content: noticeMessage(T("Вы сейчас не находитесь в AFK.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
  }

  const confirmation = confirmationText(interaction);
  if (confirmation) {
    // Leaving AFK is asked right in the AFK panel, which then shows the result.
    if (interaction.isButton() && interaction.customId === "game_afk:return") {
      const guildId = interaction.guildId;
      await requestActionConfirmation(interaction, confirmation, {
        inPlace: true,
        panelKey: `${guildId}:${interaction.user.id}`,
        restore: async () => buildGameAfkPanel(guildId, await getActiveGameAfkSessions(guildId))
      });
      return;
    }
    await requestActionConfirmation(interaction, confirmation);
    return;
  }

  if (interaction.isButton() && interaction.customId === "game_afk:start") {
    const current = await getGameAfkSessionQuick(interaction.guildId, interaction.user.id);
    if (current !== AFK_LOOKUP_TIMEOUT && current && Date.parse(current.expiresAt) > Date.now()) {
      await interaction.reply({
        content: noticeMessage(T("Вы уже находитесь в AFK и вернётесь {0}.", [gameAfkTimestamp(current.expiresAt)])),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (current && current !== AFK_LOOKUP_TIMEOUT) void removeGameAfkSession(interaction.guildId, interaction.user.id);
    await interaction.showModal(buildGameAfkModal(interaction.guildId));
    return;
  }

  if (interaction.isButton() && interaction.customId === "game_afk:return") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const session = await removeGameAfkSession(interaction.guildId, interaction.user.id);
    if (!session) {
      await interaction.editReply({ content: noticeMessage(T("Вы сейчас не находитесь в AFK.")) });
      return;
    }
    const activeSessions = await getActiveGameAfkSessions(interaction.guildId);
    await interaction.editReply(buildGameAfkPanel(interaction.guildId, activeSessions));
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(0x27ae60)
      .setTitle(T("Пользователь вернулся из AFK"))
      .setDescription(msg(interaction.guildId, "afk.return.adminlog", {
        userMention: `<@${interaction.user.id}>`,
        reason: String(session.reason).slice(0, 1024),
        startedAt: gameAfkTimestamp(session.startedAt, "F"),
        plannedUntil: gameAfkTimestamp(session.expiresAt, "F")
      })));
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("game_afk:start-submit:")) {
    await interaction.deferUpdate();
    const reason = interaction.fields.getTextInputValue("reason").trim();
    const hours = Number(interaction.fields.getTextInputValue("duration").trim().replace(",", "."));
    const maxHours = getGuildConfig(interaction.guildId).afkMaxHours;
    if (!Number.isFinite(hours) || hours <= 0 || hours > maxHours) {
      await interaction.editReply({
        content: errorMessage(T("Укажите длительность больше 0 и не более {0} ч., например: 1 или 0,5.", [maxHours]))
      });
      return;
    }
    const current = await getGameAfkSession(interaction.guildId, interaction.user.id);
    if (current && Date.parse(current.expiresAt) > Date.now()) {
      await interaction.editReply({
        content: noticeMessage(T("Вы уже находитесь в AFK и вернётесь {0}.", [gameAfkTimestamp(current.expiresAt)]))
      });
      return;
    }
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + hours * 60 * 60 * 1000);
    await saveGameAfkSession({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      reason,
      startedAt,
      expiresAt
    });
    const activeSessions = await getActiveGameAfkSessions(interaction.guildId);
    await interaction.editReply(buildGameAfkPanel(interaction.guildId, activeSessions));
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(0x2f80ed)
      .setTitle(T("Пользователь ушёл в AFK"))
      .setDescription(msg(interaction.guildId, "afk.start.adminlog", {
        userMention: `<@${interaction.user.id}>`,
        expiresAt: gameAfkTimestamp(expiresAt.toISOString(), "F"),
        reason: reason.slice(0, 1024),
        durationLabel: T("{0} ч.", [hours])
      })));
    return;
  }

  if (interaction.isChatInputCommand()) {
    const commandName = interaction.commandName;

    if (commandName === "ping") {
      const roundTrip = Date.now() - interaction.createdTimestamp;
      const wsPing = Math.round(interaction.client.ws.ping);
      await interaction.reply({
        content: successMessage(
          T("Понг! Задержка ответа: **{0} мс**, WebSocket: **{1} мс**.", [roundTrip, wsPing >= 0 ? wsPing : "—"])
        ),
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (commandName === "move" && !memberCan(interaction.member, "moderation")) {
      await interaction.reply({ content: noticeMessage(T("Эта команда доступна только администрации сервера.")), flags: MessageFlags.Ephemeral });
      return;
    }

    if (commandName === "move") {
      const source = interaction.options.getChannel("from", true);
      const destination = interaction.options.getChannel("to", true);

      if (source.type !== ChannelType.GuildVoice || destination.type !== ChannelType.GuildVoice) {
        await interaction.reply({
          content: errorMessage(T("Нужно выбрать два обычных голосовых канала.")),
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (source.id === destination.id) {
        await interaction.reply({
          content: errorMessage(T("Исходный и целевой каналы должны отличаться.")),
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const botMember = interaction.guild.members.me;
      if (
        !botMember?.permissionsIn(source).has(PermissionFlagsBits.MoveMembers) ||
        !botMember.permissionsIn(destination).has(PermissionFlagsBits.Connect)
      ) {
        await interaction.reply({
          content: errorMessage(T("У бота недостаточно прав для перемещения участников между этими каналами.")),
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await interaction.editReply({
        content: loadingMessage(T("Пожалуйста, подождите, участники перемещаются..."))
      });
      const members = [...source.members.values()];
      let moved = 0;
      const failed = [];

      for (const member of members) {
        try {
          await member.voice.setChannel(
            destination,
            `/move: ${interaction.user.tag} (${interaction.user.id})`
          );
          moved += 1;
        } catch {
          failed.push(member.id);
        }
      }

      const result = [
        T("Перемещено из {0} в {1}: **{2}/{3}**.", [source, destination, moved, members.length])
      ];
      if (failed.length) {
        result.push(T("Не удалось переместить: {0}.", [failed.map((id) => `<@${id}>`).join(", ")]));
      }
      await sendLog(
        interaction.guild,
        new EmbedBuilder()
          .setColor(0x2f80ed)
          .setTitle(T("Перемещение голосового канала"))
          .setDescription(T("<@{0}> переместил участников из {1} в {2}.", [interaction.user.id, source, destination]))
          .addFields(
            { name: T("Результат"), value: `${moved}/${members.length}`, inline: true },
            { name: T("Не перемещены"), value: failed.length ? failed.map((id) => `<@${id}>`).join(", ").slice(0, 1024) : T("Нет") }
          )
      );
      await interaction.editReply({ content: successMessage(result.join("\n")) });
      return;
    }

    if (await handleMemberCommand(interaction)) return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("profile:")) {
    const [, action, ownerId, targetId, rawPage] = interaction.customId.split(":");
    if (interaction.user.id !== ownerId) {
      await interaction.reply({ content: noticeMessage(T("Эти кнопки принадлежат автору команды.")), flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferUpdate();

    if (["warn", "rank"].includes(action)) {
      const page = Number.parseInt(rawPage, 10);
      await interaction.editReply(buildProfileHistory(interaction.guildId, action, targetId, ownerId, Number.isFinite(page) ? page : 0));
      return;
    }

    if (action === "notify") {
      if (ownerId !== targetId) {
        await interaction.editReply(embedToComponentPayload(
          new EmbedBuilder().setDescription(noticeMessage(T("Настройку уведомлений может менять только владелец профиля.")))
        ));
        return;
      }
      const updatedRecord = await updateUserRecord(targetId, (record) => {
        record.dmNotifications = !record.dmNotifications;
      });
      await sendLog(
        interaction.guild,
        new EmbedBuilder()
          .setColor(updatedRecord.dmNotifications ? 0x27ae60 : 0xeb5757)
          .setTitle(T("Личные уведомления изменены"))
          .setDescription(T("<@{0}> **{1}** уведомления бота.", [targetId, updatedRecord.dmNotifications ? T("включил") : T("выключил")]))
      );
    }

    const target = await interaction.client.users.fetch(targetId).catch(() => interaction.user);
    const member = await interaction.guild.members.fetch(targetId).catch(() => null);
    const rank = getRankFromMemberRoles(member);
    const warnCount = await syncWarningsFromMemberRoles(member);
    await interaction.editReply(embedToComponentPayload(
      memberEmbed(target, rank, warnCount, member),
      [profileButtons(interaction.guildId, ownerId, targetId)]
    ));
    return;
  }

  if (interaction.isButton() && interaction.customId === "support:create") {
    const nonce = crypto.randomBytes(6).toString("hex");
    await interaction.reply(buildSupportTypeSelectPayload(nonce, interaction.member));
    return;
  }

  // The type picked right on the requests panel: straight to its form.
  if (interaction.isStringSelectMenu() && interaction.customId === "support:create") {
    const type = findSupportType(interaction.guildId, interaction.values[0]);
    const denial = supportTypeDenial(type, interaction.member);
    if (denial) {
      await interaction.reply({
        content: noticeMessage(`${T("Этот тип заявки вам сейчас недоступен.")} ${denial}`),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    await interaction.showModal(buildSupportDetailsModal(crypto.randomBytes(6).toString("hex"), type));
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId.startsWith("support:type_select:")) {
    const nonce = interaction.customId.slice("support:type_select:".length);
    const type = findSupportType(interaction.guildId, interaction.values[0]);
    if (!isSupportTypeAvailable(type, interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Этот тип заявки вам сейчас недоступен.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    await interaction.showModal(buildSupportDetailsModal(nonce, type));
    return;
  }

  if (interaction.isButton() && interaction.customId === "support:profile") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    const rank = getRankFromMemberRoles(member);
    const warnCount = await syncWarningsFromMemberRoles(member);
    await interaction.editReply(embedToComponentPayload(
      memberEmbed(interaction.user, rank, warnCount, member),
      [profileButtons(interaction.guildId, interaction.user.id, interaction.user.id)]
    ));
    return;
  }


  if (interaction.isButton() && interaction.customId === "support:warnings") {
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) return;
    await syncWarningsFromMemberRoles(member);
    await interaction.reply(buildWarningsInfo(member));
    return;
  }

  if (interaction.isButton() && interaction.customId === "support:afk") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const panelKey = `${interaction.guildId}:${interaction.user.id}`;
    const previousPanel = activeAfkPanels.get(panelKey);
    activeAfkPanels.set(panelKey, interaction);
    setTimeout(() => {
      if (activeAfkPanels.get(panelKey) === interaction) activeAfkPanels.delete(panelKey);
    }, AFK_PANEL_LIFETIME_MS).unref();
    if (previousPanel && previousPanel !== interaction) {
      await previousPanel.deleteReply().catch(() => null);
    }
    const sessions = await getActiveGameAfkSessions(interaction.guildId);
    if (activeAfkPanels.get(panelKey) !== interaction) {
      await interaction.deleteReply().catch(() => null);
      return;
    }
    await interaction.editReply(buildGameAfkPanel(interaction.guildId, sessions));
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === "recruitment:pick") {
    if (!memberCan(interaction.member, "applications.review")) {
      await interaction.reply({ content: noticeMessage(T("Это действие доступно только администрации сервера.")), flags: MessageFlags.Ephemeral });
      return;
    }
    const payload = await buildRecruitmentPayload(interaction.guildId, interaction.values[0]);
    delete payload.flags; // an update can't change a message's flags
    await interaction.update(payload);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("recruitment:set:")) {
    if (!memberCan(interaction.member, "applications.review")) {
      await interaction.reply({
        content: noticeMessage(T("Эту настройку может менять только администрация сервера.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const [, , target, rawOpen] = interaction.customId.split(":");
    const open = rawOpen === "1";
    let name;
    let alreadySet;
    if (target === "family") {
      name = T("семью");
      alreadySet = isFamilyRecruitmentOpen(interaction.guildId) === open;
      if (!alreadySet) await updateGuildConfig(interaction.guildId, { recruitmentOpen: open });
    } else {
      const department = await getDepartmentById(interaction.guildId, target);
      if (!department) {
        await interaction.update({ content: errorMessage(T("Отдел не найден - возможно, его уже удалили.")), embeds: [], components: [] });
        return;
      }
      name = department.name;
      alreadySet = department.recruitmentOpen === open;
      if (!alreadySet) await updateDepartmentForGuild(interaction.guildId, target, { recruitmentOpen: open });
    }
    const payload = await buildRecruitmentPayload(interaction.guildId, target === "family" ? null : target);
    delete payload.flags; // an update can't change a message's flags
    if (alreadySet) {
      await interaction.update(payload);
      await interaction.followUp({
        content: noticeMessage(T("Набор в {0} уже {1}.", [name, open ? T("открыт") : T("закрыт")])),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    await interaction.update(payload);
    await refreshApplicationPanel(interaction.guild).catch(() => null);
    await sendLog(interaction.guild, new EmbedBuilder()
      .setColor(open ? 0x27ae60 : 0xeb5757)
      .setTitle(T("Набор {0}", [open ? T("открыт") : T("закрыт")]))
      .setDescription(T("<@{0}> изменил статус набора в **{1}**.", [interaction.user.id, name])));
    await interaction.followUp({
      content: successMessage(T("Набор в {0} **{1}**!", [name, open ? T("открыт") : T("закрыт")])),
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("support:close:")) {
    if (!memberCan(interaction.member, "tickets.manage")) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может обрабатывать обращения.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("support:close:".length);
    const tickets = getSupportTickets();
    const entry = Object.entries(tickets).find(
      ([, ticket]) => ticket.uid === uid && ticket.channelId === interaction.channelId
    );
    if (!entry) {
      await interaction.reply({ content: errorMessage(T("Обращение не найдено.")), flags: MessageFlags.Ephemeral });
      return;
    }
    const [ticketKey, ticket] = entry;
    if (ticket.status === "closed") {
      await interaction.reply({ content: noticeMessage(T("Обращение уже закрыто.")), flags: MessageFlags.Ephemeral });
      return;
    }
    if (ticket.requestType === "rank_change") {
      const member = interaction.guild.members.cache.get(ticket.userId)
        ?? await interaction.guild.members.fetch(ticket.userId).catch(() => null);
      if (!member) {
        await interaction.reply({ content: errorMessage(T("Участник не найден на сервере.")), flags: MessageFlags.Ephemeral });
        return;
      }
      const oldRank = getRankFromMemberRoles(member);
      const unavailable = rankChangeUnavailableReason(interaction.guildId, oldRank);
      if (unavailable) {
        await interaction.reply({ content: errorMessage(unavailable), flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.showModal(buildRankChangeCloseModal(interaction.guildId, uid));
      return;
    }

    if (ticket.requestType === "warn_removal") {
      await interaction.showModal(buildWarnRemovalCloseModal(uid));
      return;
    }

    if (!lockTicketAction(ticketKey)) {
      await interaction.reply({ content: noticeMessage(T("Этим уже занимается другой администратор, подождите.")), flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    await finalizeSupportTicketClose(interaction, ticketKey, ticket, tickets);
    await interaction.editReply({
      content: successMessage(msg(interaction.guildId, "ticket.close.reply", { uid: ticket.uid }))
    });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("support:warn-close:")) {
    if (!memberCan(interaction.member, "warns.manage")) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может обрабатывать обращения.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("support:warn-close:".length);
    const tickets = getSupportTickets();
    const entry = Object.entries(tickets).find(
      ([, ticket]) => ticket.uid === uid && ticket.channelId === interaction.channelId
    );
    if (!entry) {
      await interaction.reply({ content: errorMessage(T("Обращение не найдено.")), flags: MessageFlags.Ephemeral });
      return;
    }
    const [ticketKey, ticket] = entry;
    if (ticket.status === "closed") {
      await interaction.reply({ content: noticeMessage(T("Обращение уже закрыто.")), flags: MessageFlags.Ephemeral });
      return;
    }
    if (!lockTicketAction(ticketKey)) {
      await interaction.reply({ content: noticeMessage(T("Этим уже занимается другой администратор, подождите.")), flags: MessageFlags.Ephemeral });
      return;
    }

    const conditionMet = interaction.fields.getStringSelectValues("condition_met")[0] === "yes";

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let sideEffectNote;
    if (conditionMet) {
      const member = interaction.guild.members.cache.get(ticket.userId)
        ?? await interaction.guild.members.fetch(ticket.userId).catch(() => null);
      if (!member) {
        releaseTicketAction(ticketKey);
        await interaction.editReply({ content: errorMessage(T("Участник не найден на сервере.")) });
        return;
      }
      await syncWarningsFromMemberRoles(member);
      const warnings = getWarnings(member.guild.id);
      warnings[member.id] ??= { active: [], history: [] };
      const removed = warnings[member.id].active.pop();
      if (!removed) {
        releaseTicketAction(ticketKey);
        await interaction.editReply({ content: errorMessage(T("У участника нет активных предупреждений.")) });
        return;
      }
      await saveWarnings(member.guild.id, warnings, [member.id]);
      await addUserAudit(member.id, "warn", {
        action: "remove",
        adminId: interaction.user.id,
        reason: `Заявка на снятие варна ${ticket.uid}`,
        warnReason: removed.reason,
        guildId: member.guild.id
      });
      await syncWarnRoles(member, warnings[member.id].active.length);
      sideEffectNote = msg(interaction.guildId, "ticket.sideEffect.warnRemoved", { remaining: warnings[member.id].active.length });
    } else {
      sideEffectNote = msg(interaction.guildId, "ticket.sideEffect.warnNotRemoved");
    }

    await finalizeSupportTicketClose(interaction, ticketKey, ticket, tickets, sideEffectNote);
    await interaction.editReply({
      content: successMessage(msg(interaction.guildId, "ticket.close.reply", { uid: ticket.uid }))
    });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("support:rank-change-close:")) {
    if (!memberCan(interaction.member, "ranks.manage")) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может обрабатывать обращения.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("support:rank-change-close:".length);
    const tickets = getSupportTickets();
    const entry = Object.entries(tickets).find(
      ([, ticket]) => ticket.uid === uid && ticket.channelId === interaction.channelId
    );
    if (!entry) {
      await interaction.reply({ content: errorMessage(T("Обращение не найдено.")), flags: MessageFlags.Ephemeral });
      return;
    }
    const [ticketKey, ticket] = entry;
    if (ticket.status === "closed") {
      await interaction.reply({ content: noticeMessage(T("Обращение уже закрыто.")), flags: MessageFlags.Ephemeral });
      return;
    }
    if (!lockTicketAction(ticketKey)) {
      await interaction.reply({ content: noticeMessage(T("Этим уже занимается другой администратор, подождите.")), flags: MessageFlags.Ephemeral });
      return;
    }

    const conditionsMet = interaction.fields.getStringSelectValues("conditions_met")[0] === "yes";

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const member = interaction.guild.members.cache.get(ticket.userId)
      ?? await interaction.guild.members.fetch(ticket.userId).catch(() => null);
    if (!member) {
      releaseTicketAction(ticketKey);
      await interaction.editReply({ content: errorMessage(T("Участник не найден на сервере.")) });
      return;
    }

    let sideEffectNote;
    if (conditionsMet) {
      const oldRank = getRankFromMemberRoles(member);
      const unavailable = rankChangeUnavailableReason(interaction.guildId, oldRank);
      if (unavailable) {
        releaseTicketAction(ticketKey);
        await interaction.editReply({ content: errorMessage(unavailable) });
        return;
      }
      const newRank = nextRankFor(interaction.guildId, oldRank);
      try {
        await syncMemberRankRole(member, newRank, interaction.user.id);
        await addUserAudit(member.id, "rank", {
          oldRank,
          newRank,
          adminId: interaction.user.id,
          reason: `Заявка на изменение ранга ${ticket.uid}`,
          guildId: member.guild.id
        });
        sideEffectNote = msg(interaction.guildId, "ticket.sideEffect.rankChanged", { oldRank, newRank });
      } catch (error) {
        releaseTicketAction(ticketKey);
        await interaction.editReply({ content: errorMessage(T("Не удалось изменить ранг: {0}", [error.message])) });
        return;
      }
    } else {
      sideEffectNote = msg(interaction.guildId, "ticket.sideEffect.rankNotChanged");
    }

    await finalizeSupportTicketClose(interaction, ticketKey, ticket, tickets, sideEffectNote);
    await interaction.editReply({
      content: successMessage(msg(interaction.guildId, "ticket.close.reply", { uid: ticket.uid }))
    });
    return;
  }

  if (interaction.isButton() && interaction.customId === "application:info") {
    await interaction.reply({ content: msg(interaction.guildId, "application.info.ephemeral"), flags: MessageFlags.Ephemeral });
    return;
  }

  if (
    (interaction.isStringSelectMenu() && interaction.customId === "application:start") ||
    (interaction.isButton() && interaction.customId === "application:start:general")
  ) {
    await startApplication(interaction, interaction.isStringSelectMenu() ? interaction.values[0] : null);
    return;
  }

  // "Accept": first which rank the newcomer gets (the server's ladder, lowest
  // first), then the application is accepted with it. Without ranks it's
  // accepted straight away.
  if (interaction.isButton() && interaction.customId.startsWith("application:accept:")) {
    if (!isApplicationReviewer(interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может принимать заявки.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("application:accept:".length);
    const ranks = isModuleEnabled(interaction.guildId, "ranks") ? rankOrderFor(interaction.guildId) : [];
    if (!ranks.length) {
      await acceptApplication(interaction, uid, null);
      return;
    }
    const select = new StringSelectMenuBuilder()
      .setCustomId(`application:accept-rank:${uid}`)
      .setPlaceholder(T("Выберите ранг"))
      // No pre-selected option: Discord sends nothing when the default one
      // is picked again, so the lowest rank couldn't be chosen.
      .addOptions(ranks.slice(0, 25).map((rank) => ({
        label: String(rankDisplayName(interaction.guildId, rank)).slice(0, 100),
        description: T("Ранг {0}", [rank]),
        value: String(rank)
      })));
    await interaction.reply({
      content: T("Какой ранг выдать кандидату? Заявка будет принята сразу после выбора."),
      components: [new ActionRowBuilder().addComponents(select)],
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId.startsWith("application:accept-rank:")) {
    if (!isApplicationReviewer(interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может принимать заявки.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("application:accept-rank:".length);
    const rank = Number(interaction.values[0]);
    if (!rankOrderFor(interaction.guildId).includes(rank)) {
      await interaction.update({ content: errorMessage(T("Этого ранга больше нет в настройках. Нажмите «Принять» ещё раз.")), components: [] });
      return;
    }
    await acceptApplication(interaction, uid, rank);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith("application:reject:")) {
    if (!isApplicationReviewer(interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может отклонять заявки.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const uid = interaction.customId.slice("application:reject:".length);
    const applicationEntry = findApplicationByUid(uid);
    if (!applicationEntry || applicationEntry[1].channelId !== interaction.channelId) {
      await interaction.reply({
        content: errorMessage(T("Заявка не найдена или не относится к этой ветке.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const application = applicationEntry[1];
    if (["accepted", "rejected", "closed"].includes(application.status)) {
      await interaction.reply({ content: noticeMessage(T("Заявка уже закрыта.")), flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.showModal(buildApplicationRejectionModal(uid, interaction.guildId));
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("support:create-submit:")) {
    const [, , , requestType] = interaction.customId.split(":");
    const type = findSupportType(interaction.guildId, requestType);
    if (!type) {
      await interaction.reply({
        content: errorMessage(T("Не удалось проверить форму. Выберите тип заявки заново.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (!isSupportTypeAvailable(type, interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Этот тип заявки вам сейчас недоступен.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const values = type.questions.slice(0, 5).map((question, index) => ({
      label: question.label,
      value: readQuestionAnswer(interaction.fields, `f${index}`, question),
      isLink: question.isLink
    }));
    if (values.some(({ value, isLink }) => isLink && value && !isValidLinkUrl(value))) {
      await interaction.reply({
        content: errorMessage(T("Не удалось проверить форму. В полях со ссылкой укажите корректную ссылку (начинается с http:// или https://).")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const details = values.filter(({ value }) => value).map(({ label, value }) => `${label}: ${value}`).join("\n");
    if (!details) {
      await interaction.reply({
        content: errorMessage(T("Не удалось проверить форму. Заполните поля заявки.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    await createGeneralSupportTicket(interaction, requestType, details);
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("application:reject-reason:")) {
    if (!isApplicationReviewer(interaction.member)) {
      await interaction.reply({
        content: noticeMessage(T("Только ответственная администрация может отклонять заявки.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const uid = interaction.customId.split(":")[2];
    const applicationEntry = findApplicationByUid(uid);
    if (!applicationEntry || applicationEntry[1].channelId !== interaction.channelId) {
      await interaction.reply({
        content: errorMessage(T("Заявка не найдена или не относится к этой ветке.")),
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    const [applicationKey, application] = applicationEntry;
    if (["accepted", "rejected", "closed"].includes(application.status)) {
      await interaction.reply({ content: noticeMessage(T("Заявка уже закрыта.")), flags: MessageFlags.Ephemeral });
      return;
    }
    if (!lockTicketAction(applicationKey)) {
      await interaction.reply({ content: noticeMessage(T("Этим уже занимается другой администратор, подождите.")), flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: loadingMessage(T("Пожалуйста, подождите, заявка отклоняется..."))
    });
    const reason = readApplicationRejectReason(interaction);
    if (!reason) {
      releaseTicketAction(applicationKey);
      await interaction.editReply({ content: errorMessage(T("Причина отказа не найдена - список причин изменился. Откройте форму заново.")) });
      return;
    }
    await rejectApplication(interaction.guild, interaction.channel, applicationKey, application, {
      reason,
      decidedBy: interaction.user.id
    });
    await interaction.editReply({ content: successMessage(T("Заявка **{0}** отклонена!", [application.uid])) });
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith("family_application:")) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const [, departmentIdRaw] = interaction.customId.split(":");
    const isGeneral = !departmentIdRaw || departmentIdRaw === "general";
    if (isGeneral && !isFamilyRecruitmentOpen(interaction.guildId)) {
      await interaction.editReply({ content: noticeMessage(T("Набор в семью сейчас закрыт.")) });
      return;
    }
    let departmentName = T("семью");
    let department = null;
    if (!isGeneral) {
      department = await getDepartmentById(interaction.guildId, departmentIdRaw);
      if (!department) {
        await interaction.editReply({ content: errorMessage(T("Не удалось определить выбранный состав.")) });
        return;
      }
      if (!department.recruitmentOpen) {
        await interaction.editReply({
          content: noticeMessage(T("Набор в {0} уже закрыт.", [department.name]))
        });
        return;
      }
      departmentName = department.name;
    }

    const rank = await getRankFromUser(interaction.guild, interaction.user.id);
    if (rank) {
      await interaction.editReply({
        content: noticeMessage(T("Подать заявку на вступление можно только участникам без роли в семье."))
      });
      return;
    }

    const applications = getApplications();
    const existingApplication = getLatestApplicationForUser(interaction.guildId, interaction.user.id, applications);
    if (existingApplication && !["accepted", "rejected", "closed"].includes(existingApplication.status)) {
      await interaction.editReply({ content: noticeMessage(T("У вас уже есть активная заявка на вступление.")) });
      return;
    }
    if (existingApplication?.status === "rejected") {
      const rejectedAt = Date.parse(existingApplication.closedAt ?? "");
      const retryAt = rejectedAt + applicationRetryCooldownMs(interaction.guildId);
      if (Number.isFinite(rejectedAt) && Date.now() < retryAt) {
        await interaction.editReply({
          content: noticeMessage(T("После отклонения заявки новую можно подать {0}.", [discordTimestampFromMs(retryAt)]))
        });
        return;
      }
    }

    const characterInfo = interaction.fields.getTextInputValue("character");
    const customQuestions = applicationQuestionsFor(interaction.guildId, department).slice(0, 4);
    const customAnswers = customQuestions.map((question, index) => ({
      label: question.label,
      value: readQuestionAnswer(interaction.fields, `q${index}`, question)
    }));

    await interaction.editReply({
      content: loadingMessage(T("Пожалуйста, подождите, ваша заявка создаётся..."))
    });

    const uid = createTicketUid("A", applications, getSupportTickets());
    const applicationKey = `${interaction.user.id}-${Date.now()}`;
    const channel = await createApplicationChannel(interaction, uid);
    const application = {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      uid,
      channelId: channel.id,
      messageId: null,
      status: "new",
      requestType: isGeneral ? "general" : departmentIdRaw,
      departmentName,
      characterInfo,
      customAnswers,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    applications[applicationKey] = application;
    await saveApplications(applications, interaction.guildId);

    const message = await channel.send(buildApplicationMessagePayload(application, interaction.user));
    applications[applicationKey].messageId = message.id;
    await saveApplications(applications, interaction.guildId);

    await addTicketThreadMembers(channel, [interaction.user.id]);
    await interaction.editReply({
      content: successMessage(msg(interaction.guildId, "application.submitted.channel.notice", { channel: String(channel) }))
    });
    await dmUserEmbed(
      interaction.user,
      buildApplicationDmEmbed(
        application,
        T("Заявка создана"),
        msg(interaction.guildId, "application.submitted.dm", { guildName: interaction.guild.name }),
        0x56ccf2,
        [
          { name: T("Статус"), value: applicationStatusLabel(application.status), inline: true }
        ]
      )
    );
    await channel.setInvitable(false, "Все участники заявки добавлены").catch((error) => {
      console.error(`Failed to disable invitations for ticket thread ${channel.id}:`, error);
    });

    const applicationsChannelId = getGuildConfig(interaction.guildId).applicationsChannelId;
    const applicationsChannel = applicationsChannelId
      ? await interaction.guild.channels.fetch(applicationsChannelId).catch(() => null)
      : null;
    if (applicationsChannel?.isTextBased() && applicationsChannel.id !== channel.id) {
      const announcement = await applicationsChannel.send(
        noticeMessage(msg(interaction.guildId, "application.submitted.announcement", {
          departmentName: application.departmentName,
          uid,
          channel: String(channel)
        }))
      );
      const latestApplications = getApplications();
      if (latestApplications[applicationKey]?.channelId === channel.id) {
        latestApplications[applicationKey].announcementChannelId = applicationsChannel.id;
        latestApplications[applicationKey].announcementMessageId = announcement.id;
        await saveApplications(latestApplications, interaction.guildId);
      }
    }

    // Same reasoning as buildApplicationMessagePayload's departmentLine -
    // "семью" is the no-department default, not a real department.
    const departmentLine = isGeneral ? "" : T("Отдел: **{0}**\n", [application.departmentName]);
    const extraField = application.customAnswers?.length
      ? `${application.customAnswers[0].label}: ${String(application.customAnswers[0].value).slice(0, 1024)}`
      : T("OOC возраст: {0}", [String(application.oocAge).slice(0, 1024)]);
    await sendLog(
      interaction.guild,
      new EmbedBuilder()
        .setColor(0x56ccf2)
        .setTitle(T("Заявка на вступление | {0}", [uid]))
        .setDescription(msg(interaction.guildId, "application.submitted.adminlog", {
          applicantMention: `<@${interaction.user.id}>`,
          guildName: interaction.guild.name,
          uid,
          departmentLine,
          characterInfo: String(application.characterInfo).slice(0, 1024),
          extraField
        }))
    );

  }

}

client.on(Events.InteractionCreate, (interaction) => {
  runWithGuild(interaction.guildId, () => handleInteraction(interaction)).catch((error) => runWithGuild(interaction.guildId, async () => {
    console.error("Interaction processing failed:", error);
    if (!interaction.isRepliable()) return;

    const content = errorMessage(T("Не удалось выполнить действие из-за внутренней ошибки. Попробуйте ещё раз."));
    if (interaction.deferred) {
      if (interaction.message?.flags?.has(MessageFlags.IsComponentsV2)) {
        await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => null);
        return;
      }
      await interaction.editReply({ content }).catch(() => null);
      return;
    }
    if (interaction.replied) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => null);
      return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => null);
  }));
});

const { DISCORD_TOKEN } = process.env;
if (!DISCORD_TOKEN) {
  throw new Error("Сначала укажите DISCORD_TOKEN в .env.");
}

async function startBot() {
  await initStorage();
  features.setupFeatures({
    systemColor, applicationEmoji, isAdministration, sendLog, rankDisplayName, getRankFromMemberRoles,
    activeWarnCount, buildProfileHistory, noticeMessage, successMessage, errorMessage,
    removeWarn: removeWarnViaApi
  });
  startHealthServer(client);
  console.log("Discord: logging in...");
  await client.login(DISCORD_TOKEN);
  console.log("Discord: login finished.");
}

async function shutdown(signal) {
  console.log(`Received ${signal}, closing PostgreSQL storage.`);
  await closeStorage().catch((error) => console.error("Failed to close PostgreSQL storage:", error));
  client.destroy();
  process.exit(0);
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

startBot().catch((error) => {
  console.error("Failed to start bot:", error);
  process.exitCode = 1;
});
