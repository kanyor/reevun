const {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder,
  MessageFlags, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require("discord.js");
const { applyDiscordSettings } = require("./api");
const { canManageBotSettings } = require("./discord-permissions");
const { T } = require("./i18n");

const sections = {
  general: { title: "Оформление и модули", keys: "familyName systemMessageColor interfaceLanguage moduleStates" },
  channels: { title: "Панели и каналы", keys: "logChannelId applicationPanelChannelId applicationsChannelId supportPanelChannelId afkPanelChannelId cabinetCategoryId cabinetExtraCategoryIds interviewVoiceChannelId" },
  recruitment: { title: "Набор и анкеты", keys: "verifiedMemberRoleId recruiterRoleId recruitmentOpen applicationRetryDays applicationRetryMinutes rejectReasons joinCriteriaAgeMin joinCriteriaAgeMax joinCriteriaReviewTime joinCriteriaNotes standardQuestions characterQuestion" },
  roles: { title: "Роли и ранги", keys: "leadershipRoleIds rankRoleIds defaultRoleIds alwaysAssignDefaultRoles restoreNicknameOnRejoin restoreOldRolesOnRejoin restorableRoleIds exemptRoleIds protectedRoleIds rankUpConditions" },
  warnings: { title: "Предупреждения", keys: "warnRoleIds warnPunishmentMode warnPunishmentRoleId warnRemovalConditions restoreWarningsOnRejoin" },
  tickets: { title: "Типы обращений", keys: "supportTypes" },
  afk: { title: "AFK и журнал", keys: "afkMaxHours logCommandUsage" },
  departments: { title: "Отделы" },
};

function button(customId, label, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(`settings:${customId}`).setLabel(label).setStyle(style);
}

function menuRow() {
  const select = new StringSelectMenuBuilder().setCustomId("settings:section").setPlaceholder("Выберите раздел")
    .addOptions(Object.entries(sections).map(([value, section]) => ({ value, label: section.title })));
  return new ActionRowBuilder().addComponents(select);
}

function menu() {
  return {
    embeds: [new EmbedBuilder().setTitle("Настройки Reevun").setColor(0x79040c)
      .setDescription("Выберите раздел, чтобы изменить настройки бота.")],
    components: [menuRow()],
  };
}

function input(id, label, { value = "", paragraph = false, required = true, maxLength = 4000 } = {}) {
  const field = new TextInputBuilder().setCustomId(id).setLabel(label).setRequired(required)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(maxLength);
  if (value) field.setValue(value);
  return new ActionRowBuilder().addComponents(field);
}

function modal(id, title, ...fields) {
  return new ModalBuilder().setCustomId(`settings:save:${id}`).setTitle(title).addComponents(fields);
}

function showData(title, value, ...buttons) {
  const raw = JSON.stringify(value, null, 2);
  const inline = raw.length <= 2800 && !raw.includes("```");
  const description = "Текущие значения в прикреплённом файле.";
  return {
    embeds: [new EmbedBuilder().setTitle(title).setColor(0x79040c)
      .setDescription(inline ? "```json\n" + raw + "\n```" : description)],
    components: [menuRow(), ...(buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [])],
    files: inline ? [] : [new AttachmentBuilder(Buffer.from(raw), { name: "settings.json" })],
    attachments: [],
    allowedMentions: { parse: [] },
  };
}

function sectionRequest(name) {
  const section = sections[name];
  if (section.keys) return { resource: "config" };
  return { resource: name };
}

async function currentValues(guild, name, hooks) {
  const section = sections[name];
  const values = await applyDiscordSettings(guild, { ...sectionRequest(name), method: "GET" }, hooks);
  return section.keys ? Object.fromEntries(section.keys.split(" ").map((key) => [key, values[key]])) : values;
}

function jsonObject(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error("Проверьте синтаксис JSON."); }
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Введите JSON-объект.");
  return value;
}

function readIdentifier(value) {
  if (!/^\d+$/.test(value)) throw new Error("Укажите числовой номер.");
  return value;
}

async function showSection(interaction, section, hooks) {
  const { guild } = interaction;
  const title = sections[section].title;
  const value = await currentValues(guild, section, hooks);
  if (section === "departments") {
    return interaction.editReply(showData(title, value, button("edit-department", "Изменить или создать"), button("delete-department", "Удалить", ButtonStyle.Danger)));
  }
  return interaction.editReply(showData(title, value, button(`edit:${section}`, "Редактировать")));
}

async function save(interaction, action, hooks) {
  const { guild, fields } = interaction;
  const read = (key) => fields.getTextInputValue(key).trim();
  if (action === "delete-department") {
    await applyDiscordSettings(guild, { resource: "departments", key: readIdentifier(read("id")), method: "DELETE" }, hooks);
  } else if (action === "edit-department") {
    const id = read("id");
    const data = jsonObject(read("value"));
    if (data.memberDiscordIds && (!Array.isArray(data.memberDiscordIds) || !data.memberDiscordIds.every((value) => /^\d{17,20}$/.test(value)))) {
      throw new Error("memberDiscordIds должен содержать ID участников.");
    }
    await applyDiscordSettings(guild, { resource: "departments", key: id ? readIdentifier(id) : null, method: id ? "PATCH" : "POST", data }, hooks);
  } else if (sections[action]) {
    const request = sectionRequest(action);
    const data = jsonObject(read("value"));
    const current = await currentValues(guild, action, hooks);
    const allowed = sections[action].keys?.split(" ") ?? Object.keys(current);
    if (!Object.keys(data).length || Object.keys(data).some((key) => !allowed.includes(key))) {
      throw new Error("Укажите хотя бы один параметр из выбранного раздела.");
    }
    const patch = Object.fromEntries(Object.entries(data).filter(([key, value]) => JSON.stringify(current[key]) !== JSON.stringify(value)));
    if (!Object.keys(patch).length) return "Настройки уже сохранены.";
    await applyDiscordSettings(guild, { ...request, method: "PUT", data: patch }, hooks);
  } else {
    throw new Error("Откройте настройки заново командой /settings.");
  }
  return "Настройки сохранены.";
}

async function openEditor(interaction, action, section, hooks) {
  if (action === "edit" && sections[section]) {
    const data = JSON.stringify(await currentValues(interaction.guild, section, hooks), null, 2);
    return interaction.showModal(modal(section, sections[section].title,
      input("value", "Измените нужные поля JSON", { value: data.length <= 4000 ? data : "", paragraph: true })));
  }
  if (action === "edit-department") {
    return interaction.showModal(modal(action, "Отдел", input("id", "Номер отдела, пусто для создания", { required: false, maxLength: 16 }),
      input("value", "Параметры JSON", { paragraph: true, value: '{"name":""}' })));
  }
  if (action === "delete-department") {
    return interaction.showModal(modal(action, "Удалить отдел", input("id", "Номер отдела для удаления", { maxLength: 16 })));
  }
  return interaction.reply({ content: "Откройте настройки заново командой /settings.", flags: MessageFlags.Ephemeral });
}

async function handleDiscordSettings(interaction, hooks) {
  if (!canManageBotSettings(interaction)) {
    return interaction.reply({ content: T("Настраивать бота могут владелец сервера и администраторы."), flags: MessageFlags.Ephemeral });
  }
  if (interaction.isChatInputCommand()) return interaction.reply({ ...menu(), flags: MessageFlags.Ephemeral });
  const [, action, section] = interaction.customId.split(":");
  if (action === "section" && sections[interaction.values?.[0]]) {
    await interaction.deferUpdate();
    return showSection(interaction, interaction.values[0], hooks);
  }
  if (action === "save") {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      return await interaction.editReply({ content: await save(interaction, section, hooks), allowedMentions: { parse: [] } });
    } catch (error) {
      return interaction.editReply({ content: `Не удалось выполнить действие. ${error.message.slice(0, 500)}`, allowedMentions: { parse: [] } });
    }
  }
  return openEditor(interaction, action, section, hooks);
}

module.exports = { handleDiscordSettings };
