const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

function emptyState() {
  return {
    applications: {},
    guildConfigs: {}, // guildId -> per-guild config
    guildSecuritySettings: {}, // guildId -> moderator/mute/automod-toggle config
    automodFilterConfigs: {}, // guildId -> filterType -> per-filter automod config
    messageTemplates: {}, // guildId -> templateKey -> overridden content (see message-templates.js)
    ranks: {},
    supportTickets: {},
    users: {},
    warnings: {}
  };
}
const state = emptyState();

let pool;
let writeQueue = Promise.resolve();
let reloadQueue = Promise.resolve();
// Bumped for every queued write - lets a reload tell whether memory changed
// while it was reading the database (see reloadStorage).
let writeGeneration = 0;

function pgTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function isoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function queueWrite(label, operation) {
  writeGeneration += 1;
  const operationPromise = writeQueue.catch(() => null).then(operation);
  // The caller gets its own write's error through the returned promise; the
  // queue itself only logs it and carries on.
  writeQueue = operationPromise.then(
    () => null,
    (error) => console.error(`Postgres write failed (${label}):`, error)
  );
  return operationPromise;
}

async function replaceRows(table, insertRows, where = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (where) {
      await client.query(`DELETE FROM ${table} WHERE ${where.sql}`, where.params);
    } else {
      await client.query(`DELETE FROM ${table}`);
    }
    await insertRows(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function initStorage() {
  if (!process.env.DATABASE_URL) throw new Error("Не задана переменная DATABASE_URL.");

  const poolOptions = { connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 15000 };
  const retryDelays = [0, 2000, 5000, 10000, 20000];
  let lastError;
  for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
    if (retryDelays[attempt]) {
      console.warn(`Postgres недоступна, повторное подключение через ${retryDelays[attempt] / 1000} сек.`);
      await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
    }
    pool = new Pool(poolOptions);
    pool.on("error", (error) => console.error("Postgres pool error:", error));
    try {
      await pool.query("SELECT 1");
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      await pool.end().catch(() => null);
      pool = null;
    }
  }
  if (lastError) throw lastError;

  // The tables in their current shape (all IF NOT EXISTS: an existing
  // database is left as it is, a new one gets everything). One copy of the
  // bot at a time, so two starting at once can't race on a new database.
  const schema = fs.readFileSync(path.join(__dirname, "..", "sql", "schema.sql"), "utf8");
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('main-bot schema'))");
    await client.query(schema);
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('main-bot schema'))").catch(() => null);
    client.release();
  }

  await loadState();
  console.log("Postgres storage connected.");
}

// Replaces each section's contents IN PLACE, in one synchronous step,
// rather than swapping in new objects. getApplications()/getSupportTickets()
// etc hand out the live object by reference - a handler that grabbed one,
// awaited something, and only then calls saveApplications(...) must still
// be holding the current data, not an orphaned copy whose save would
// overwrite the table with a stale snapshot.
function swapState(next) {
  for (const key of Object.keys(state)) {
    for (const entry of Object.keys(state[key])) delete state[key][entry];
    Object.assign(state[key], next[key]);
  }
}

// Reads everything into a fresh copy and swaps it in synchronously. The old
// version cleared the live objects first and then spent seconds reading
// (user_logs alone is large) - any handler saving during that window saw
// empty applications/tickets and wrote that emptiness back, wiping the
// table. If anything was written while this reload was reading, memory is
// newer than the snapshot, so the swap is skipped (the next reload retries).
function reloadStorage() {
  const reload = reloadQueue.catch(() => null).then(async () => {
    await flushStorage();
    const generation = writeGeneration;
    const next = emptyState();
    await loadState(next);
    if (generation !== writeGeneration) return;
    swapState(next);
  });
  reloadQueue = reload.catch(() => null);
  return reload;
}

// Preserve old prompts as text fields after removing uploads.
function withoutFileUploads(questions) {
  return questions.map((question) => {
    if (question?.style !== "file") return question;
    return { id: question.id, label: question.label, placeholder: question.placeholder, style: "short", required: question.required };
  });
}

async function loadState(target = state) {
  const { rows: guildConfigRows } = await pool.query("SELECT * FROM guild_config");
  for (const row of guildConfigRows) {
    target.guildConfigs[row.guild_id] = {
      leadershipRoleIds: row.leadership_role_ids ?? [],
      rankRoleIds: row.rank_role_ids ?? {},
      warnRoleIds: row.warn_role_ids ?? {},
      verifiedMemberRoleId: row.verified_member_role_id,
      logChannelId: row.log_channel_id,
      applicationsChannelId: row.applications_channel_id,
      applicationPanelChannelId: row.application_panel_channel_id,
      supportPanelChannelId: row.support_panel_channel_id,
      adminPanelChannelId: row.admin_panel_channel_id,
      afkPanelChannelId: row.afk_panel_channel_id ?? null,
      cabinetCategoryId: row.cabinet_category_id ?? null,
      cabinetExtraCategoryIds: row.cabinet_extra_category_ids ?? [],
      gatheringChannelId: row.gathering_channel_id ?? null,
      interviewVoiceChannelId: row.interview_voice_channel_id ?? null,
      eventPingRoleId: row.event_ping_role_id ?? null,
      eventPingCount: row.event_ping_count ?? 4,
      eventReminderMinutes: row.event_reminder_minutes ?? 15,
      eventDeclineReasonRequired: row.event_decline_reason_required !== false,
      eventAutoCloseHours: row.event_auto_close_hours ?? null,
      eventDefaultKind: row.event_default_kind ?? null,
      eventDefaultSlotLimit: row.event_default_slot_limit ?? null,
      warnPunishmentMode: row.warn_punishment_mode,
      warnPunishmentRoleId: row.warn_punishment_role_id,
      defaultRoleIds: row.default_role_ids ?? [],
      alwaysAssignDefaultRoles: row.always_assign_default_roles,
      restoreNicknameOnRejoin: row.restore_nickname_on_rejoin,
      restoreOldRolesOnRejoin: row.restore_old_roles_on_rejoin,
      restorableRoleIds: row.restorable_role_ids ?? [],
      exemptRoleIds: row.exempt_role_ids ?? [],
      protectedRoleIds: row.protected_role_ids ?? [],
      logCommandUsage: row.log_command_usage ?? false,
      restoreWarningsOnRejoin: row.restore_warnings_on_rejoin ?? false,
      restoreMuteOnRejoin: row.restore_mute_on_rejoin ?? false,
      systemMessageColor: row.system_message_color,
      familyName: row.family_name,
      rpServerLabel: row.rp_server_label,
      multiServer: row.multi_server === true,
      rpServers: row.rp_servers ?? [],
      joinCriteriaAgeMin: row.join_criteria_age_min,
      joinCriteriaAgeMax: row.join_criteria_age_max,
      joinCriteriaReviewTime: row.join_criteria_review_time,
      joinCriteriaNotes: row.join_criteria_notes,
      standardQuestions: row.standard_questions?.length ? withoutFileUploads(row.standard_questions) : DEFAULT_STANDARD_QUESTIONS,
      characterQuestion: row.character_question ?? DEFAULT_CHARACTER_QUESTION,
      supportTypes: (row.support_types ?? DEFAULT_SUPPORT_TYPES).map((type) => ({ ...type, questions: withoutFileUploads(type.questions ?? []) })),
      interfaceLanguage: row.interface_language ?? "ru",
      recruitmentOpen: row.recruitment_open !== false,
      moduleStates: row.module_states ?? {},
      warnRemovalConditions: row.warn_removal_conditions ?? [],
      rankUpConditions: row.rank_up_conditions ?? [],
      recruiterRoleId: row.recruiter_role_id ?? null,
      applicationRetryDays: row.application_retry_days ?? 10,
      applicationRetryMinutes: row.application_retry_minutes ?? null,
      rejectReasons: row.reject_reasons ?? [],
      afkMaxHours: row.afk_max_hours ?? 4,
      setupCompleted: row.setup_completed === true
    };
  }

  const { rows: securityRows } = await pool.query("SELECT * FROM guild_security_settings");
  for (const row of securityRows) {
    target.guildSecuritySettings[row.guild_id] = {
      moderatorRoleIds: row.moderator_role_ids ?? [],
      ignoreCommandCooldownForMods: row.ignore_command_cooldown_for_mods,
      allowHigherModsToModerateLower: row.allow_higher_mods_to_moderate_lower,
      filterLinks: row.filter_links,
      filterInvites: row.filter_invites,
      filterScamLinks: row.filter_scam_links,
      filterBadWords: row.filter_bad_words,
      filterCapsLock: row.filter_caps_lock,
      filterMentionSpam: row.filter_mention_spam,
      muteMode: row.mute_mode,
      muteRoleId: row.mute_role_id,
      muteBlocksReactions: row.mute_blocks_reactions,
      banMode: row.ban_mode,
      banRoleId: row.ban_role_id,
      banDeleteMessages: row.ban_delete_messages ?? false,
      trustedAdminRoleIds: row.trusted_admin_role_ids ?? [],
      rolePermissions: row.role_permissions ?? {}
    };
  }

  const { rows: automodRows } = await pool.query("SELECT * FROM automod_filter_config");
  for (const row of automodRows) {
    target.automodFilterConfigs[row.guild_id] ??= {};
    target.automodFilterConfigs[row.guild_id][row.filter_type] = {
      deleteMessage: row.delete_message,
      punishment: row.punishment,
      strategy: row.strategy,
      list: row.list ?? [],
      notifyUser: row.notify_user,
      ignoreAdminsAndMods: row.ignore_admins_and_mods,
      targetRoleIds: row.target_role_ids ?? [],
      ignoredRoleIds: row.ignored_role_ids ?? [],
      targetChannelIds: row.target_channel_ids ?? [],
      ignoredChannelIds: row.ignored_channel_ids ?? []
    };
  }

  const { rows: messageTemplateRows } = await pool.query("SELECT * FROM guild_message_templates");
  for (const row of messageTemplateRows) {
    target.messageTemplates[row.guild_id] ??= {};
    target.messageTemplates[row.guild_id][row.template_key] = row.content;
  }

  const { rows: users } = await pool.query("SELECT * FROM users");
  for (const row of users) {
    target.users[row.discord_id] = { dmNotifications: Boolean(row.dm_notifications) };
  }

  // rank_logs and warning_logs are merged into one user_logs table, discriminated
  // by log_type — both are the same shape (who, when, which admin, why), just
  // with a few type-specific columns left null on the other type's rows.
  // Only rank and warn history live in memory - config-change and blacklist
  // entries are read straight from the table by the audit log, and loading
  // them here too would make every reload slower as they pile up.
  const { rows: logRows } = await pool.query(
    "SELECT * FROM user_logs WHERE log_type IN ('rank', 'warn') ORDER BY created_at, id"
  );
  for (const row of logRows) {
    if (row.log_type === "rank") {
      // Nested guildId -> userId -> entries[] - a rank change in one guild
      // must never appear in another guild's "История рангов" for a member
      // shared between them.
      target.ranks[row.guild_id] ??= {};
      target.ranks[row.guild_id][row.user_id] ??= [];
      target.ranks[row.guild_id][row.user_id].push({
        oldRank: row.old_rank == null ? null : Number(row.old_rank),
        newRank: row.new_rank == null ? null : Number(row.new_rank),
        adminId: row.administrator_id ?? "system",
        reason: row.reason,
        createdAt: isoDate(row.created_at),
        guildId: row.guild_id
      });
    } else if (row.log_type === "warn") {
      // Nested guildId -> userId -> {active, history} - same reasoning as
      // target.ranks above, for active warning counts/role assignment.
      target.warnings[row.guild_id] ??= {};
      target.warnings[row.guild_id][row.user_id] ??= { active: [], history: [] };
      const action = row.warn_action === "issued" ? "add" : "remove";
      target.warnings[row.guild_id][row.user_id].history.push({
        action,
        adminId: row.administrator_id ?? "system",
        reason: row.reason,
        warnReason: row.warning_reason,
        createdAt: isoDate(row.created_at),
        guildId: row.guild_id
      });
      if (row.is_active) {
        target.warnings[row.guild_id][row.user_id].active.push({
          reason: row.warning_reason,
          issuedBy: row.administrator_id ?? "system",
          issuedAt: isoDate(row.created_at),
          guildId: row.guild_id
        });
      }
    }
  }

  const { rows: ticketRows } = await pool.query("SELECT * FROM tickets ORDER BY created_at, id");
  for (const row of ticketRows) {
    if (row.category === "application") {
      target.applications[row.ticket_key] = {
        guildId: row.guild_id,
        userId: row.user_id,
        uid: row.uid,
        status: row.status,
        characterInfo: joinCharacterInfo(row),
        oocAge: row.ooc_age,
        reason: row.details,
        charactersLink: row.characters_link,
        customAnswers: row.custom_answers?.length ? row.custom_answers : null,
        requestType: row.request_type,
        departmentName: row.department_name,
        rpServerId: row.rp_server_id,
        rpServerLabel: row.rp_server_label,
        closedBy: row.decided_by,
        decisionReason: row.decision_reason,
        channelId: row.channel_id,
        messageId: row.message_id,
        announcementChannelId: row.announcement_channel_id,
        announcementMessageId: row.announcement_message_id,
        createdAt: isoDate(row.created_at),
        updatedAt: isoDate(row.updated_at),
        closedAt: isoDate(row.closed_at)
      };
    } else if (row.category === "support") {
      target.supportTickets[row.ticket_key] = {
        id: row.ticket_key,
        guildId: row.guild_id,
        uid: row.uid,
        userId: row.user_id,
        status: row.status,
        requestType: row.request_type,
        details: row.details,
        closedBy: row.decided_by,
        decisionReason: row.decision_reason,
        channelId: row.channel_id,
        messageId: row.message_id,
        createdAt: isoDate(row.created_at),
        updatedAt: isoDate(row.updated_at),
        closedAt: isoDate(row.closed_at)
      };
    }
  }
}

// Nested guildId -> userId -> {active, history} - a shared Discord account
// can be a member of several guilds this bot serves, and their warn state
// in one must never bleed into another (see saveWarnings for the
// persistence side).
function getWarnings(guildId) {
  state.warnings[guildId] ??= {};
  return state.warnings[guildId];
}

// What a guild is asked until it edits its own list (min 1, max 4 - the
// fifth modal field is the fixed IC-name/level/Static-ID one).
const DEFAULT_STANDARD_QUESTIONS = [
  {
    id: "1",
    label: "Ссылка на скриншот со списком персонажей",
    placeholder: "Например: сервис Yapix, Imgur и тому подобные",
    style: "short",
    required: true
  },
  { id: "2", label: "OOC возраст", placeholder: "Укажите ваш реальный возраст", style: "short", required: true },
  {
    id: "3",
    label: "Почему хотите вступить?",
    placeholder: "Расскажите, почему выбрали фаму и чем будете полезны",
    style: "paragraph",
    required: true
  }
];

// The always-first, always-required application field (the bot reads the
// character's name and Static ID out of it) - its wording is editable, its
// presence is not.
const DEFAULT_CHARACTER_QUESTION = {
  label: "IC имя / уровень персонажа / Static ID",
  placeholder: "Например: John_Smith / 50 / 12345"
};

// The request types offered under "Обращения" until a family edits them.
// visibility: who is offered the type - rank range (family rank numbers),
// roles (any of / none of), and warnings ("any" | "has" | "none").
// rank_change and warn_removal also have a special close flow in the bot,
// tied to those two ids.
const anyone = { minRank: null, maxRank: null, anyRoleIds: [], noneRoleIds: [], warnings: "any" };
const q = (id, label, placeholder, style = "short", extra = {}) => ({
  id, label, placeholder, style, required: true, ...extra
});
const DEFAULT_SUPPORT_TYPES = [
  {
    id: "bonus",
    label: "Заявка на получение премии",
    enabled: true,
    visibility: anyone,
    questions: [
      q("1", "Тип мероприятия", "Напишите название мероприятия"),
      q("2", "Дата и время проведения", "ДД.ММ.ГГГГ, ЧЧ:ММ")
    ]
  },
  {
    id: "vacation",
    label: "Заявка на отпуск",
    enabled: true,
    visibility: anyone,
    questions: [
      q("1", "IC или OOC", "Укажите: IC или OOC"),
      q("2", "Даты отпуска", "ДД.ММ.ГГГГ – ДД.ММ.ГГГГ"),
      q("3", "Причина отпуска", "Опишите причину отпуска", "paragraph")
    ]
  },
  {
    id: "rank_change",
    label: "Заявка на изменение ранга",
    enabled: true,
    visibility: { ...anyone, minRank: 1, maxRank: 2 },
    questions: [
      q("1", "Ссылка на откат", "5 минут игры, полное лобби, Сайга + тяжка", "short", { isLink: true }),
      q("2", "Папка со скриншотами (25 мероприятий)", "Google Диск или Яндекс Диск", "short", { isLink: true })
    ]
  },
  {
    id: "warn_removal",
    label: "Заявка на снятие варна",
    enabled: true,
    visibility: { ...anyone, warnings: "has" },
    questions: [
      q("1", "Какое условие для снятия варна выполнено?", "Например: 20 карабинов MK2 на склад семьи, или 25 мероприятий"),
      q("2", "Ссылка на подтверждение условия", "Google Диск или Яндекс Диск", "short", { isLink: true })
    ]
  },
  {
    id: "suggestion",
    label: "Предложение",
    enabled: true,
    visibility: anyone,
    questions: [q("1", "Ваше предложение", "Опишите ваше предложение подробно", "paragraph")]
  },
  {
    id: "other",
    label: "Другое",
    enabled: true,
    visibility: anyone,
    questions: [q("1", "Детали заявки", "Подробно опишите вашу заявку", "paragraph")]
  }
];

const EMPTY_GUILD_CONFIG = {
  leadershipRoleIds: [],
  rankRoleIds: {},
  warnRoleIds: {},
  verifiedMemberRoleId: null,
  logChannelId: null,
  applicationsChannelId: null,
  applicationPanelChannelId: null,
  supportPanelChannelId: null,
  adminPanelChannelId: null,
  afkPanelChannelId: null,
  cabinetCategoryId: null,
  cabinetExtraCategoryIds: [],
  gatheringChannelId: null,
  interviewVoiceChannelId: null,
  eventPingRoleId: null,
  eventPingCount: 4,
  eventReminderMinutes: 15,
  eventDeclineReasonRequired: true,
  eventAutoCloseHours: null,
  eventDefaultKind: null,
  eventDefaultSlotLimit: null,
  warnPunishmentMode: "stripRoles",
  warnPunishmentRoleId: null,
  defaultRoleIds: [],
  alwaysAssignDefaultRoles: false,
  restoreNicknameOnRejoin: false,
  restoreOldRolesOnRejoin: false,
  restorableRoleIds: [],
  exemptRoleIds: [],
  protectedRoleIds: [],
  restoreWarningsOnRejoin: false,
  restoreMuteOnRejoin: false,
  logCommandUsage: false,
  systemMessageColor: "#79040C",
  familyName: null,
  rpServerLabel: null,
  multiServer: false,
  rpServers: [],
  joinCriteriaAgeMin: null,
  joinCriteriaAgeMax: null,
  joinCriteriaReviewTime: null,
  joinCriteriaNotes: null,
  standardQuestions: DEFAULT_STANDARD_QUESTIONS,
  characterQuestion: DEFAULT_CHARACTER_QUESTION,
  supportTypes: DEFAULT_SUPPORT_TYPES,
  interfaceLanguage: "ru",
  recruitmentOpen: true,
  moduleStates: {},
  warnRemovalConditions: [],
  rankUpConditions: [],
  recruiterRoleId: null,
  applicationRetryDays: 10,
  applicationRetryMinutes: null,
  rejectReasons: [],
  afkMaxHours: 4,
  setupCompleted: false
};
// A guild with no row yet (bot just joined, dashboard not configured) gets
// an empty-but-shaped config rather than undefined, so callers can always
// read e.g. `.leadershipRoleIds` without a null check.
function getGuildConfig(guildId) { return state.guildConfigs[guildId] ?? EMPTY_GUILD_CONFIG; }

const EMPTY_SECURITY_SETTINGS = {
  moderatorRoleIds: [],
  ignoreCommandCooldownForMods: false,
  allowHigherModsToModerateLower: false,
  filterLinks: false,
  filterInvites: true,
  filterScamLinks: true,
  filterBadWords: false,
  filterCapsLock: false,
  filterMentionSpam: false,
  muteMode: "timeout",
  muteRoleId: null,
  muteBlocksReactions: false,
  banMode: "ban",
  banRoleId: null,
  banDeleteMessages: false,
  trustedAdminRoleIds: [],
  rolePermissions: {}
};
function getSecuritySettings(guildId) { return state.guildSecuritySettings[guildId] ?? EMPTY_SECURITY_SETTINGS; }

const EMPTY_AUTOMOD_FILTER_CONFIG = {
  deleteMessage: true,
  punishment: "none",
  strategy: "blocklist",
  list: [],
  notifyUser: false,
  ignoreAdminsAndMods: false,
  targetRoleIds: [],
  ignoredRoleIds: [],
  targetChannelIds: [],
  ignoredChannelIds: []
};
function getAutomodFilterConfig(guildId, filterType) {
  return state.automodFilterConfigs[guildId]?.[filterType] ?? EMPTY_AUTOMOD_FILTER_CONFIG;
}
// All configured filters for a guild, keyed by filter type - a filter with
// no saved row just isn't in this map, callers fall back to
// EMPTY_AUTOMOD_FILTER_CONFIG for it same as getAutomodFilterConfig does.
function getAutomodFilterConfigsForGuild(guildId) {
  return state.automodFilterConfigs[guildId] ?? {};
}

// See src/message-templates.js for the registry these overrides layer on
// top of - a missing key here just means "use the registry default".
function getMessageTemplateOverride(guildId, key) {
  return state.messageTemplates[guildId]?.[key] ?? null;
}
function getMessageTemplateOverridesForGuild(guildId) {
  return state.messageTemplates[guildId] ?? {};
}
// content === null resets to the registry default (deletes the override
// row) instead of storing an empty string. Updates the in-memory cache
// immediately, same reasoning as updateGuildConfig above.
function setMessageTemplateOverride(guildId, key, content) {
  state.messageTemplates[guildId] ??= {};
  if (content === null) {
    delete state.messageTemplates[guildId][key];
    return queueWrite("delete message template override", () =>
      pool.query(`DELETE FROM guild_message_templates WHERE guild_id = $1 AND template_key = $2`, [guildId, key])
    );
  }
  state.messageTemplates[guildId][key] = content;
  return queueWrite("upsert message template override", () =>
    pool.query(
      `INSERT INTO guild_message_templates (guild_id, template_key, content)
       VALUES ($1, $2, $3)
       ON CONFLICT (guild_id, template_key) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
      [guildId, key, content]
    )
  );
}

// Registers a guild the bot is in (called on boot for every guild already
// joined, and on guildCreate for one newly joined) - every other
// guild-scoped table FKs into this one, so it must exist before anything
// else is written for that guild.
function upsertGuild({ id, name, icon = null, ownerDiscordId = null }) {
  return queueWrite("upsert guild", () =>
    pool.query(
      `INSERT INTO guilds (id, name, icon, owner_discord_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, owner_discord_id = EXCLUDED.owner_discord_id`,
      [id, name, icon, ownerDiscordId]
    )
  );
}

// Column-name map so the API layer can accept camelCase field names
// (matching the web dashboard's own naming) without duplicating this
// mapping there too.
const GUILD_CONFIG_COLUMNS = {
  leadershipRoleIds: "leadership_role_ids",
  rankRoleIds: "rank_role_ids",
  warnRoleIds: "warn_role_ids",
  verifiedMemberRoleId: "verified_member_role_id",
  logChannelId: "log_channel_id",
  applicationsChannelId: "applications_channel_id",
  applicationPanelChannelId: "application_panel_channel_id",
  supportPanelChannelId: "support_panel_channel_id",
  adminPanelChannelId: "admin_panel_channel_id",
  afkPanelChannelId: "afk_panel_channel_id",
  cabinetCategoryId: "cabinet_category_id",
  cabinetExtraCategoryIds: "cabinet_extra_category_ids",
  gatheringChannelId: "gathering_channel_id",
  interviewVoiceChannelId: "interview_voice_channel_id",
  eventPingRoleId: "event_ping_role_id",
  eventPingCount: "event_ping_count",
  eventReminderMinutes: "event_reminder_minutes",
  eventDeclineReasonRequired: "event_decline_reason_required",
  eventAutoCloseHours: "event_auto_close_hours",
  eventDefaultKind: "event_default_kind",
  eventDefaultSlotLimit: "event_default_slot_limit",
  warnPunishmentMode: "warn_punishment_mode",
  warnPunishmentRoleId: "warn_punishment_role_id",
  defaultRoleIds: "default_role_ids",
  alwaysAssignDefaultRoles: "always_assign_default_roles",
  restoreNicknameOnRejoin: "restore_nickname_on_rejoin",
  restoreOldRolesOnRejoin: "restore_old_roles_on_rejoin",
  restorableRoleIds: "restorable_role_ids",
  exemptRoleIds: "exempt_role_ids",
  protectedRoleIds: "protected_role_ids",
  restoreWarningsOnRejoin: "restore_warnings_on_rejoin",
  restoreMuteOnRejoin: "restore_mute_on_rejoin",
  logCommandUsage: "log_command_usage",
  systemMessageColor: "system_message_color",
  familyName: "family_name",
  rpServerLabel: "rp_server_label",
  multiServer: "multi_server",
  rpServers: "rp_servers",
  joinCriteriaAgeMin: "join_criteria_age_min",
  joinCriteriaAgeMax: "join_criteria_age_max",
  joinCriteriaReviewTime: "join_criteria_review_time",
  joinCriteriaNotes: "join_criteria_notes",
  standardQuestions: "standard_questions",
  characterQuestion: "character_question",
  supportTypes: "support_types",
  interfaceLanguage: "interface_language",
  recruitmentOpen: "recruitment_open",
  moduleStates: "module_states",
  warnRemovalConditions: "warn_removal_conditions",
  rankUpConditions: "rank_up_conditions",
  recruiterRoleId: "recruiter_role_id",
  applicationRetryDays: "application_retry_days",
  applicationRetryMinutes: "application_retry_minutes",
  rejectReasons: "reject_reasons",
  afkMaxHours: "afk_max_hours",
  setupCompleted: "setup_completed"
};

const SECURITY_SETTINGS_COLUMNS = {
  moderatorRoleIds: "moderator_role_ids",
  ignoreCommandCooldownForMods: "ignore_command_cooldown_for_mods",
  allowHigherModsToModerateLower: "allow_higher_mods_to_moderate_lower",
  filterLinks: "filter_links",
  filterInvites: "filter_invites",
  filterScamLinks: "filter_scam_links",
  filterBadWords: "filter_bad_words",
  filterCapsLock: "filter_caps_lock",
  filterMentionSpam: "filter_mention_spam",
  muteMode: "mute_mode",
  muteRoleId: "mute_role_id",
  muteBlocksReactions: "mute_blocks_reactions",
  banMode: "ban_mode",
  banRoleId: "ban_role_id",
  banDeleteMessages: "ban_delete_messages",
  trustedAdminRoleIds: "trusted_admin_role_ids",
  rolePermissions: "role_permissions"
};

// Same partial-update shape as updateGuildConfig - merges into the cache
// immediately, queues the actual write.
function updateSecuritySettings(guildId, patch) {
  const current = getSecuritySettings(guildId);
  const merged = { ...current, ...patch };
  state.guildSecuritySettings[guildId] = merged;

  const setClauses = [];
  const params = [guildId];
  for (const [jsKey, column] of Object.entries(SECURITY_SETTINGS_COLUMNS)) {
    if (!(jsKey in patch)) continue;
    params.push(jsKey === "rolePermissions" ? JSON.stringify(patch[jsKey]) : patch[jsKey]);
    setClauses.push(`${column} = $${params.length}`);
  }
  if (!setClauses.length) return Promise.resolve(merged);

  return queueWrite("update guild security settings", () =>
    pool.query(
      `INSERT INTO guild_security_settings (guild_id) VALUES ($1)
       ON CONFLICT (guild_id) DO NOTHING`,
      [guildId]
    ).then(() =>
      pool.query(
        `UPDATE guild_security_settings SET ${setClauses.join(", ")}, updated_at = now() WHERE guild_id = $1`,
        params
      )
    )
  ).then(() => merged);
}

const AUTOMOD_FILTER_CONFIG_COLUMNS = {
  deleteMessage: "delete_message",
  punishment: "punishment",
  strategy: "strategy",
  list: "list",
  notifyUser: "notify_user",
  ignoreAdminsAndMods: "ignore_admins_and_mods",
  targetRoleIds: "target_role_ids",
  ignoredRoleIds: "ignored_role_ids",
  targetChannelIds: "target_channel_ids",
  ignoredChannelIds: "ignored_channel_ids"
};

function updateAutomodFilterConfig(guildId, filterType, patch) {
  const current = getAutomodFilterConfig(guildId, filterType);
  const merged = { ...current, ...patch };
  state.automodFilterConfigs[guildId] ??= {};
  state.automodFilterConfigs[guildId][filterType] = merged;

  const setClauses = [];
  const params = [guildId, filterType];
  for (const [jsKey, column] of Object.entries(AUTOMOD_FILTER_CONFIG_COLUMNS)) {
    if (!(jsKey in patch)) continue;
    params.push(patch[jsKey]);
    setClauses.push(`${column} = $${params.length}`);
  }
  if (!setClauses.length) return Promise.resolve(merged);

  return queueWrite("update automod filter config", () =>
    pool.query(
      `INSERT INTO automod_filter_config (guild_id, filter_type) VALUES ($1, $2)
       ON CONFLICT (guild_id, filter_type) DO NOTHING`,
      [guildId, filterType]
    ).then(() =>
      pool.query(
        `UPDATE automod_filter_config SET ${setClauses.join(", ")}, updated_at = now() WHERE guild_id = $1 AND filter_type = $2`,
        params
      )
    )
  ).then(() => merged);
}

// Leave-snapshot for rejoin restoration - not cached (read/written rarely,
// only around member add/remove), queried directly like the department
// functions below.
async function saveDepartedMemberSnapshot(guildId, discordId, { nickname, roleIds, warnings = null, muted = false }) {
  await queueWrite("save departed member snapshot", () =>
    pool.query(
      `INSERT INTO guild_departed_members (guild_id, discord_id, nickname, role_ids, warnings, muted, left_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (guild_id, discord_id) DO UPDATE SET
         nickname = EXCLUDED.nickname, role_ids = EXCLUDED.role_ids,
         warnings = EXCLUDED.warnings, muted = EXCLUDED.muted, left_at = now()`,
      [guildId, discordId, nickname ?? null, roleIds ?? [], warnings ? JSON.stringify(warnings) : null, Boolean(muted)]
    )
  );
}

async function getDepartedMemberSnapshot(guildId, discordId) {
  const { rows } = await pool.query(
    `SELECT nickname, role_ids, warnings, muted FROM guild_departed_members WHERE guild_id = $1 AND discord_id = $2`,
    [guildId, discordId]
  );
  if (!rows[0]) return null;
  return {
    nickname: rows[0].nickname,
    roleIds: rows[0].role_ids ?? [],
    warnings: rows[0].warnings ?? null,
    muted: rows[0].muted ?? false
  };
}

async function saveRoleMute(guildId, discordId, expiresAt) {
  await pool.query(
    `INSERT INTO guild_mutes (guild_id, discord_id, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (guild_id, discord_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [guildId, discordId, expiresAt]
  );
}

// Clears the row only while it is still the expired one - a moderator
// re-muting in the meantime moved expires_at forward.
async function clearExpiredRoleMute(guildId, discordId) {
  await pool.query(
    `DELETE FROM guild_mutes WHERE guild_id = $1 AND discord_id = $2 AND expires_at <= now()`,
    [guildId, discordId]
  );
}

async function clearRoleMute(guildId, discordId) {
  await pool.query(`DELETE FROM guild_mutes WHERE guild_id = $1 AND discord_id = $2`, [guildId, discordId]);
}

// Still-running role mute for this member, or null.
async function getActiveRoleMute(guildId, discordId) {
  const { rows } = await pool.query(
    `SELECT expires_at FROM guild_mutes WHERE guild_id = $1 AND discord_id = $2 AND expires_at > now()`,
    [guildId, discordId]
  );
  return rows[0] ? { expiresAt: isoDate(rows[0].expires_at) } : null;
}

// Only read here: a row is cleared (clearRoleMute) once its role really came
// off, so a failed removal is retried on the next sweep.
async function getExpiredRoleMutes() {
  const { rows } = await pool.query(
    `SELECT guild_id, discord_id FROM guild_mutes WHERE expires_at <= now()`
  );
  return rows.map((row) => ({ guildId: row.guild_id, userId: row.discord_id }));
}

async function clearDepartedMemberSnapshot(guildId, discordId) {
  await pool.query(`DELETE FROM guild_departed_members WHERE guild_id = $1 AND discord_id = $2`, [guildId, discordId]);
}

// A snapshot is only ever cleared by a rejoin (see clearDepartedMemberSnapshot
// above) - a member who never comes back leaves a permanent row otherwise.
// Called from a daily sweep in index.js.
async function pruneStaleDepartedMemberSnapshots(maxAgeMs) {
  await pool.query(
    `DELETE FROM guild_departed_members WHERE left_at < now() - ($1::text || ' milliseconds')::interval`,
    [maxAgeMs]
  );
}

// Partial update - only the keys present in `patch` are touched, so the
// dashboard can save one field (e.g. just the log channel) without
// clobbering everything else. Returns the merged config immediately
// (before the write is queued) so the caller/API response reflects it
// right away instead of waiting on the DB round trip.
function updateGuildConfig(guildId, patch) {
  const current = getGuildConfig(guildId);
  const merged = { ...current, ...patch };
  state.guildConfigs[guildId] = merged;

  const setClauses = [];
  const params = [guildId];
  for (const [jsKey, column] of Object.entries(GUILD_CONFIG_COLUMNS)) {
    if (!(jsKey in patch)) continue;
    params.push(
      ["rankRoleIds", "warnRoleIds", "moduleStates", "standardQuestions", "characterQuestion", "supportTypes", "warnRemovalConditions", "rankUpConditions", "rejectReasons", "rpServers"].includes(jsKey) ? JSON.stringify(patch[jsKey]) : patch[jsKey]
    );
    setClauses.push(`${column} = $${params.length}`);
  }
  if (!setClauses.length) return Promise.resolve(merged);

  return queueWrite("update guild config", () =>
    pool.query(
      `INSERT INTO guild_config (guild_id) VALUES ($1)
       ON CONFLICT (guild_id) DO NOTHING`,
      [guildId]
    ).then(() =>
      pool.query(
        `UPDATE guild_config SET ${setClauses.join(", ")}, updated_at = now() WHERE guild_id = $1`,
        params
      )
    )
  ).then(() => merged);
}

// Reads for the web dashboard's API - these bypass the in-memory `state`
// cache (unlike most of this file) and query Postgres directly, since the
// dashboard wants this guild's current data on every request rather than
// whatever was loaded at last boot/reload.

// guild_members now holds live per-guild rank/warnings (see saveWarnings/
// saveRankHistory/syncUserProfile) - username/dm_notifications stay on the
// global `users` identity row since they don't vary per guild. The API
// route passes the guild's LIVE Discord.js member id list (guild.members.
// cache) so this reads current data, scoped to whoever is actually in that
// guild right now, instead of a frozen table.
async function getGuildMembersForApi(guildId, discordIds) {
  if (!discordIds.length) return [];
  const { rows } = await pool.query(
    `SELECT u.discord_id, u.username, gm.current_rank, gm.active_warnings, gm.total_warnings
     FROM users u
     LEFT JOIN guild_members gm ON gm.guild_id = $1 AND gm.discord_id = u.discord_id
     WHERE u.discord_id = ANY($2)
     ORDER BY gm.current_rank DESC NULLS LAST, u.username`,
    [guildId, discordIds]
  );
  return rows.map((row) => ({
    discordId: row.discord_id,
    username: row.username ?? row.discord_id,
    rank: row.current_rank,
    activeWarnings: row.active_warnings ?? 0,
    totalWarnings: row.total_warnings ?? 0
  }));
}

async function getAuditLogForGuild(guildId, limit = 50, offset = 0) {
  const { rows } = await pool.query(
    `SELECT id, log_type, user_id, old_rank, new_rank, administrator_id, reason, warn_action, warning_reason, old_value, new_value, created_at
     FROM user_logs WHERE guild_id = $1 AND log_type NOT IN ('ban_added', 'ban_removed') ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [guildId, limit, offset]
  );
  return rows.map((row) => ({
    id: row.id,
    logType: row.log_type,
    userId: row.user_id,
    oldRank: row.old_rank,
    newRank: row.new_rank,
    administratorId: row.administrator_id,
    reason: row.reason,
    warnAction: row.warn_action,
    warningReason: row.warning_reason,
    oldValue: row.old_value,
    newValue: row.new_value,
    createdAt: isoDate(row.created_at)
  }));
}

// Dashboard-originated setting changes (Security/Settings pages etc.) -
// there's no target member here, just an admin changing a config field, so
// this reuses user_logs' generic shape rather than adding a whole separate
// table: user_id doubles as the acting admin (mirrors administrator_id),
// `reason` carries the human-readable field label, old/new_value the
// before/after as plain text.
async function insertConfigChangeLog(guildId, administratorId, field, oldValue, newValue) {
  return queueWrite("config change log", () =>
    pool.query(
      `INSERT INTO user_logs (guild_id, log_type, user_id, administrator_id, reason, old_value, new_value)
       VALUES ($1, 'config', $2, $2, $3, $4, $5)`,
      [guildId, administratorId, field, oldValue, newValue]
    )
  );
}

async function getAfkSessionsForApi(guildId) {
  return getActiveGameAfkSessions(guildId);
}

async function getTicketsForGuild(guildId, category) {
  const { rows } = await pool.query(
    category
      ? `SELECT * FROM tickets WHERE guild_id = $1 AND category = $2 ORDER BY created_at DESC`
      : `SELECT * FROM tickets WHERE guild_id = $1 ORDER BY created_at DESC`,
    category ? [guildId, category] : [guildId]
  );
  return rows.map((row) => ({
    id: row.id,
    category: row.category,
    ticketKey: row.ticket_key,
    uid: row.uid,
    userId: row.user_id,
    status: row.status,
    requestType: row.request_type,
    departmentName: row.department_name,
    rpServerLabel: row.rp_server_label,
    icName: row.ic_name,
    characterLevel: row.character_level,
    characterStaticId: row.character_static_id,
    oocAge: row.ooc_age,
    details: row.details,
    charactersLink: row.characters_link,
    customAnswers: row.custom_answers?.length ? row.custom_answers : null,
    decidedBy: row.decided_by,
    decisionReason: row.decision_reason,
    channelId: row.channel_id,
    createdAt: isoDate(row.created_at),
    updatedAt: isoDate(row.updated_at),
    closedAt: isoDate(row.closed_at)
  }));
}

// Just the channel id - the only thing the message-transcript endpoint
// needs beyond what the list query above already returns for every row.
async function getTicketChannelId(guildId, ticketId) {
  const { rows } = await pool.query(
    `SELECT channel_id FROM tickets WHERE guild_id = $1 AND id = $2`,
    [guildId, ticketId]
  );
  return rows[0]?.channel_id ?? null;
}

// guildId comes from the caller (already known - every call site is itself
// guild-scoped), not the row, since none of the SELECT/RETURNING clauses
// below fetch guild_id - the dashboard API's Department schema requires it
// on every department object, so it has to be filled in here.
function departmentRowToApi(row, guildId) {
  return {
    id: row.id,
    guildId,
    name: row.name,
    memberDiscordIds: row.member_discord_ids ?? [],
    recruitmentOpen: row.recruitment_open,
    // Multi-server: the RP server it recruits for (null: every server).
    rpServerId: row.rp_server_id ?? null,
    // Questions saved before styles/required existed lack those fields -
    // fill them in, or the dashboard API rejects the whole department list.
    questions: withoutFileUploads(row.questions ?? [])
      .filter((q) => q && typeof q.label === "string")
      .map((q, index) => ({
        ...q,
        id: String(q.id ?? index + 1),
        style: q.style ?? "short",
        required: q.required !== false
      }))
  };
}

async function getDepartmentsForGuild(guildId) {
  const { rows } = await pool.query(
    `SELECT id, name, member_discord_ids, recruitment_open, questions, rp_server_id FROM guild_departments WHERE guild_id = $1 ORDER BY id`,
    [guildId]
  );
  return rows.map((row) => departmentRowToApi(row, guildId));
}

async function getDepartmentById(guildId, departmentId) {
  const { rows } = await pool.query(
    `SELECT id, name, member_discord_ids, recruitment_open, questions, rp_server_id FROM guild_departments WHERE guild_id = $1 AND id = $2`,
    [guildId, departmentId]
  );
  return rows[0] ? departmentRowToApi(rows[0], guildId) : null;
}

async function createDepartmentForGuild(guildId, name, rpServerId = null) {
  const { rows } = await pool.query(
    `INSERT INTO guild_departments (guild_id, name, rp_server_id) VALUES ($1, $2, $3) RETURNING id, name, member_discord_ids, recruitment_open, questions, rp_server_id`,
    [guildId, name, rpServerId]
  );
  return departmentRowToApi(rows[0], guildId);
}

async function deleteDepartmentForGuild(guildId, departmentId) {
  await pool.query(`DELETE FROM guild_departments WHERE guild_id = $1 AND id = $2`, [guildId, departmentId]);
}

// Questions are capped at 4 here too (not just in the dashboard UI) since a
// 5th modal field is always the fixed IC-name/level/Static-ID one.
async function updateDepartmentForGuild(guildId, departmentId, { memberDiscordIds, recruitmentOpen, questions, rpServerId }) {
  const setClauses = [];
  const params = [guildId, departmentId];
  if (memberDiscordIds !== undefined) {
    params.push(memberDiscordIds);
    setClauses.push(`member_discord_ids = $${params.length}`);
  }
  if (recruitmentOpen !== undefined) {
    params.push(recruitmentOpen);
    setClauses.push(`recruitment_open = $${params.length}`);
  }
  if (questions !== undefined) {
    params.push(JSON.stringify(questions.slice(0, 4)));
    setClauses.push(`questions = $${params.length}::jsonb`);
  }
  if (rpServerId !== undefined) {
    params.push(rpServerId);
    setClauses.push(`rp_server_id = $${params.length}`);
  }
  if (!setClauses.length) return getDepartmentById(guildId, departmentId);
  const { rows } = await pool.query(
    `UPDATE guild_departments SET ${setClauses.join(", ")} WHERE guild_id = $1 AND id = $2
     RETURNING id, name, member_discord_ids, recruitment_open, questions, rp_server_id`,
    params
  );
  return rows[0] ? departmentRowToApi(rows[0], guildId) : null;
}

// Called when an application into a department is accepted - appends
// without needing the caller to read-modify-write the member list itself
// (and without racing a concurrent accept in the same department).
async function addMemberToDepartment(guildId, departmentId, discordUserId) {
  await pool.query(
    `UPDATE guild_departments
     SET member_discord_ids = array_append(member_discord_ids, $3)
     WHERE guild_id = $1 AND id = $2 AND NOT ($3 = ANY(member_discord_ids))`,
    [guildId, departmentId, discordUserId]
  );
}

function getApplications() { return state.applications; }
function getUserDb() { return state.users; }
// Nested guildId -> userId -> entries[], same reasoning as getWarnings.
function getRankHistory(guildId) {
  state.ranks[guildId] ??= {};
  return state.ranks[guildId];
}
function getSupportTickets() { return state.supportTickets; }

async function getActiveGameAfkSessions(guildId) {
  const { rows } = await pool.query(
    `SELECT user_id, reason, started_at, expires_at
     FROM afk_sessions
     WHERE guild_id = $1 AND expires_at > now()
     ORDER BY expires_at, started_at`,
    [guildId]
  );
  return rows.map((row) => ({
    userId: row.user_id,
    reason: row.reason,
    startedAt: isoDate(row.started_at),
    expiresAt: isoDate(row.expires_at)
  }));
}

async function getGameAfkSession(guildId, userId) {
  const { rows } = await pool.query(
    `SELECT user_id, reason, started_at, expires_at
     FROM afk_sessions WHERE guild_id = $1 AND user_id = $2 LIMIT 1`,
    [guildId, String(userId)]
  );
  const row = rows[0];
  return row ? {
    userId: row.user_id,
    reason: row.reason,
    startedAt: isoDate(row.started_at),
    expiresAt: isoDate(row.expires_at)
  } : null;
}

async function saveGameAfkSession({ guildId, userId, reason, startedAt, expiresAt }) {
  await pool.query(
    `INSERT INTO afk_sessions (guild_id, user_id, reason, started_at, expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       started_at = EXCLUDED.started_at,
       expires_at = EXCLUDED.expires_at,
       updated_at = now()`,
    [guildId, String(userId), reason, pgTimestamp(startedAt), pgTimestamp(expiresAt)]
  );
}

async function removeGameAfkSession(guildId, userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT user_id, reason, started_at, expires_at
       FROM afk_sessions WHERE guild_id = $1 AND user_id = $2 FOR UPDATE`,
      [guildId, String(userId)]
    );
    if (!rows.length) {
      await client.query("COMMIT");
      return null;
    }
    await client.query("DELETE FROM afk_sessions WHERE guild_id = $1 AND user_id = $2", [guildId, String(userId)]);
    await client.query("COMMIT");
    const row = rows[0];
    return {
      userId: row.user_id,
      reason: row.reason,
      startedAt: isoDate(row.started_at),
      expiresAt: isoDate(row.expires_at)
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function takeExpiredGameAfkSessions(guildId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT user_id, reason, started_at, expires_at
       FROM afk_sessions
       WHERE guild_id = $1 AND expires_at <= now()
       ORDER BY expires_at
       FOR UPDATE`,
      [guildId]
    );
    if (rows.length) {
      await client.query("DELETE FROM afk_sessions WHERE guild_id = $1 AND expires_at <= now()", [guildId]);
    }
    await client.query("COMMIT");
    return rows.map((row) => ({
      userId: row.user_id,
      reason: row.reason,
      startedAt: isoDate(row.started_at),
      expiresAt: isoDate(row.expires_at)
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// One user's DM preference - the only per-user setting that changes. (This
// used to re-save every user of every guild, one query each, on every read.)
function saveUserRecord(userId) {
  const user = state.users[userId] ?? { dmNotifications: true };
  return queueWrite("user", () => pool.query(
    `INSERT INTO users (discord_id, dm_notifications) VALUES ($1, $2)
     ON CONFLICT (discord_id) DO UPDATE SET dm_notifications = EXCLUDED.dm_notifications`,
    [userId, user.dmNotifications !== false]
  ));
}

// Writes one member's rank log rows and current rank (rows already deleted).
async function insertRankRows(client, guildId, userId, entries) {
  for (const entry of entries) {
    await client.query(
      `INSERT INTO user_logs
       (log_type, user_id, guild_id, old_rank, new_rank, administrator_id, reason, created_at)
       VALUES ('rank', $1, $2, $3, $4, $5, $6, $7)`,
      [userId, guildId,
        rankOrNull(entry.oldRank),
        rankOrNull(entry.newRank),
        entry.adminId === "system" ? null : entry.adminId ?? null,
        entry.reason ?? null, pgTimestamp(entry.createdAt)]
    );
  }
  const latest = entries.at(-1);
  if (latest) {
    await client.query(
      `INSERT INTO guild_members (guild_id, discord_id, current_rank)
       VALUES ($1, $2, $3)
       ON CONFLICT (guild_id, discord_id) DO UPDATE SET
         current_rank = EXCLUDED.current_rank, updated_at = now()`,
      [guildId, userId, rankOrNull(latest.newRank)]
    );
  }
}

// Writes one member's warn log rows and counters (rows already deleted).
async function insertWarningRows(client, guildId, userId, record) {
  const active = record.active ?? [];
  const history = record.history ?? [];
  // Match "add" history entries to still-active warnings by their shared issuedAt/createdAt
  // timestamp rather than by position: active warnings are removed LIFO, so the most
  // recently *issued* entry in history is not always the one still active (e.g. warn ->
  // remove -> warn again). Matching by identity avoids dropping or duplicating rows.
  const activeTimestamps = new Set(active.map((warning) => warning.issuedAt).filter(Boolean));
  const matchedTimestamps = new Set();
  for (const entry of history) {
    const issued = entry.action === "add";
    const isStillActive = issued &&
      entry.createdAt &&
      activeTimestamps.has(entry.createdAt) &&
      !matchedTimestamps.has(entry.createdAt);
    if (isStillActive) matchedTimestamps.add(entry.createdAt);
    await client.query(
      `INSERT INTO user_logs
       (log_type, user_id, guild_id, warn_action, warning_reason, reason, administrator_id, is_active, created_at)
       VALUES ('warn', $1, $2, $3, $4, $5, $6, $7, $8)`,
      [userId, guildId, issued ? "issued" : "removed", entry.warnReason ?? entry.reason ?? null,
        entry.reason ?? null, entry.adminId === "system" ? null : entry.adminId ?? null,
        isStillActive, pgTimestamp(entry.createdAt)]
    );
  }
  // Active warnings without a matching history "add" entry (e.g. synced from Discord roles,
  // which are never logged to history) still need their own row.
  for (const warning of active) {
    if (warning.issuedAt && matchedTimestamps.has(warning.issuedAt)) continue;
    await client.query(
      `INSERT INTO user_logs
       (log_type, user_id, guild_id, warn_action, warning_reason, reason, administrator_id, is_active, created_at)
       VALUES ('warn', $1, $2, 'issued', $3, $4, $5, TRUE, $6)`,
      [userId, guildId, warning.reason ?? null, warning.reason ?? null,
        warning.issuedBy === "system" ? null : warning.issuedBy ?? null,
        pgTimestamp(warning.issuedAt)]
    );
  }
  await client.query(
    `INSERT INTO guild_members (guild_id, discord_id, active_warnings, total_warnings)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id, discord_id) DO UPDATE SET
       active_warnings = EXCLUDED.active_warnings, total_warnings = EXCLUDED.total_warnings, updated_at = now()`,
    [guildId, userId, active.length, history.filter((entry) => entry.action === "add").length]
  );
}

// Which rows a save rewrites: the given members only (the usual case - one
// warn, one rank change), or the guild's whole log when userIds is omitted.
// Rewriting the whole guild on every single change got slower as history grew.
function logScope(logType, guildId, userIds) {
  return userIds
    ? { sql: "log_type = $1 AND guild_id = $2 AND user_id = ANY($3)", params: [logType, guildId, userIds] }
    : { sql: "log_type = $1 AND guild_id = $2", params: [logType, guildId] };
}

// history is one guild's userId -> entries[] bucket (from getRankHistory(guildId)).
// Scoped to that guild (and to userIds, when given), so saving one guild's
// rank log can never touch another guild's rows.
function saveRankHistory(guildId, history, userIds = null) {
  state.ranks[guildId] = history;
  const users = userIds ?? Object.keys(history);
  return queueWrite("rank logs", () => replaceRows("user_logs", async (client) => {
    for (const userId of users) await insertRankRows(client, guildId, userId, history[userId] ?? []);
  }, logScope("rank", guildId, userIds)));
}

// warnings is one guild's userId -> {active, history} bucket (from
// getWarnings(guildId)) - same scoping as saveRankHistory above.
function saveWarnings(guildId, warnings, userIds = null) {
  state.warnings[guildId] = warnings;
  const users = userIds ?? Object.keys(warnings);
  return queueWrite("warning logs", () => replaceRows("user_logs", async (client) => {
    if (userIds) {
      await client.query(
        "UPDATE guild_members SET active_warnings = 0, total_warnings = 0 WHERE guild_id = $1 AND discord_id = ANY($2)",
        [guildId, userIds]
      );
    } else {
      await client.query("UPDATE guild_members SET active_warnings = 0, total_warnings = 0 WHERE guild_id = $1", [guildId]);
    }
    for (const userId of users) {
      if (warnings[userId]) await insertWarningRows(client, guildId, userId, warnings[userId]);
    }
  }, logScope("warn", guildId, userIds)));
}

// username/dm_notifications are guild-independent identity - currentRank is
// per-guild and lives on guild_members instead (see the comment above
// getGuildMembersForApi).
async function syncUserProfile(guildId, userId, profile) {
  state.users[userId] ??= { dmNotifications: true };
  await pool.query(
    `INSERT INTO users (discord_id, username)
     VALUES ($1, $2)
     ON CONFLICT (discord_id) DO UPDATE SET
       username = EXCLUDED.username,
       updated_at = users.updated_at`,
    [userId, profile.username ?? null]
  );
  await pool.query(
    `INSERT INTO guild_members (guild_id, discord_id, current_rank)
     VALUES ($1, $2, $3)
     ON CONFLICT (guild_id, discord_id) DO UPDATE SET
       current_rank = EXCLUDED.current_rank, updated_at = now()`,
    [guildId, userId, profile.currentRank ?? null]
  );
}

// Called when a member leaves or gets banned from ONE guild. Their
// applications and requests (and the threads holding them) are kept on
// purpose - the record must outlive the member. Must only
// touch that guild's traces of them. A shared member of several guilds this
// bot serves is still a member of the others; wiping their ticket/warn/rank
// history and guild_members row there too (as this used to, being scoped
// only by user id) would be silent, irreversible cross-guild data loss.
// The global `users` identity row (username/dm_notifications) is left
// alone for the same reason - it's still valid for whatever guilds they
// remain in, and harmlessly re-created if they don't.
async function deleteUserProfile(guildId, userId) {
  const normalizedUserId = String(userId);
  await flushStorage();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Only the current profile goes - their rank and warning history stays
    // in the journal for good, like every other server record.
    await client.query("DELETE FROM afk_sessions WHERE guild_id = $1 AND user_id = $2", [guildId, normalizedUserId]);
    await client.query("DELETE FROM guild_members WHERE guild_id = $1 AND discord_id = $2", [guildId, normalizedUserId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // Keep the same journal in memory as in PostgreSQL. A quick return and
  // another save must not replace their past with an empty history.
  // Active warnings follow the retained journal, just as after a reload.
}

// "No rank" must stay null - Number(null) is 0, which read as "rank 0".
function rankOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const rank = Number(value);
  return Number.isFinite(rank) ? rank : null;
}

// Rewrites one category's rows - for one guild when guildId is given (the
// normal case: one application or request changed), otherwise for every
// guild. Rewriting every guild's tickets on each change grew with the
// number of servers the bot is in.
// "IC name / level / Static ID" is typed as one line and kept as three
// columns. Exactly three parts: a name that itself contains "/" keeps it,
// and an empty middle part stays empty instead of shifting the Static ID
// into the level column on the next save.
function splitCharacterInfo(text) {
  const parts = String(text ?? "").split("/").map((part) => part.trim());
  if (parts.length <= 3) return [parts[0] || null, parts[1] || null, parts[2] || null];
  return [parts.slice(0, -2).join(" / ") || null, parts.at(-2) || null, parts.at(-1) || null];
}

function joinCharacterInfo(row) {
  const parts = [row.ic_name, row.character_level, row.character_static_id].map((part) => part ?? "");
  while (parts.length && !parts.at(-1)) parts.pop();
  return parts.join(" / ");
}

// Rewrites a category's rows (for one guild) from the in-memory state.
// Each ticket keeps its row id across rewrites - the dashboard addresses a
// ticket's transcript by it.
function replaceTicketCategory(category, insertRows, guildId = null) {
  return queueWrite(`tickets:${category}`, async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: existing } = await client.query(
        `SELECT guild_id, ticket_key, id FROM tickets WHERE category = $1${guildId ? " AND guild_id = $2" : ""}`,
        guildId ? [category, guildId] : [category]
      );
      const ids = new Map(existing.map((row) => [`${row.guild_id}:${row.ticket_key}`, row.id]));
      const idFor = (rowGuildId, ticketKey) => ids.get(`${rowGuildId}:${ticketKey}`) ?? null;
      if (guildId) {
        await client.query("DELETE FROM tickets WHERE category = $1 AND guild_id = $2", [category, guildId]);
      } else {
        await client.query("DELETE FROM tickets WHERE category = $1", [category]);
      }
      await insertRows(client, idFor);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

// Correct an already closed record without running Discord acceptance actions.
// Preserve every other field, including the original decision and timestamps.
function acceptApplicationRecordOnly(guildId, uid, expectedTicketId, expectedUserId) {
  return queueWrite("application status correction", async () => {
    const matches = Object.entries(state.applications).filter(([, a]) => a.guildId === guildId && a.uid === uid);
    if (matches.length !== 1) return false;
    const [key, application] = matches[0];
    if (application.userId !== expectedUserId || application.status !== "rejected" || !application.closedAt) return false;
    const result = await pool.query(
      `UPDATE tickets SET status = 'accepted'
       WHERE id = $1 AND guild_id = $2 AND category = 'application' AND uid = $3
         AND user_id = $4 AND ticket_key = $5 AND status = 'rejected' AND closed_at IS NOT NULL
       RETURNING id`,
      [expectedTicketId, guildId, uid, expectedUserId, key]
    );
    if (result.rowCount !== 1) return false;
    application.status = "accepted";
    return true;
  });
}

function saveApplications(applications, guildId = null) {
  state.applications = applications;
  return replaceTicketCategory("application", async (client, idFor) => {
    for (const [applicationKey, application] of Object.entries(applications)) {
      if (guildId && application.guildId !== guildId) continue;
      const [icName, characterLevel, characterStaticId] = splitCharacterInfo(application.characterInfo);
      await client.query(
         `INSERT INTO tickets
         (id, category, guild_id, ticket_key, uid, user_id, status, request_type, department_name, ic_name,
          character_level, character_static_id, ooc_age, details, characters_link, custom_answers,
          decided_by, decision_reason,
          channel_id, message_id, announcement_channel_id, announcement_message_id,
          created_at, updated_at, closed_at, rp_server_id, rp_server_label)
         VALUES (COALESCE($24::bigint, nextval(pg_get_serial_sequence('tickets', 'id'))),
          'application', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $25, $26)`,
        [application.guildId ?? null, applicationKey, application.uid ?? null, application.userId,
          application.status ?? "new", application.requestType ?? "general", application.departmentName ?? null,
          icName, characterLevel, characterStaticId,
          application.oocAge ?? null,
          application.reason ?? null,
          application.charactersLink ?? null,
          JSON.stringify(application.customAnswers ?? []),
          application.closedBy ?? null,
          application.decisionReason ?? null,
          application.channelId ?? null, application.messageId ?? null,
          application.announcementChannelId ?? null,
          application.announcementMessageId ?? null,
          pgTimestamp(application.createdAt), pgTimestamp(application.updatedAt),
          pgTimestamp(application.closedAt), idFor(application.guildId, applicationKey),
          application.rpServerId ?? null, application.rpServerLabel ?? null]
      );
    }
  }, guildId);
}

function saveSupportTickets(tickets, guildId = null) {
  state.supportTickets = tickets;
  return replaceTicketCategory("support", async (client, idFor) => {
    for (const [ticketId, ticket] of Object.entries(tickets)) {
      if (guildId && ticket.guildId !== guildId) continue;
      await client.query(
        `INSERT INTO tickets
         (id, category, guild_id, ticket_key, uid, user_id, status, request_type, details,
          decided_by, decision_reason, channel_id, message_id,
          created_at, updated_at, closed_at)
         VALUES (COALESCE($15::bigint, nextval(pg_get_serial_sequence('tickets', 'id'))),
          'support', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [ticket.guildId ?? null, ticket.id ?? ticketId, ticket.uid ?? null, ticket.userId,
          ticket.status ?? "new", ticket.requestType ?? null, ticket.details ?? null,
          ticket.closedBy ?? null,
          ticket.decisionReason ?? null, ticket.channelId ?? null,
          ticket.messageId ?? null, pgTimestamp(ticket.createdAt),
          pgTimestamp(ticket.updatedAt), pgTimestamp(ticket.closedAt), idFor(ticket.guildId, ticket.id ?? ticketId)]
      );
    }
  }, guildId);
}

// Waits for every queued write. One that failed was already reported to its
// own caller - it must not fail an unrelated flow (another server's member
// join) that only needs the queue drained.
async function flushStorage() {
  await writeQueue;
}

async function closeStorage() {
  await flushStorage();
  if (pool) await pool.end();
}

function getPool() { return pool; }

module.exports = {
  getPool,
  splitCharacterInfo,
  addMemberToDepartment,
  clearDepartedMemberSnapshot,
  clearRoleMute,
  getActiveRoleMute,
  saveRoleMute,
  getExpiredRoleMutes,
  clearExpiredRoleMute,
  closeStorage,
  createDepartmentForGuild,
  deleteDepartmentForGuild,
  deleteUserProfile,
  flushStorage,
  getActiveGameAfkSessions,
  getAfkSessionsForApi,
  getApplications,
  acceptApplicationRecordOnly,
  getAuditLogForGuild,
  getAutomodFilterConfig,
  getAutomodFilterConfigsForGuild,
  getDepartedMemberSnapshot,
  getDepartmentById,
  getDepartmentsForGuild,
  getGameAfkSession,
  getGuildConfig,
  getGuildMembersForApi,
  getMessageTemplateOverride,
  getMessageTemplateOverridesForGuild,
  getRankHistory,
  getSecuritySettings,
  getSupportTickets,
  getTicketChannelId,
  getTicketsForGuild,
  getUserDb,
  getWarnings,
  initStorage,
  insertConfigChangeLog,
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
  setMessageTemplateOverride,
  syncUserProfile,
  takeExpiredGameAfkSessions,
  updateAutomodFilterConfig,
  updateDepartmentForGuild,
  updateGuildConfig,
  updateSecuritySettings,
  upsertGuild
};
