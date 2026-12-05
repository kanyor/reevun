// Minimal HTTP API so the web dashboard can read/write bot-owned data
// (config, members, warnings, tickets, afk sessions) instead of that
// data living only in the bot's own database with no UI, or worse, the
// dashboard keeping a second copy of it that the bot never writes to.
// Reachable only over Railway's private network (app.railway.internal
// is not resolvable from the public internet), plus a shared-secret header
// as defense in depth. No framework - this repo has stayed
// dependency-light on purpose, and the route count doesn't need one yet.
const http = require("node:http");
const { Readable } = require("node:stream");
const crypto = require("node:crypto");
const { variantsOf, LANGUAGES } = require("./i18n");
const {
  acceptApplicationRecordOnly,
  createDepartmentForGuild,
  deleteDepartmentForGuild,
  getAfkSessionsForApi,
  getApplications,
  getAuditLogForGuild,
  getDepartmentsForGuild,
  getGuildConfig,
  getGuildMembersForApi,
  getTicketChannelId,
  getTicketsForGuild,
  insertConfigChangeLog,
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
// Multi-server: RP servers a family recruits for, each with the roles an
// accepted applicant gets.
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
  "joinCriteriaAgeMax",
  "joinCriteriaReviewTime",
  "joinCriteriaNotes",
  "standardQuestions",
  "characterQuestion",
  "supportTypes",
  "interfaceLanguage",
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    // Decodes across chunk boundaries - a Cyrillic letter split between two
    // chunks must not turn into two replacement characters.
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy(new Error("Body too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

function isAuthorized(req) {
  const secret = process.env.BOT_INTERNAL_KEY;
  if (!secret) return false; // fail closed - no secret configured means no API access, not open access
  const header = req.headers.authorization ?? "";
  const expected = `Bearer ${secret}`;
  const headerBuf = Buffer.from(header);
  const expectedBuf = Buffer.from(expected);
  return headerBuf.length === expectedBuf.length && crypto.timingSafeEqual(headerBuf, expectedBuf);
}

// Text (0), voice (2), category (4) and announcement (5) channels: what the
// site's channel pickers offer.
const PICKABLE_CHANNEL_TYPES = new Set([0, 2, 4, 5]);

function roleSummary(role) {
  return { id: role.id, name: role.name, color: role.color, position: role.position, managed: role.managed };
}

function channelSummary(channel) {
  return { id: channel.id, name: channel.name, type: channel.type };
}

async function handleConfig(req, res, guildId, guild, onConfigChanged) {
  if (req.method === "GET") {
    const config = getGuildConfig(guildId);
    const moduleStates = Object.fromEntries(CONFIGURABLE_MODULES.map((module) => [module, config.moduleStates?.[module] !== false]));
    return sendJson(res, 200, { ...config, moduleStates });
  }
  if (req.method === "PUT") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
    const patch = {};
    for (const key of Object.keys(body)) {
      if (PATCHABLE_CONFIG_FIELDS.has(key)) patch[key] = body[key];
    }
    if (!Object.keys(patch).length) return sendJson(res, 400, { error: "No recognized fields in body" });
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
    if (invalid) return sendJson(res, 400, { error: `Invalid value for ${invalid[0]}` });
    if ("moduleStates" in patch && (!patch.moduleStates || Array.isArray(patch.moduleStates) ||
        typeof patch.moduleStates !== "object" || Object.entries(patch.moduleStates).some(([module, value]) =>
          !CONFIGURABLE_MODULES.includes(module) || typeof value !== "boolean"))) {
      return sendJson(res, 400, { error: `moduleStates: expected boolean values for ${CONFIGURABLE_MODULES.join(", ")}` });
    }
    if ("moduleStates" in patch) patch.moduleStates = { ...getGuildConfig(guildId).moduleStates, ...patch.moduleStates };
    const textLimits = { familyName: 100, joinCriteriaReviewTime: 100, joinCriteriaNotes: 500 };
    for (const [key, limit] of Object.entries(textLimits)) {
      if (key in patch && patch[key] !== null && (typeof patch[key] !== "string" || patch[key].length > limit)) {
        return sendJson(res, 400, { error: `${key}: text up to ${limit} characters or null` });
      }
    }
    for (const key of ["joinCriteriaAgeMin", "joinCriteriaAgeMax"]) {
      if (key in patch && patch[key] !== null && (!Number.isInteger(patch[key]) || patch[key] < 0 || patch[key] > 120)) {
        return sendJson(res, 400, { error: `${key}: integer between 0 and 120, or null` });
      }
    }
    if ("systemMessageColor" in patch && !/^#[0-9a-f]{6}$/i.test(patch.systemMessageColor)) {
      return sendJson(res, 400, { error: "systemMessageColor must be a HEX color" });
    }
    if ("warnPunishmentMode" in patch && !["stripRoles", "kick", "ban", "assignRole"].includes(patch.warnPunishmentMode)) {
      return sendJson(res, 400, { error: "Invalid warnPunishmentMode" });
    }
    if ("warnRoleIds" in patch && (!patch.warnRoleIds || Array.isArray(patch.warnRoleIds) ||
        typeof patch.warnRoleIds !== "object" || Object.entries(patch.warnRoleIds).some(([level, id]) =>
          !["1", "2", "3"].includes(level) || (id !== "" && !isSnowflake(id))))) {
      return sendJson(res, 400, { error: "warnRoleIds must contain role IDs for warning levels" });
    }
    if ("standardQuestions" in patch) {
      const questions = patch.standardQuestions;
      const valid = Array.isArray(questions) && questions.length >= 1 && questions.length <= 4 &&
        questions.every((q) => isValidQuestion(q));
      if (!valid) return sendJson(res, 400, { error: "standardQuestions must be 1-4 questions with a label (max 45 chars), a known style and, for list styles, 2-10 options" });
      patch.standardQuestions = questions.map((q, index) => normalizeQuestion(q, String(index + 1)));
    }
    if ("characterQuestion" in patch) {
      const q = patch.characterQuestion;
      if (!q || typeof q.label !== "string" || !q.label.trim() || q.label.length > 45) {
        return sendJson(res, 400, { error: "characterQuestion needs a label of at most 45 characters" });
      }
      patch.characterQuestion = {
        label: q.label.trim(),
        placeholder: typeof q.placeholder === "string" ? q.placeholder.trim().slice(0, 100) : ""
      };
    }
    if ("supportTypes" in patch) {
      const types = normalizeSupportTypes(patch.supportTypes);
      if (!types) return sendJson(res, 400, { error: "supportTypes: up to 10 types with a unique id, a label and 1-5 questions each" });
      patch.supportTypes = types;
    }
    if ("interfaceLanguage" in patch && !LANGUAGES.includes(patch.interfaceLanguage)) {
      return sendJson(res, 400, { error: `interfaceLanguage must be one of ${LANGUAGES.join(", ")}` });
    }
    if ("recruitmentOpen" in patch && typeof patch.recruitmentOpen !== "boolean") {
      return sendJson(res, 400, { error: "recruitmentOpen must be a boolean" });
    }
    const current = getGuildConfig(guildId);
    const required = [...REQUIRED_CONFIG_FIELDS, ...REQUIRED_APPLICATION_FIELDS];
    const cleared = required.filter((key) => key in patch && !patch[key] && current[key]);
    if (cleared.length) return sendJson(res, 400, { error: `Required settings: ${cleared.join(", ")}` });
    if ("recruiterRoleId" in patch && patch.recruiterRoleId !== null && !/^\d{17,20}$/.test(patch.recruiterRoleId)) {
      return sendJson(res, 400, { error: "recruiterRoleId must be a role id or null" });
    }
    if ("afkMaxHours" in patch && !(Number.isInteger(patch.afkMaxHours) && patch.afkMaxHours >= 1 && patch.afkMaxHours <= 72)) {
      return sendJson(res, 400, { error: "afkMaxHours must be a whole number of hours from 1 to 72" });
    }
    if ("applicationRetryMinutes" in patch && patch.applicationRetryMinutes !== null &&
      !(Number.isInteger(patch.applicationRetryMinutes) && patch.applicationRetryMinutes >= 0 && patch.applicationRetryMinutes <= 525600)) {
      return sendJson(res, 400, { error: "applicationRetryMinutes must be a whole number of minutes from 0 to 525600, or null" });
    }
    if ("applicationRetryDays" in patch &&
      !(Number.isInteger(patch.applicationRetryDays) && patch.applicationRetryDays >= 0 && patch.applicationRetryDays <= 365)) {
      return sendJson(res, 400, { error: "applicationRetryDays must be a whole number of days from 0 to 365" });
    }
    if ("cabinetExtraCategoryIds" in patch && !(Array.isArray(patch.cabinetExtraCategoryIds) && patch.cabinetExtraCategoryIds.length <= 4 && patch.cabinetExtraCategoryIds.every((id) => /^\d{17,20}$/.test(String(id))))) return sendJson(res, 400, { error: "cabinetExtraCategoryIds: up to 4 category ids" });
    // Warn-removal and rank-up conditions: short free-text lines.
    for (const key of ["warnRemovalConditions", "rankUpConditions"]) {
      if (!(key in patch)) continue;
      const lines = patch[key];
      const valid = Array.isArray(lines) && lines.length <= MAX_CONDITIONS &&
        lines.every((line) => typeof line === "string" && line.trim() && line.length <= MAX_CONDITION_LENGTH);
      if (!valid) {
        return sendJson(res, 400, { error: `${key}: up to ${MAX_CONDITIONS} non-empty lines of at most ${MAX_CONDITION_LENGTH} characters` });
      }
      patch[key] = lines.map((line) => line.trim());
    }
    // Standard rejection reasons: a Discord select menu holds at most 25
    // options of at most 100 characters each.
    if ("rejectReasons" in patch) {
      const lines = patch.rejectReasons;
      const valid = Array.isArray(lines) && lines.length <= 25 &&
        lines.every((line) => typeof line === "string" && line.trim() && line.trim().length <= 100);
      if (!valid) return sendJson(res, 400, { error: "rejectReasons: up to 25 non-empty lines of at most 100 characters" });
      patch.rejectReasons = [...new Set(lines.map((line) => line.trim()))];
    }
    if ("rankRoleIds" in patch) {
      const ranks = patch.rankRoleIds;
      if (!ranks || typeof ranks !== "object" || Array.isArray(ranks)) {
        return sendJson(res, 400, { error: "rankRoleIds must be an object" });
      }
      if (Object.keys(ranks).length > MAX_RANKS) {
        return sendJson(res, 400, { error: `At most ${MAX_RANKS} ranks are allowed` });
      }
      if (Object.entries(ranks).some(([level, rank]) => !/^([1-9]|1[0-9]|20)$/.test(level) ||
          !rank || !isSnowflakeList(rank.roleIds) || typeof rank.label !== "string" ||
          rank.label.length > 100)) {
        return sendJson(res, 400, { error: "rankRoleIds: expected rank numbers with a label and roleIds" });
      }
    }
    const result = await updateGuildConfig(guildId, patch);
    // Admin roles see every personal cabinet: existing cabinets follow.
    if ("leadershipRoleIds" in patch) {
      features.syncCabinetPermissions(guild).catch((error) => console.error(`[${guildId}] Cabinet permission sync failed:`, error));
    }
    onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after config change failed:`, error));
    return sendJson(res, 200, result);
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}

async function handleDepartments(req, res, guildId, departmentId, guild, onConfigChanged) {
  if (departmentId) {
    if (req.method === "PATCH") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
      const patch = {};
      if (Array.isArray(body.memberDiscordIds)) patch.memberDiscordIds = body.memberDiscordIds;
      if (typeof body.recruitmentOpen === "boolean") patch.recruitmentOpen = body.recruitmentOpen;
      if (Array.isArray(body.questions)) {
        patch.questions = body.questions
          .filter((q) => q && typeof q.label === "string" && q.label.trim())
          .slice(0, 4)
          .map((q) => normalizeQuestion(q, String(q.id ?? Math.random().toString(36).slice(2))));
      }
      if (!Object.keys(patch).length) return sendJson(res, 400, { error: "No recognized fields in body" });
      const updated = await updateDepartmentForGuild(guildId, departmentId, patch);
      if (!updated) return sendJson(res, 404, { error: "Department not found" });
      onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after department change failed:`, error));
      return sendJson(res, 200, updated);
    }
    if (req.method === "DELETE") {
      await deleteDepartmentForGuild(guildId, departmentId);
      onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after department change failed:`, error));
      res.writeHead(204).end();
      return;
    }
    return sendJson(res, 405, { error: "Method not allowed" });
  }

  if (req.method === "GET") return sendJson(res, 200, await getDepartmentsForGuild(guildId));
  if (req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
    const name = String(body.name ?? "").trim();
    if (!name) return sendJson(res, 400, { error: "name is required" });
    const existing = await getDepartmentsForGuild(guildId);
    if (existing.length >= MAX_DEPARTMENTS) return sendJson(res, 400, { error: `At most ${MAX_DEPARTMENTS} departments are allowed` });
    const created = await createDepartmentForGuild(guildId, name);
    onConfigChanged?.(guild).catch((error) => console.error(`[${guildId}] Panel refresh after department change failed:`, error));
    return sendJson(res, 201, created);
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}

const isSnowflake = (value) => typeof value === "string" && /^\d{5,25}$/.test(value);
const isSnowflakeList = (value) => Array.isArray(value) && value.length <= 250 && value.every(isSnowflake);

async function handleWarnings(req, res, guildId, guild, warnHandlers, memberId) {
  if (memberId !== undefined && !/^\d{17,20}$/.test(memberId)) return sendJson(res, 400, { error: "Invalid member id" });
  if (memberId && req.method === "GET") {
    return sendJson(res, 200, await warnHandlers.list(guild, { discordUserId: memberId }));
  }
  const allowed = memberId ? "DELETE" : "POST";
  if (req.method !== allowed) return sendJson(res, 405, { error: "Method not allowed" });
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  if (memberId) {
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
    if (!body.issuedBy || !/^\d+$/.test(String(body.issuedBy)) || !reason) {
      return sendJson(res, 400, { error: "issuedBy and reason are required" });
    }
    if (body.index != null && !Number.isInteger(body.index)) return sendJson(res, 400, { error: "index must be an integer" });
    try {
      const count = await warnHandlers.remove(guild, { discordUserId: memberId, issuedBy: String(body.issuedBy), reason, index: body.index ?? null });
      return sendJson(res, 200, { count });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (!body.discordUserId || !body.reason || !body.issuedBy) {
    return sendJson(res, 400, { error: "discordUserId, reason, and issuedBy are required" });
  }
  try {
    const count = await warnHandlers.issue(guild, {
      discordUserId: String(body.discordUserId),
      reason: String(body.reason),
      issuedBy: String(body.issuedBy),
      removalCondition: typeof body.removalCondition === "string" && body.removalCondition.trim() ? body.removalCondition.trim().slice(0, 500) : null
    });
    return sendJson(res, 201, { count });
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
}

async function handleMemberRank(req, res, guildId, guild, memberId, onRankSetRequested, onRankRemoveRequested) {
  let body = {};
  if (req.method === "POST" || req.method === "DELETE") {
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }
  if (!body.issuedBy) return sendJson(res, 400, { error: "issuedBy is required" });
  const reason = String(body.reason || "Изменено через сайт");
  try {
    if (req.method === "POST") {
      const rank = Number(body.rank);
      if (!Number.isFinite(rank)) return sendJson(res, 400, { error: "rank is required" });
      const result = await onRankSetRequested(guild, { memberId, rank, reason, issuedBy: String(body.issuedBy) });
      return sendJson(res, 200, result);
    }
    if (req.method === "DELETE") {
      const result = await onRankRemoveRequested(guild, { memberId, reason, issuedBy: String(body.issuedBy) });
      return sendJson(res, 200, result);
    }
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}

// Fetched live from Discord on each request rather than archived to a table
// as messages come in - a ticket channel still exists (open, or closed but
// not yet deleted) for as long as this can answer anything useful, and it
// avoids needing a message-listener + a second copy of every ticket message.
// Capped at 300 (3 pages) - plenty for a support/application thread, and
// keeps one request from turning into an unbounded fetch loop.
async function handleTicketMessages(res, guild, guildId, ticketId) {
  const channelId = await getTicketChannelId(guildId, ticketId);
  if (!channelId) return sendJson(res, 404, { error: "Ticket not found" });

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    return sendJson(res, 200, { channelExists: false, messages: [] });
  }

  const collected = [];
  let before;
  for (let page = 0; page < 3; page += 1) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch || batch.size === 0) break;
    collected.push(...batch.values());
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }

  // The bot's own "files from the form" posts (from older releases) - in
  // whichever language the server had when the form was sent. The dashboard
  // shows these files with the answers instead of as a chat message.
  const formFilesLabels = variantsOf("Файлы из формы:");
  const isFormFiles = (m) => m.author.id === guild.client.user.id && formFilesLabels.some((label) => m.content.startsWith(label));
  const messages = collected
    .filter((m) => m.content || m.attachments.size > 0 || m.embeds.length > 0)
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => ({
      id: m.id,
      authorId: m.author.id,
      authorUsername: m.author.username,
      authorAvatarUrl: m.author.displayAvatarURL({ size: 64 }),
      isBot: m.author.bot,
      isFormFiles: isFormFiles(m),
      content: m.content,
      attachments: [...m.attachments.values()].map((a) => ({ url: a.url, name: a.name })),
      createdAt: m.createdAt.toISOString()
    }));

  return sendJson(res, 200, { channelExists: true, messages });
}

// The dashboard's own settings pages (Security, Settings, etc.) call this
// after a successful save to record what changed, for the Audit Log page -
// there's no Discord-side action to log here, just a config field's
// before/after as the admin's browser already computed it.
async function handleConfigChangeLog(req, res, guildId) {
  if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: "Invalid JSON body" });
  }
  if (!body.administratorId || !body.field) {
    return sendJson(res, 400, { error: "administratorId and field are required" });
  }
  await insertConfigChangeLog(guildId, body.administratorId, body.field, body.oldValue ?? null, body.newValue ?? null);
  res.writeHead(204).end();
}

// Reevun's administrators: servers shut out of Reevun (the bot leaves and
// won't stay), a message to many people at once (server owners), and
// activity across every server.
const SNOWFLAKE = /^\d{17,20}$/;

async function readBody(req, res) {
  try {
    return await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" });
    return null;
  }
}

// Personal cabinets and the interview call
// (features.js). Returns false when the route isn't one of these.
//   GET    /cabinets                      every cabinet
//   POST   /cabinets                      {discordUserId, icName?, staticId?}
//   PATCH  /cabinets/:memberId            {icName, staticId}
//   DELETE /cabinets/:memberId
//   POST   /applications/:uid/call        {calledBy}
async function handleFeatures(req, res, url, guild, resource, rest) {
  if (resource === "cabinets") {
    if (rest.length === 0 && req.method === "GET") {
      sendJson(res, 200, await features.listCabinets(guild.id));
      return true;
    }
    if (rest.length === 0 && req.method === "POST") {
      const body = await readBody(req, res);
      if (!body) return true;
      if (!SNOWFLAKE.test(String(body.discordUserId ?? ""))) {
        sendJson(res, 400, { error: "discordUserId is required" });
        return true;
      }
      const member = await guild.members.fetch(String(body.discordUserId)).catch(() => null);
      if (!member) {
        sendJson(res, 404, { error: "Member not found" });
        return true;
      }
      const clean = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
      try {
        const cabinet = await features.createCabinet(guild, member, { icName: clean(body.icName, 60), staticId: clean(body.staticId, 20) });
        sendJson(res, 201, cabinet);
      } catch (error) {
        sendJson(res, 400, { error: error.message });
      }
      return true;
    }
    if (rest.length === 1 && SNOWFLAKE.test(rest[0]) && req.method === "PATCH") {
      const body = await readBody(req, res);
      if (!body) return true;
      const clean = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
      try {
        const cabinet = await features.updateCabinet(guild, rest[0], { icName: clean(body.icName, 60), staticId: clean(body.staticId, 20) });
        sendJson(res, cabinet ? 200 : 404, cabinet ?? { error: "Cabinet not found" });
      } catch (error) {
        sendJson(res, 400, { error: error.message });
      }
      return true;
    }
    if (rest.length === 1 && SNOWFLAKE.test(rest[0]) && req.method === "DELETE") {
      const removed = await features.deleteCabinet(guild, rest[0], "Удалён через сайт");
      sendJson(res, removed ? 200 : 404, { removed });
      return true;
    }
  }

  if (resource === "applications" && rest.length === 2 && /^A-\d{1,20}$/.test(rest[0]) && rest[1] === "call" && req.method === "POST") {
    const body = await readBody(req, res);
    if (!body) return true;
    if (!SNOWFLAKE.test(String(body.calledBy ?? ""))) {
      sendJson(res, 400, { error: "calledBy is required" });
      return true;
    }
    const application = Object.values(getApplications()).find((entry) => entry.guildId === guild.id && entry.uid === rest[0]);
    if (!application || ["accepted", "rejected", "closed"].includes(application.status)) {
      sendJson(res, 404, { error: "Open application not found" });
      return true;
    }
    try {
      sendJson(res, 200, await features.callToInterview(guild, application, String(body.calledBy)));
    } catch (error) {
      sendJson(res, 400, { error: error.message });
    }
    return true;
  }

  return false;
}

async function handleApiRequest(client, req, res, url, onConfigChanged, onWarnRequested, onRankSetRequested, onRankRemoveRequested, onSecurityChanged, onApplicationRejectRequested) {
  if (!isAuthorized(req)) return sendJson(res, 401, { error: "Unauthorized" });

  const segments = url.pathname.split("/").filter(Boolean); // ["api", "guilds", ":id", resource, ...rest]

  // Not guild-scoped: which guilds the bot is in right now, straight from
  // Discord.js's own cache.
  if (segments[0] === "api" && segments[1] === "bot-guilds" && segments.length === 2) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
    if (!client.isReady()) return sendJson(res, 503, { error: "Not ready" });
    return sendJson(res, 200, [...client.guilds.cache.values()].map((guild) => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      ownerDiscordId: guild.ownerId,
      memberCount: guild.memberCount,
      joinedAt: guild.joinedAt?.toISOString() ?? null,
      locale: guild.preferredLocale
    })));
  }

  if (segments[0] !== "api" || segments[1] !== "guilds" || !/^\d+$/.test(segments[2] ?? "")) {
    return sendJson(res, 404, { error: "Not found" });
  }
  const guildId = segments[2];
  const resource = segments[3];
  const rest = segments.slice(4);

  // Every route below is scoped to a specific guild by id - validate it's
  // one the bot is actually in up front, rather than each handler silently
  // reading/writing rows for a guild that doesn't (or no longer) exists.
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return sendJson(res, 404, { error: "Bot is not in that guild" });

  if (resource === "applications" && rest.length === 2 && /^A-\d{1,20}$/.test(rest[0]) && rest[1] === "accept-record-only") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
    let body;
    try { body = await readJsonBody(req); }
    catch { return sendJson(res, 400, { error: "Invalid JSON body" }); }
    if (body?.statusOnly !== true || body?.expectedStatus !== "rejected" ||
        !Number.isSafeInteger(body?.expectedTicketId) || body.expectedTicketId < 1 ||
        typeof body?.expectedUserId !== "string" || !/^\d{17,20}$/.test(body.expectedUserId)) {
      return sendJson(res, 400, { error: "statusOnly=true, expectedStatus=rejected, expectedTicketId and expectedUserId are required" });
    }
    const changed = await acceptApplicationRecordOnly(guild.id, rest[0], body.expectedTicketId, body.expectedUserId);
    return sendJson(res, changed ? 200 : 409, changed
      ? { uid: rest[0], status: "accepted", statusOnly: true }
      : { error: "Application identity or closed status changed" });
  }

  if (resource === "applications" && rest.length === 2 && /^A-\d{1,20}$/.test(rest[0]) && rest[1] === "reject") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
    let body;
    try { body = await readJsonBody(req); }
    catch { return sendJson(res, 400, { error: "Invalid JSON body" }); }
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 500 || typeof body?.expectedUserId !== "string" || !/^\d{17,20}$/.test(body.expectedUserId) ||
        !["new", "in_review"].includes(body?.expectedStatus)) {
      return sendJson(res, 400, { error: "reason, expectedUserId and expectedStatus (new or in_review) are required" });
    }
    // With standard reasons configured, the reason must be one of them,
    // optionally followed by " — " and a comment (same shape as Discord's form).
    const standardReasons = (getGuildConfig(guild.id).rejectReasons ?? []).map((line) => String(line).trim()).filter(Boolean);
    if (standardReasons.length && !standardReasons.some((line) => reason === line || reason.startsWith(`${line} — `))) {
      return sendJson(res, 400, { error: "reason must be one of the server's standard rejection reasons" });
    }
    if (!onApplicationRejectRequested) return sendJson(res, 503, { error: "Application decisions unavailable" });
    const result = await onApplicationRejectRequested(guild, { uid: rest[0], reason, expectedUserId: body.expectedUserId, expectedStatus: body.expectedStatus });
    return sendJson(res, result.status, result.body);
  }

  if (resource === "member-roles" && rest.length === 1 && /^\d{17,20}$/.test(rest[0])) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
    try {
      const member = await guild.members.fetch({ user: rest[0], force: true });
      return sendJson(res, 200, [...member.roles.cache.keys()]);
    } catch (error) {
      if (error.code === 10007) return sendJson(res, 404, { error: "Unknown member" });
      throw error;
    }
  }

  if (await handleFeatures(req, res, url, guild, resource, rest)) return;
  if (resource === "config") return handleConfig(req, res, guildId, guild, onConfigChanged);
  if (resource === "departments" && rest.length <= 1) {
    return handleDepartments(req, res, guildId, rest[0], guild, onConfigChanged);
  }
  if (resource === "warnings" && rest.length <= 1) return handleWarnings(req, res, guildId, guild, onWarnRequested, rest[0]);
  if (resource === "members" && rest.length === 2 && rest[1] === "rank") {
    return handleMemberRank(req, res, guildId, guild, rest[0], onRankSetRequested, onRankRemoveRequested);
  }
  if (resource === "audit-log" && rest.length === 1 && rest[0] === "config") {
    return handleConfigChangeLog(req, res, guildId);
  }

  if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });

  if (resource === "members") {
    const nonBotMembers = [...guild.members.cache.values()].filter((m) => !m.user.bot);
    const memberIds = nonBotMembers.map((m) => m.id);
    // DB profile data (rank/warnings, scoped to THIS guild via guild_members)
    // only exists for members the bot has already synced a row for - not
    // the same as "is in the server". Left-join it onto the live Discord.js
    // cache below instead of using it as the base list, or anyone who has
    // roles but no DB row yet (e.g. joined before the last bot restart's
    // startup sync) silently disappears from every member picker.
    const dbProfileById = new Map((await getGuildMembersForApi(guild.id, memberIds)).map((m) => [m.discordId, m]));
    const rankRoleIds = getGuildConfig(guild.id).rankRoleIds;
    // A stale/missing guild_members row doesn't mean "no rank" - fall back
    // to reading it straight off the member's live Discord roles, same
    // source of truth getRankFromMemberRoles uses.
    const rankFromRoles = (member) => {
      const ranks = Object.entries(rankRoleIds)
        .filter(([, def]) => (def.roleIds ?? []).some((id) => id && member.roles.cache.has(id)))
        .map(([rank]) => Number.parseInt(rank, 10))
        .filter(Number.isFinite);
      return ranks.length ? Math.max(...ranks) : null;
    };
    return sendJson(
      res,
      200,
      nonBotMembers.map((m) => {
        const profile = dbProfileById.get(m.id);
        return {
          discordId: m.id,
          username: profile?.username ?? m.user.username,
          displayName: m.nickname,
          rank: profile?.rank ?? rankFromRoles(m),
          activeWarnings: profile?.activeWarnings ?? 0,
          totalWarnings: profile?.totalWarnings ?? 0,
          avatarUrl: m.user.displayAvatarURL({ size: 128 }),
          roleIds: [...m.roles.cache.keys()],
        };
      }),
    );
  }
  if (resource === "audit-log") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 500);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    return sendJson(res, 200, await getAuditLogForGuild(guildId, limit, offset));
  }
  if (resource === "afk-sessions") return sendJson(res, 200, await getAfkSessionsForApi(guildId));
  if (resource === "tickets" && rest.length === 2 && rest[1] === "messages") {
    return handleTicketMessages(res, guild, guildId, rest[0]);
  }
  if (resource === "tickets") return sendJson(res, 200, await getTicketsForGuild(guildId, url.searchParams.get("category") || undefined));

  if (resource === "roles") return sendJson(res, 200, [...guild.roles.cache.values()].map(roleSummary));
  // What the site's role and channel pickers need, straight from the bot's
  // cache (the site has no Discord token of its own): every role but
  // @everyone, highest first; text, voice, announcement channels and
  // categories in their order; and the bot's own highest role, above which
  // it can't manage roles.
  if (resource === "discord") {
    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    return sendJson(res, 200, {
      roles: [...guild.roles.cache.values()]
        .filter((role) => role.id !== guild.id)
        .sort((a, b) => b.position - a.position)
        .map((role) => ({
          id: role.id,
          name: role.name,
          color: role.color ? `#${role.color.toString(16).padStart(6, "0")}` : "",
          position: role.position,
          managed: role.managed,
        })),
      channels: [...guild.channels.cache.values()]
        .filter((channel) => PICKABLE_CHANNEL_TYPES.has(channel.type))
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map((channel) => ({ id: channel.id, name: channel.name, type: channel.type, position: channel.rawPosition, parentId: channel.parentId ?? null })),
      botHighestRolePosition: me?.roles.highest.position ?? 0,
    });
  }
  if (resource === "channels") {
    return sendJson(res, 200, [...guild.channels.cache.values()].filter((c) => c.isTextBased() && !c.isThread()).map(channelSummary));
  }

  return sendJson(res, 404, { error: "Not found" });
}

// Discord settings reuse the existing validators without exposing the old web API.
async function applyDiscordSettings(guild, { resource, key, method, data }, hooks) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(data ?? {}))]), { method });
  let status;
  let payload;
  const response = {
    writeHead(code) { status = code; return this; },
    end(body) { if (body) payload = JSON.parse(body); },
  };
  const id = guild.id;
  switch (resource) {
    case "config":
      await handleConfig(request, response, id, guild, hooks.onConfigChanged);
      break;
    case "departments":
      await handleDepartments(request, response, id, key, guild, hooks.onConfigChanged);
      break;
    default:
      throw new Error("Неизвестный раздел настроек.");
  }
  if (status < 200 || status >= 300 || !status) throw new Error(payload?.error || "Не удалось сохранить настройки.");
  return payload;
}

function startHealthServer(client) {
  const port = Number(process.env.PORT ?? 8080);
  return http.createServer((req, res) => {
    if (req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    const ok = client.isReady();
    res.writeHead(ok ? 200 : 503).end(ok ? "OK" : "NOT READY");
  }).listen(port, () => console.log(`Health check listening on :${port}`));
}

module.exports = { applyDiscordSettings, startHealthServer };
