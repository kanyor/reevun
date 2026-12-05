const {
  createDepartmentForGuild,
  deleteDepartmentForGuild,
  getDepartmentsForGuild,
  getGuildConfig,
  updateDepartmentForGuild,
  updateGuildConfig
} = require("./storage");
const features = require("./features");

const MAX_RANKS = 20;
const CONFIGURABLE_MODULES = ["warnings", "tickets", "afk", "logs", "ranks"];
const REQUIRED_CONFIG_FIELDS = ["supportPanelChannelId", "cabinetCategoryId"];
// Applications belong to the "Обращения" (tickets) module - required only
// while it's on.
const REQUIRED_APPLICATION_FIELDS = ["applicationPanelChannelId", "applicationsChannelId", "verifiedMemberRoleId"];
// Shown as bullet lines in one embed field (max 1024 characters).
const MAX_CONDITIONS = 10;
const MAX_CONDITION_LENGTH = 90;
const MAX_DEPARTMENTS = 5;
const QUESTION_STYLES = ["short", "paragraph", "select", "radio", "checkbox"];
const CHOICE_STYLES = ["select", "radio", "checkbox"];
const MAX_QUESTION_OPTIONS = 10;
const MAX_SUPPORT_TYPES = 10;

function cleanOptions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
  const text = typeof item === "string" ? item.trim().slice(0, 100) : "";
  if (text && !seen.has(text)) {
    seen.add(text);
    out.push(text);
  }
  }
  return out.slice(0, MAX_QUESTION_OPTIONS);
}

// A question is acceptable when it has a label, a known kind and, for the
// list kinds, at least two options to pick from.
function isValidQuestion(q, maxLabel = 45) {
  if (!q || typeof q.label !== "string" || !q.label.trim() || q.label.trim().length > maxLabel) return false;
  const style = q.style ?? "short";
  if (!QUESTION_STYLES.includes(style)) return false;
  return !CHOICE_STYLES.includes(style) || cleanOptions(q.options).length >= 2;
}

// One application question as stored (labels and placeholders are shown in a
// Discord modal, which caps them at 45 and 100 characters).
function normalizeQuestion(q, id) {
  const options = cleanOptions(q.options);
  const style = QUESTION_STYLES.includes(q.style) && (!CHOICE_STYLES.includes(q.style) || options.length >= 2) ? q.style : "short";
  const question = {
  id,
  label: q.label.trim().slice(0, 45),
  style,
  required: q.required !== false
  };
  if (CHOICE_STYLES.includes(style)) question.options = options;
  const placeholder = typeof q.placeholder === "string" ? q.placeholder.trim().slice(0, 100) : "";
  if (placeholder) question.placeholder = placeholder;
  return question;
}

// Request types under "Обращения": up to 10 types, each with 1-5 questions (a
// Discord modal holds at most 5 inputs) and its own visibility rules.
function normalizeSupportTypes(list) {
  if (!Array.isArray(list) || list.length > MAX_SUPPORT_TYPES) return null;
  const seen = new Set();
  const out = [];
  for (const t of list) {
  if (!t || typeof t.id !== "string" || !/^[a-z0-9_-]{1,40}$/.test(t.id) || seen.has(t.id)) return null;
  if (typeof t.label !== "string" || !t.label.trim()) return null;
  if (!Array.isArray(t.questions) || t.questions.length < 1 || t.questions.length > 5) return null;
  if (!t.questions.every((q) => isValidQuestion(q, Infinity))) return null;
  seen.add(t.id);
  const v = t.visibility && typeof t.visibility === "object" ? t.visibility : {};
  const rank = (x) => (Number.isInteger(x) && x >= 1 && x <= 20 ? x : null);
  const ids = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string" && /^\d{5,25}$/.test(x)).slice(0, 25) : []);
  out.push({
    id: t.id,
    label: t.label.trim().slice(0, 45),
    enabled: t.enabled !== false,
    questions: t.questions.map((q, index) => ({
      ...normalizeQuestion(q, String(index + 1)),
      ...(q.isLink === true ? { isLink: true } : {})
    })),
    visibility: {
      minRank: rank(v.minRank),
      maxRank: rank(v.maxRank),
      anyRoleIds: ids(v.anyRoleIds),
      noneRoleIds: ids(v.noneRoleIds),
      warnings: v.warnings === "has" || v.warnings === "none" ? v.warnings : "any"
    }
  });
  }
  return out;
}

const PATCHABLE_CONFIG_FIELDS = new Set([
  "leadershipRoleIds",
  "rankRoleIds",
  "warnRoleIds",
  "verifiedMemberRoleId",
  "logChannelId",
  "applicationsChannelId",
  "applicationPanelChannelId",
  "supportPanelChannelId",
  "afkPanelChannelId",
  "cabinetCategoryId",
  "cabinetExtraCategoryIds",
  "interviewVoiceChannelId",
  "adminPanelChannelId",
  "warnPunishmentMode",
  "warnPunishmentRoleId",
  "defaultRoleIds",
  "alwaysAssignDefaultRoles",
  "restoreNicknameOnRejoin",
  "restoreOldRolesOnRejoin",
  "restorableRoleIds",
  "exemptRoleIds",
  "protectedRoleIds",
  "restoreWarningsOnRejoin",
  "logCommandUsage",
  "systemMessageColor",
  "familyName",
  "joinCriteriaAgeMin",
  "joinCriteriaAgeMax",
  "joinCriteriaReviewTime",
  "joinCriteriaNotes",
  "standardQuestions",
  "characterQuestion",
  "supportTypes",
  "recruitmentOpen",
  "moduleStates",
  "warnRemovalConditions",
  "rankUpConditions",
  "recruiterRoleId",
  "applicationRetryDays",
  "applicationRetryMinutes",
  "rejectReasons",
  "afkMaxHours",
]);

async function updateSettings(guild, body, onConfigChanged) {
  const guildId = guild.id;
  const patch = {};
  for (const key of Object.keys(body)) {
    if (PATCHABLE_CONFIG_FIELDS.has(key)) patch[key] = body[key];
  }
  if (!Object.keys(patch).length) throw new Error("Нет настроек для сохранения.");
  const booleans = ["alwaysAssignDefaultRoles", "restoreNicknameOnRejoin", "restoreOldRolesOnRejoin",
    "restoreWarningsOnRejoin", "logCommandUsage"];
  const roleLists = ["leadershipRoleIds", "defaultRoleIds", "restorableRoleIds", "exemptRoleIds", "protectedRoleIds"];
  const singleIds = ["verifiedMemberRoleId", "logChannelId", "applicationsChannelId", "applicationPanelChannelId",
    "supportPanelChannelId", "afkPanelChannelId", "cabinetCategoryId", "interviewVoiceChannelId",
    "adminPanelChannelId", "warnPunishmentRoleId"];
  const invalid = Object.entries(patch).find(([key, value]) =>
    (booleans.includes(key) && typeof value !== "boolean") ||
    (roleLists.includes(key) && !(isSnowflakeList(value) && value.every((id) => guild.roles.cache.has(id)))) ||
    (singleIds.includes(key) && value !== null && !isSnowflake(value)));
  if (invalid) throw new Error(`Недопустимое значение настройки ${invalid[0]}.`);
  if ("moduleStates" in patch && (!patch.moduleStates || Array.isArray(patch.moduleStates) ||
      typeof patch.moduleStates !== "object" || Object.entries(patch.moduleStates).some(([module, value]) =>
        !CONFIGURABLE_MODULES.includes(module) || typeof value !== "boolean"))) {
    throw new Error(`Укажите, какие модули нужно включить или выключить.`);
  }
  if ("moduleStates" in patch) patch.moduleStates = { ...getGuildConfig(guildId).moduleStates, ...patch.moduleStates };
  const textLimits = { familyName: 100, joinCriteriaReviewTime: 100, joinCriteriaNotes: 500 };
  for (const [key, limit] of Object.entries(textLimits)) {
    if (key in patch && patch[key] !== null && (typeof patch[key] !== "string" || patch[key].length > limit)) {
      throw new Error(`${key}: введите до ${limit} символов или оставьте поле пустым.`);
    }
  }
  for (const key of ["joinCriteriaAgeMin", "joinCriteriaAgeMax"]) {
    if (key in patch && patch[key] !== null && (!Number.isInteger(patch[key]) || patch[key] < 0 || patch[key] > 120)) {
      throw new Error(`${key}: введите целое число от 0 до 120 или оставьте поле пустым.`);
    }
  }
  if ("systemMessageColor" in patch && !/^#[0-9a-f]{6}$/i.test(patch.systemMessageColor)) {
    throw new Error("Укажите цвет в формате #RRGGBB.");
  }
  if ("warnPunishmentMode" in patch && !["none", "stripRoles", "kick", "assignRole"].includes(patch.warnPunishmentMode)) {
    throw new Error("Выберите допустимое действие за третий варн.");
  }
  if ("warnRoleIds" in patch && (!patch.warnRoleIds || Array.isArray(patch.warnRoleIds) ||
      typeof patch.warnRoleIds !== "object" || Object.entries(patch.warnRoleIds).some(([level, id]) =>
        !["1", "2", "3"].includes(level) || (id !== "" && !isSnowflake(id))))) {
    throw new Error("Выберите роли для нужных уровней предупреждений.");
  }
  if ("standardQuestions" in patch) {
    const questions = patch.standardQuestions;
    const valid = Array.isArray(questions) && questions.length >= 1 && questions.length <= 4 &&
      questions.every((q) => isValidQuestion(q));
    if (!valid) throw new Error("Добавьте от 1 до 4 вопросов. Название вопроса должно содержать до 45 символов, а список ответов — от 2 до 10 вариантов.");
    patch.standardQuestions = questions.map((q, index) => normalizeQuestion(q, String(index + 1)));
  }
  if ("characterQuestion" in patch) {
    const q = patch.characterQuestion;
    if (!q || typeof q.label !== "string" || !q.label.trim() || q.label.length > 45) {
      throw new Error("Введите название вопроса о персонаже длиной до 45 символов.");
    }
    patch.characterQuestion = {
      label: q.label.trim(),
      placeholder: typeof q.placeholder === "string" ? q.placeholder.trim().slice(0, 100) : ""
    };
  }
  if ("supportTypes" in patch) {
    const types = normalizeSupportTypes(patch.supportTypes);
    if (!types) throw new Error("Можно создать до 10 типов обращений с уникальными идентификаторами и с 1–5 вопросами в каждой форме.");
    patch.supportTypes = types;
  }
  if ("recruitmentOpen" in patch && typeof patch.recruitmentOpen !== "boolean") {
    throw new Error("Выберите, открыт ли набор.");
  }
  const current = getGuildConfig(guildId);
  const required = [...REQUIRED_CONFIG_FIELDS, ...REQUIRED_APPLICATION_FIELDS];
  const cleared = required.filter((key) => key in patch && !patch[key] && current[key]);
  if (cleared.length) throw new Error(`Заполните обязательные настройки: ${cleared.join(", ")}.`);
  if ("recruiterRoleId" in patch && patch.recruiterRoleId !== null && !/^\d{17,20}$/.test(patch.recruiterRoleId)) {
    throw new Error("Выберите роль рекрутера или оставьте поле пустым.");
  }
  if ("afkMaxHours" in patch && !(Number.isInteger(patch.afkMaxHours) && patch.afkMaxHours >= 1 && patch.afkMaxHours <= 72)) {
    throw new Error("Введите целое число часов от 1 до 72.");
  }
  if ("applicationRetryMinutes" in patch && patch.applicationRetryMinutes !== null &&
    !(Number.isInteger(patch.applicationRetryMinutes) && patch.applicationRetryMinutes >= 0 && patch.applicationRetryMinutes <= 525600)) {
    throw new Error("Введите целое число минут от 0 до 525600 или оставьте поле пустым.");
  }
  if ("applicationRetryDays" in patch &&
    !(Number.isInteger(patch.applicationRetryDays) && patch.applicationRetryDays >= 0 && patch.applicationRetryDays <= 365)) {
    throw new Error("Введите целое число дней от 0 до 365.");
  }
  if ("cabinetExtraCategoryIds" in patch && !(Array.isArray(patch.cabinetExtraCategoryIds) && patch.cabinetExtraCategoryIds.length <= 4 && patch.cabinetExtraCategoryIds.every((id) => /^\d{17,20}$/.test(String(id))))) throw new Error("Можно выбрать до четырёх дополнительных категорий кабинетов.");
  // Warn-removal and rank-up conditions: short free-text lines.
  for (const key of ["warnRemovalConditions", "rankUpConditions"]) {
    if (!(key in patch)) continue;
    const lines = patch[key];
    const valid = Array.isArray(lines) && lines.length <= MAX_CONDITIONS &&
      lines.every((line) => typeof line === "string" && line.trim() && line.length <= MAX_CONDITION_LENGTH);
    if (!valid) {
      throw new Error(`${key}: укажите до ${MAX_CONDITIONS} непустых строк длиной до ${MAX_CONDITION_LENGTH} символов каждая.`);
    }
    patch[key] = lines.map((line) => line.trim());
  }
  // Standard rejection reasons: a Discord select menu holds at most 25
  // options of at most 100 characters each.
  if ("rejectReasons" in patch) {
    const lines = patch.rejectReasons;
    const valid = Array.isArray(lines) && lines.length <= 25 &&
      lines.every((line) => typeof line === "string" && line.trim() && line.trim().length <= 100);
    if (!valid) throw new Error("Укажите до 25 причин отказа длиной до 100 символов каждая.");
    patch.rejectReasons = [...new Set(lines.map((line) => line.trim()))];
  }
  if ("rankRoleIds" in patch) {
    const ranks = patch.rankRoleIds;
    if (!ranks || typeof ranks !== "object" || Array.isArray(ranks)) {
      throw new Error("Проверьте настройки лестницы рангов.");
    }
    if (Object.keys(ranks).length > MAX_RANKS) {
      throw new Error(`Можно настроить до ${MAX_RANKS} рангов.`);
    }
    if (Object.entries(ranks).some(([level, rank]) => !/^([1-9]|1[0-9]|20)$/.test(level) ||
        !rank || !isSnowflakeList(rank.roleIds) || typeof rank.label !== "string" ||
        rank.label.length > 100)) {
      throw new Error("Укажите номер, название и роли каждого ранга.");
    }
  }
  const result = await updateGuildConfig(guildId, patch);
  // Admin roles see every personal cabinet: existing cabinets follow.
  if ("leadershipRoleIds" in patch) {
    features.syncCabinetPermissions(guild).catch((error) => console.error(`[${guildId}] Cabinet permission sync failed:`, error));
  }
  onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after config change failed:`, error));
  return result;
}

async function updateDepartment(guild, departmentId, body, onConfigChanged) {
  const guildId = guild.id;
  const patch = {};
  if ("name" in body) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) throw new Error("Укажите название отдела до 100 символов.");
    patch.name = name;
  }
  if (Array.isArray(body.memberDiscordIds)) patch.memberDiscordIds = body.memberDiscordIds;
  if ("memberChanges" in body) {
    const changes = body.memberChanges;
    if (!changes || !isSnowflakeList(changes.add) || !isSnowflakeList(changes.remove) || "memberDiscordIds" in patch) {
      throw new Error("Некорректный список участников отдела.");
    }
    patch.memberChanges = changes;
  }
  if (typeof body.recruitmentOpen === "boolean") patch.recruitmentOpen = body.recruitmentOpen;
  if (Array.isArray(body.questions)) {
    patch.questions = body.questions
      .filter((q) => q && typeof q.label === "string" && q.label.trim())
      .slice(0, 4)
      .map((q) => normalizeQuestion(q, String(q.id ?? Math.random().toString(36).slice(2))));
  }
  if (!Object.keys(patch).length) throw new Error("Нет настроек для сохранения.");
  const updated = await updateDepartmentForGuild(guildId, departmentId, patch);
  if (!updated) throw new Error("Отдел не найден.");
  onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after department change failed:`, error));
  return updated;
}

async function createDepartment(guild, body, onConfigChanged) {
  const guildId = guild.id;
  const name = String(body.name ?? "").trim();
  if (!name || name.length > 100) throw new Error("Укажите название отдела до 100 символов.");
  const existing = await getDepartmentsForGuild(guildId);
  if (existing.length >= MAX_DEPARTMENTS) throw new Error(`Можно создать до ${MAX_DEPARTMENTS} отделов.`);
  const created = await createDepartmentForGuild(guildId, name);
  onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after department change failed:`, error));
  return created;
}

async function deleteDepartment(guild, departmentId, onConfigChanged) {
  await deleteDepartmentForGuild(guild.id, departmentId);
  onConfigChanged?.(guild).catch((error) => console.error(`[${guild.id}] Panel refresh after department change failed:`, error));
}

const isSnowflake = (value) => typeof value === "string" && /^\d{5,25}$/.test(value);
const isSnowflakeList = (value) => Array.isArray(value) && value.length <= 250 && value.every(isSnowflake);

async function applyDiscordSettings(guild, { resource, key, method, data }, { onConfigChanged }) {
  if (resource === "config" && method === "PUT") return updateSettings(guild, data, onConfigChanged);
  if (resource === "departments") {
    if (method === "GET") return getDepartmentsForGuild(guild.id);
    if (method === "POST") return createDepartment(guild, data, onConfigChanged);
    if (method === "PATCH") return updateDepartment(guild, key, data, onConfigChanged);
    if (method === "DELETE") return deleteDepartment(guild, key, onConfigChanged);
  }
  throw new Error("Неизвестный раздел настроек.");
}

module.exports = { applyDiscordSettings };
