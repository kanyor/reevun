const { createHash, randomBytes } = require("node:crypto");
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType, EmbedBuilder, LabelBuilder,
  MessageFlags, ModalBuilder, RoleSelectMenuBuilder, StringSelectMenuBuilder, TextInputBuilder,
  TextInputStyle, UserSelectMenuBuilder,
} = require("discord.js");
const { applyDiscordSettings } = require("./guild-settings");
const { canManageBotSettings } = require("./discord-permissions");
const { getGuildConfig } = require("./storage");
const features = require("./features");

const group = (title, fields) => ({ type: "group", title, fields });
const text = (title, max = 100) => ({ type: "text", title, max });
const lines = (title, max = 500) => ({ type: "lines", title, max });
const number = (title, min, max, optional = false) => ({ type: "number", title, min, max, optional });
const toggle = (title, defaultValue = false) => ({ type: "toggle", title, defaultValue });
const choice = (title, choices) => ({ type: "choice", title, choices });
const roles = (title, max = 25) => ({ type: "roles", title, max });
const role = (title) => ({ type: "role", title, max: 1 });
const channel = (title, ...channelTypes) => ({ type: "channel", title, channelTypes, max: 1 });
const textChannel = (title) => channel(title, ChannelType.GuildText);
const questions = (title, min, max, allowLink = false) => ({ type: "questions", title, min, max, allowLink });

const categories = {
  general: group("Оформление и модули", {
    familyName: text("Название семьи"),
    systemMessageColor: { ...text("Цвет сообщений (#RRGGBB)", 7), required: true },
    moduleStates: group("Включение модулей", {
      warnings: toggle("Предупреждения", true),
      tickets: toggle("Обращения", true),
      afk: toggle("AFK", true),
      logs: toggle("Журнал", true),
      ranks: toggle("Ранги", true),
    }),
  }),
  channels: group("Панели и каналы", {
    applicationPanelChannelId: { ...textChannel("Панель вступления"), required: true },
    applicationsChannelId: { ...textChannel("Уведомления о заявках"), required: true },
    supportPanelChannelId: { ...textChannel("Панель обращений"), required: true },
    afkPanelChannelId: textChannel("Панель AFK"),
    logChannelId: textChannel("Журнал действий"),
    interviewVoiceChannelId: channel("Голосовой канал обзвона", ChannelType.GuildVoice),
    cabinetCategoryId: { ...channel("Основная категория кабинетов", ChannelType.GuildCategory), required: true },
    cabinetExtraCategoryIds: { type: "channels", title: "Дополнительные категории кабинетов", channelTypes: [ChannelType.GuildCategory], max: 4 },
  }),
  recruitment: group("Набор и анкеты", {
    recruitmentOpen: toggle("Общий набор открытый", true),
    verifiedMemberRoleId: { ...role("Роль принятого участника"), required: true },
    recruiterRoleId: role("Роль рекрутера"),
    applicationRetryDays: number("Повторная заявка через дни", 0, 365),
    applicationRetryMinutes: number("Точный интервал в минутах", 0, 525600, true),
    rejectReasons: lines("Причины отказа", 3000),
    joinCriteriaAgeMin: number("Минимальный возраст", 0, 120, true),
    joinCriteriaAgeMax: number("Максимальный возраст", 0, 120, true),
    joinCriteriaReviewTime: text("Срок рассмотрения заявки"),
    joinCriteriaNotes: { ...text("Дополнительные критерии", 500), paragraph: true },
    standardQuestions: questions("Основные вопросы анкеты", 1, 4),
    characterQuestion: group("Вопрос о персонаже", {
      label: { ...text("Текст вопроса", 45), required: true },
      placeholder: text("Пример ответа"),
    }),
  }),
  roles: group("Роли и ранги", {
    leadershipRoleIds: roles("Роли руководства"),
    rankRoleIds: { type: "ranks", title: "Лестница рангов" },
    rankUpConditions: lines("Условия повышения", 1000),
    defaultRoleIds: roles("Начальные роли"),
    alwaysAssignDefaultRoles: toggle("Выдавать начальные роли при возвращении"),
    restoreNicknameOnRejoin: toggle("Восстанавливать никнейм при возвращении"),
    restoreOldRolesOnRejoin: toggle("Восстанавливать роли при возвращении"),
    restorableRoleIds: roles("Роли для восстановления"),
    exemptRoleIds: roles("Роли-исключения"),
    protectedRoleIds: roles("Защищённые роли"),
  }),
  warnings: group("Предупреждения", {
    warnRoleIds: group("Роли предупреждений", {
      "1": { ...role("Роль за один варн"), empty: "" },
      "2": { ...role("Роль за два варна"), empty: "" },
      "3": { ...role("Роль за три варна"), empty: "" },
    }),
    warnPunishmentMode: choice("Действие за третий варн", {
      stripRoles: "Снять роли", kick: "Исключить", none: "Без дополнительного действия", assignRole: "Выдать роль",
    }),
    warnPunishmentRoleId: role("Роль за третий варн"),
    warnRemovalConditions: lines("Условия снятия варна", 1000),
    restoreWarningsOnRejoin: toggle("Восстанавливать варны при возвращении"),
  }),
  tickets: group("Обращения", {
    supportTypes: { type: "support", title: "Формы обращений" },
  }),
  afk: group("AFK и журнал", {
    afkMaxHours: number("Максимальный срок AFK (часы)", 1, 72),
    logCommandUsage: toggle("Записывать использование команд"),
  }),
  departments: { type: "departments", title: "Отделы" },
  cabinets: { type: "cabinets", title: "Личные кабинеты" },
};

const rankFields = {
  label: { ...text("Название ранга"), required: true },
  roleIds: roles("Роли ранга"),
};
const supportFields = {
  label: { ...text("Название формы", 45), required: true },
  enabled: toggle("Форма включена", true),
  questions: questions("Вопросы формы", 1, 5, true),
  visibility: group("Кому доступна форма", {
    minRank: number("Минимальный ранг", 1, 20, true),
    maxRank: number("Максимальный ранг", 1, 20, true),
    anyRoleIds: roles("Любая из этих ролей"),
    noneRoleIds: roles("Скрыть от этих ролей"),
    warnings: choice("Наличие варнов", { any: "Любое", has: "Есть активные варны", none: "Без активных варнов" }),
  }),
};
const departmentFields = {
  name: { ...text("Название отдела"), required: true },
  recruitmentOpen: toggle("Набор открыт", true),
  memberDiscordIds: { type: "users", title: "Участники отдела", max: 25 },
  questions: questions("Дополнительные вопросы", 0, 4),
};

const menuRoot = group("Настройки Reevun", categories);
const pendingChanges = new Map();
const questionStyles = {
  short: "Короткий ответ", paragraph: "Развёрнутый ответ", select: "Список вариантов",
  radio: "Один вариант", checkbox: "Несколько вариантов",
};

const row = (...components) => new ActionRowBuilder().addComponents(components);
function key(action, path = [], check = "") {
  const segments = [...path];
  // Support form IDs can be 40 characters. Keep nested picker IDs within Discord's 100-character limit.
  if (segments[0] === "tickets" && segments[1] === "supportTypes") segments[1] = "forms";
  return `settings:v2:${action}:${segments.join(".")}:${check}`;
}

const button = (label, action, path, style = ButtonStyle.Secondary, check) =>
  new ButtonBuilder().setCustomId(key(action, path, check)).setLabel(label).setStyle(style);

function selectable(action, path, placeholder, options) {
  return new StringSelectMenuBuilder().setCustomId(key(action, path)).setPlaceholder(placeholder).addOptions(options);
}

function options(fields) {
  return Object.entries(fields).map(([value, field]) => ({ value, label: field.title }));
}

function page(title, description, components) {
  return {
    content: null,
    embeds: [new EmbedBuilder().setTitle(title).setColor(0x79040c).setDescription(description)],
    components,
    allowedMentions: { parse: [] },
  };
}

function home() {
  const buttons = options(categories).map(({ label, value }) => button(label, "go", [value], ButtonStyle.Primary));
  return page(menuRoot.title, "Откройте категорию, чтобы посмотреть или изменить настройки.", [
    row(...buttons.slice(0, 3)), row(...buttons.slice(3, 6)), row(...buttons.slice(6)),
  ]);
}

function goBack(path) {
  const buttons = [button("Назад", "go", path.slice(0, -1))];
  if (path.length > 1) buttons.push(button("Главное меню", "go", []));
  return row(...buttons);
}

const getDepartmentList = (guild, hooks) =>
  applyDiscordSettings(guild, { resource: "departments", method: "GET" }, hooks);

function listItem(field, value, id) {
  if (field.type === "ranks" && /^(?:[1-9]|1\d|20)$/.test(id)) {
    return { field: group(`Ранг ${id}`, rankFields), value: value?.[id] ?? { label: `Ранг ${id}`, roleIds: [] }, pos: id };
  }
  if (field.type === "support") {
    const pos = value.findIndex((entry) => entry.id === id);
    if (pos >= 0) return { field: group("Форма обращения", supportFields), value: value[pos], pos };
  }
  if (field.type === "questions" && /^\d$/.test(id) && value[Number(id)]) {
    return { field: { type: "question", title: "Вопрос", allowLink: field.allowLink }, value: value[Number(id)], pos: Number(id) };
  }
  throw new Error("Элемент уже изменён. Откройте список заново.");
}

async function locate(guild, path, hooks) {
  const [category, top, ...rest] = path;
  const root = categories[category];
  if (!root) throw new Error("Раздел настроек не найден.");
  if (!top && root.type === "group") return { field: root, value: getGuildConfig(guild.id) };
  if (root.type === "cabinets") return { field: root, value: null };

  let pointer;
  let trail;
  let container;
  let destination;
  if (root.type === "departments") {
    const departments = await getDepartmentList(guild, hooks);
    if (!top) return { field: root, value: departments };
    const dept = departments.find(({ id }) => String(id) === top);
    if (!dept) throw new Error("Отдел уже удалён.");
    pointer = group(dept.name, departmentFields);
    container = dept;
    trail = [];
    destination = { resource: "departments", key: top, method: "PATCH" };
  } else {
    pointer = root.fields[top];
    if (!pointer) throw new Error("Настройка не найдена.");
    container = getGuildConfig(guild.id)[top];
    trail = [];
    destination = { resource: "config", method: "PUT", top };
  }

  let value = container;
  for (const part of rest) {
    if (pointer.type === "group" && Object.hasOwn(pointer.fields, part)) {
      pointer = pointer.fields[part];
      value = value?.[part];
      trail.push(part);
    } else {
      const entry = listItem(pointer, value, part);
      pointer = entry.field;
      value = entry.value;
      trail.push(entry.pos);
    }
  }
  return { field: pointer, value, trail, container, destination };
}

function replaceAt(value, [part, ...rest], replacement) {
  if (part === undefined) return replacement;
  const copy = Array.isArray(value) ? [...value] : { ...value };
  copy[part] = replaceAt(value?.[part], rest, replacement);
  return copy;
}

async function write(guild, location, value, hooks) {
  const { top, ...endpoint } = location.destination;
  const updated = replaceAt(location.container, location.trail, value);
  const data = top ? { [top]: updated } : { [location.trail[0]]: updated[location.trail[0]] };
  if (endpoint.resource === "departments" && location.trail[0] === "memberDiscordIds") {
    const before = new Set(location.container.memberDiscordIds ?? []);
    const after = new Set(value);
    data.memberChanges = {
      add: value.filter((id) => !before.has(id)),
      remove: [...before].filter((id) => !after.has(id)),
    };
    delete data.memberDiscordIds;
  }
  await applyDiscordSettings(guild, { ...endpoint, data }, hooks);
}

function inOrder(guildId, change) {
  const next = (pendingChanges.get(guildId) ?? Promise.resolve()).catch(() => {}).then(change);
  pendingChanges.set(guildId, next);
  return next.finally(() => {
    if (pendingChanges.get(guildId) === next) pendingChanges.delete(guildId);
  });
}

function summary(field, value) {
  if (field.type === "toggle") return (value ?? field.defaultValue) ? "Включено" : "Выключено";
  if (field.type === "choice") return field.choices[value] ?? "Значение по умолчанию";
  if (field.type === "channel" && value) return `<#${value}>`;
  if (field.type === "role" && value) return `<@&${value}>`;
  if (Array.isArray(value)) {
    if (field.type === "lines") return value.length ? value.join("\n") : "Список пуст";
    const tags = { roles: "<@&", channels: "<#", users: "<@" };
    if (tags[field.type]) return value.map((id) => `${tags[field.type]}${id}>`).join(", ") || "Ничего не выбрано";
    return `Записей: ${value.length}`;
  }
  return value == null || value === "" ? "Не указано" : String(value);
}

function savedPage(value) {
  return `**Текущее значение**\n${value.slice(0, 3600)}`;
}

function entityPicker(field, path, value) {
  const kinds = {
    role: RoleSelectMenuBuilder, roles: RoleSelectMenuBuilder, channel: ChannelSelectMenuBuilder,
    channels: ChannelSelectMenuBuilder, users: UserSelectMenuBuilder,
  };
  if (!kinds[field.type]) return null;
  const picker = new kinds[field.type]().setCustomId(key("set", path, field.type === "users" ? fingerprint(value) : "")).setPlaceholder(field.title).setMinValues(1).setMaxValues(field.max);
  if (field.channelTypes) picker.setChannelTypes(field.channelTypes);
  return picker;
}

function leafPage(field, value, path, guild) {
  const components = [];
  if (field.type === "toggle") {
    components.push(row(button((value ?? field.defaultValue) ? "Выключить" : "Включить", "toggle", path, ButtonStyle.Primary)));
  } else if (field.type === "choice") {
    components.push(row(selectable("set", path, "Выберите значение", Object.entries(field.choices).map(([value, label]) => ({ value, label })))));
  } else {
    const picker = entityPicker(field, path, value);
    if (picker) {
      // Preserve values that exceed the size of one Discord select menu.
      if (["users", "roles"].includes(field.type) && value?.length > field.max) {
        const Picker = field.type === "users" ? UserSelectMenuBuilder : RoleSelectMenuBuilder;
        const unit = field.type === "users" ? "участника" : "роль";
        const add = new Picker().setCustomId(key("addentry", path)).setPlaceholder(`Добавить ${unit}`);
        const remove = new Picker().setCustomId(key("removeentry", path)).setPlaceholder(`Убрать ${unit}`);
        return page(field.title, savedPage(summary(field, value)), [row(add), row(remove), goBack(path)]);
      }
      const defaults = (Array.isArray(value) ? value : value ? [value] : []).slice(0, field.max);
      if (field.type.startsWith("role")) picker.setDefaultRoles(...defaults.filter((id) => guild.roles.cache.has(id)));
      if (field.type.startsWith("channel")) picker.setDefaultChannels(...defaults.filter((id) => guild.channels.cache.has(id)));
      if (field.type === "users") picker.setDefaultUsers(...defaults);
      components.push(row(picker));
      if (defaults.length && !field.required) components.push(row(button("Очистить", "clear", path, ButtonStyle.Secondary, field.type === "users" ? fingerprint(value) : "")));
    } else {
      components.push(row(button("Редактировать", "edit", path, ButtonStyle.Primary)));
    }
  }
  return page(field.title, savedPage(summary(field, value)), [...components, goBack(path)]);
}

function collectionPage(field, value, path) {
  const components = [];
  let choices = [];
  let add;
  if (field.type === "ranks") {
    choices = Array.from({ length: 20 }, (_, pos) => {
      const rank = String(pos + 1);
      return { value: rank, label: `${rank}. ${value?.[rank]?.label ?? "Не настроен"}`.slice(0, 100) };
    });
  } else if (field.type === "questions") {
    choices = value.map((item, index) => ({ value: String(index), label: `${index + 1}. ${item.label}`.slice(0, 100) }));
    if (value.length < field.max) add = button("Добавить вопрос", "newq", path, ButtonStyle.Primary);
  } else if (field.type === "support") {
    choices = value.map((item) => ({ value: item.id, label: item.label.slice(0, 100) }));
    if (value.length < 10) add = button("Добавить форму", "newform", path, ButtonStyle.Primary);
  } else if (field.type === "departments") {
    choices = value.map((item) => ({ value: String(item.id), label: item.name.slice(0, 100) }));
    if (value.length < 5) add = button("Добавить отдел", "newdept", path, ButtonStyle.Primary);
  }
  if (choices.length) components.push(row(selectable("child", path, "Выберите запись", choices)));
  if (add) components.push(row(add));
  return page(field.title, choices.length ? "Выберите запись, чтобы посмотреть или изменить её." : "Здесь пока нет записей.", [...components, goBack(path)]);
}

function questionPage(field, value, path) {
  const description = [
    `**${value.label}**`,
    questionStyles[value.style] ?? questionStyles.short,
    value.required === false ? "Ответ необязателен" : "Ответ обязателен",
    ...(field.allowLink && value.isLink ? ["Ответ должен быть ссылкой"] : []),
    ...(value.options ?? []).map((option) => `• ${option}`),
  ].join("\n");
  const buttons = [
    button("Редактировать", "editq", path, ButtonStyle.Primary),
    button(value.required === false ? "Сделать обязательным" : "Сделать необязательным", "qrequired", path, ButtonStyle.Secondary, fingerprint(value)),
  ];
  if (field.allowLink) buttons.push(button(value.isLink ? "Разрешить текст" : "Требовать ссылку", "qlink", path, ButtonStyle.Secondary, fingerprint(value)));
  buttons.push(button("Удалить", "confirm", path, ButtonStyle.Danger));
  return page(field.title, description, [row(...buttons), goBack(path)]);
}

function cabinetPicker(path) {
  return page("Личные кабинеты", "Выберите участника сервера, чтобы посмотреть или изменить его кабинет.", [
    row(new UserSelectMenuBuilder().setCustomId(key("member", path)).setPlaceholder("Выберите участника")),
    goBack(path),
  ]);
}

async function render(guild, path, hooks) {
  if (!path.length) return home();
  const { field, value } = await locate(guild, path, hooks);
  if (field.type === "cabinets") {
    if (!path[1]) return cabinetPicker(path);
    const cabinet = await features.getCabinet(guild.id, path[1]);
    const actions = cabinet ? [
      button("Изменить персонажа", "editcab", path, ButtonStyle.Primary),
      button("Удалить кабинет", "confirmcab", path, ButtonStyle.Danger),
    ] : [button("Создать кабинет", "newcab", path, ButtonStyle.Primary)];
    return page(field.title, cabinet
      ? `<@${path[1]}> · <#${cabinet.channelId}>\nПерсонаж: ${cabinet.icName ?? "—"}\nStatic ID: ${cabinet.staticId ?? "—"}`
      : `У <@${path[1]}> пока нет кабинета.`, [row(...actions), goBack(path)]);
  }
  if (field.type === "group") {
    const components = [row(selectable("child", path, "Выберите настройку", options(field.fields)))];
    if ((path[0] === "departments" && path.length === 2) ||
        (["rankRoleIds", "supportTypes"].includes(path[1]) && path.length === 3)) {
      components.push(row(button("Удалить", "confirm", path, ButtonStyle.Danger)));
    }
    return page(field.title, "Выберите настройку из списка.", [...components, goBack(path)]);
  }
  if (["ranks", "support", "departments", "questions"].includes(field.type)) return collectionPage(field, value, path);
  if (field.type === "question") return questionPage(field, value, path);
  return leafPage(field, value, path, guild);
}

function input(id, label, value = "", { max = 100, paragraph = false, required = false } = {}) {
  const field = new TextInputBuilder().setCustomId(id).setLabel(label.slice(0, 45)).setRequired(required)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(max);
  if (value) field.setValue(String(value).slice(0, max));
  return field;
}

function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 8);
}

function questionModal(action, path, question) {
  const fields = [
    new LabelBuilder().setLabel("Текст вопроса")
      .setTextInputComponent(input("label", "Текст вопроса", question?.label, { max: 45, required: true })),
    new LabelBuilder().setLabel("Подсказка к ответу")
      .setTextInputComponent(input("hint", "Подсказка к ответу", question?.placeholder)),
    new LabelBuilder().setLabel("Тип ответа").setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId("style").addOptions(
        Object.entries(questionStyles).map(([value, label]) => ({ value, label, default: value === (question?.style ?? "short") }))
      )
    ),
    new LabelBuilder().setLabel("Варианты для списка, по одному в строке")
      .setTextInputComponent(input("options", "Варианты", question?.options?.join("\n"), { max: 1010, paragraph: true })),
  ];
  return new ModalBuilder().setCustomId(key(action, path, fingerprint(question))).setTitle("Настройка вопроса").addLabelComponents(...fields);
}

async function openForm(interaction, action, path, hooks) {
  const { field, value } = await locate(interaction.guild, path, hooks);
  if (action === "newq" && field.type === "questions") return interaction.showModal(questionModal("addq", path));
  if (action === "editq" && field.type === "question") return interaction.showModal(questionModal("saveq", path, value));
  if (["newcab", "editcab"].includes(action) && field.type === "cabinets" && path[1]) {
    const cabinet = await features.getCabinet(interaction.guild.id, path[1]);
    if (Boolean(cabinet) !== (action === "editcab")) throw new Error("Кабинет уже изменён. Откройте его заново.");
    return interaction.showModal(new ModalBuilder().setCustomId(key(action === "newcab" ? "createcab" : "savecab", path, cabinet?.channelId))
      .setTitle(action === "newcab" ? "Создать кабинет" : "Изменить кабинет").addComponents(
        row(input("name", "Имя персонажа", cabinet?.icName, { max: 80 })),
        row(input("static", "Static ID", cabinet?.staticId, { max: 10 })),
      ));
  }
  if (action === "newform" && field.type === "support") {
    return interaction.showModal(new ModalBuilder().setCustomId(key("addform", path)).setTitle("Новая форма")
      .addComponents(row(input("value", "Название формы", "", { max: 45, required: true })),
        row(input("question", "Первый вопрос", "", { max: 45, required: true }))));
  }
  if (action === "newdept" && field.type === "departments") {
    return interaction.showModal(new ModalBuilder().setCustomId(key("adddept", path)).setTitle("Новый отдел")
      .addComponents(row(input("value", "Название отдела", "", { required: true }))));
  }
  if (action === "edit" && ["text", "lines", "number"].includes(field.type)) {
    const initial = Array.isArray(value) ? value.join("\n") : value ?? "";
    return interaction.showModal(new ModalBuilder().setCustomId(key("save", path)).setTitle(field.title.slice(0, 45))
      .addComponents(row(input("value", field.type === "lines" ? "Одна запись на строку" : field.title, initial, {
        max: field.max && field.type !== "number" ? field.max : 8,
        paragraph: field.type === "lines" || field.paragraph,
        required: field.required || (field.type === "number" && !field.optional),
      }))));
  }
  throw new Error("Эта форма уже изменилась. Откройте /settings заново.");
}

function parseValue(field, raw) {
  if (field.type === "lines") return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (field.type !== "number") return raw || null;
  if (!raw && field.optional) return null;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < field.min || value > field.max) {
    throw new Error(`Введите целое число от ${field.min} до ${field.max}.`);
  }
  return value;
}

function readQuestion(interaction, prior = {}) {
  const read = (key) => interaction.fields.getTextInputValue(key).trim();
  const style = interaction.fields.getStringSelectValues("style")[0];
  const options = [...new Set(read("options").split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
  const useOptions = ["select", "radio", "checkbox"].includes(style);
  if (useOptions && (options.length < 2 || options.length > 10 || options.some((option) => option.length > 100))) {
    throw new Error("Укажите от 2 до 10 вариантов, по одному на строку, до 100 символов каждый.");
  }
  if (!Object.hasOwn(questionStyles, style) || !read("label")) throw new Error("Укажите текст и тип вопроса.");
  const question = { ...prior, label: read("label"), placeholder: read("hint"), style, required: prior.required !== false };
  delete question.options;
  if (useOptions) {
    if (question.isLink) throw new Error("Отключите требование ссылки, прежде чем выбрать список вариантов.");
    question.options = options;
  }
  return question;
}

async function change(interaction, action, path, check, hooks) {
  const { guild } = interaction;
  const loc = await locate(guild, path, hooks);
  const { field, value } = loc;
  const read = (name = "value") => interaction.fields.getTextInputValue(name).trim();
  if (field.type === "cabinets") {
    const id = path[1];
    if (!/^\d{17,20}$/.test(id ?? "")) throw new Error("Выберите участника сервера.");
    const cabinet = await features.getCabinet(guild.id, id);
    if (action !== "createcab" && cabinet?.channelId !== check) throw new Error("Кабинет изменился. Откройте его заново.");
    if (action === "removecab") {
      const removed = await features.deleteCabinet(guild, id, "Удалено через /settings", { expectedChannelId: check });
      if (!removed) throw new Error("Кабинет уже изменился.");
      return path;
    }
    const icName = read("name") || null;
    const staticId = read("static") || null;
    if (staticId && !/^\d{1,10}$/.test(staticId)) throw new Error("Static ID должен состоять из цифр.");
    if (action === "createcab") {
      if (cabinet) throw new Error("У участника уже есть кабинет.");
      const member = await guild.members.fetch(id);
      if (member.user.bot) throw new Error("Личный кабинет можно открыть только участнику сервера.");
      await features.createCabinet(guild, member, { icName, staticId });
    } else if (action === "savecab") {
      await features.updateCabinet(guild, id, { icName, staticId });
    } else {
      throw new Error("Действие не найдено.");
    }
    return path;
  }
  if (action === "adddept" && field.type === "departments") {
    await applyDiscordSettings(guild, { resource: "departments", method: "POST", data: { name: read() } }, hooks);
    return path;
  }
  if (action === "remove") {
    if (fingerprint(value) !== check) throw new Error("Запись изменилась. Откройте её заново.");
    const parentPath = path.slice(0, -1);
    const parent = await locate(guild, parentPath, hooks);
    if (parent.field.type === "departments") {
      await applyDiscordSettings(guild, { resource: "departments", key: path.at(-1), method: "DELETE" }, hooks);
    } else if (parent.field.type === "ranks") {
      const ranks = { ...parent.value };
      delete ranks[path.at(-1)];
      await write(guild, parent, ranks, hooks);
    } else if (parent.field.type === "questions") {
      if (parent.value.length <= parent.field.min) throw new Error("В этой форме должен остаться хотя бы один вопрос.");
      await write(guild, parent, parent.value.filter((_, index) => index !== Number(path.at(-1))), hooks);
    } else if (parent.field.type === "support") {
      await write(guild, parent, parent.value.filter(({ id }) => id !== path.at(-1)), hooks);
    } else {
      throw new Error("Эту настройку нельзя удалить.");
    }
    return parentPath;
  }

  if (field.type === "users" && ["set", "clear"].includes(action) && fingerprint(value) !== check) {
    throw new Error("Состав отдела изменился. Откройте список заново.");
  }
  let next;
  if (action === "toggle" && field.type === "toggle") next = !(value ?? field.defaultValue);
  if (action === "set" && field.type === "choice" && Object.hasOwn(field.choices, interaction.values[0])) next = interaction.values[0];
  if (action === "set" && entityPicker(field, path)) {
    const ids = [...new Set(interaction.values)];
    if (!ids.length || ids.length > field.max || ids.some((id) => !/^\d{5,25}$/.test(id))) throw new Error("Выберите допустимые значения.");
    next = ["role", "channel"].includes(field.type) ? ids[0] : ids;
  }
  if (action === "clear" && entityPicker(field, path)) next = field.empty ?? (Array.isArray(value) ? [] : null);
  if (["users", "roles"].includes(field.type) && ["addentry", "removeentry"].includes(action)) {
    const id = interaction.values[0];
    if (!/^\d{17,20}$/.test(id ?? "")) throw new Error("Выберите значение из списка Discord.");
    next = action === "addentry" ? [...new Set([...(value ?? []), id])] : (value ?? []).filter((entry) => entry !== id);
  }
  if (action === "save" && ["text", "lines", "number"].includes(field.type)) next = parseValue(field, read());
  if (action === "addform" && field.type === "support") {
    next = [...value, { id: `custom_${randomBytes(5).toString("hex")}`, label: read(),
      questions: [{ label: read("question"), style: "short", required: true }] }];
  }
  if (action === "addq" && field.type === "questions") {
    if (value.length >= field.max) throw new Error("Достигнут лимит вопросов.");
    next = [...value, readQuestion(interaction)];
  }
  if (["saveq", "qrequired", "qlink"].includes(action) && field.type === "question" && fingerprint(value) !== check) {
    throw new Error("Вопрос изменился. Откройте его заново.");
  }
  if (action === "saveq" && field.type === "question") {
    next = readQuestion(interaction, value);
  }
  if (action === "qrequired" && field.type === "question") next = { ...value, required: value.required === false };
  if (action === "qlink" && field.type === "question" && field.allowLink) {
    if (!["short", "paragraph"].includes(value.style ?? "short")) throw new Error("Ссылка доступна для текстового ответа.");
    next = { ...value, isLink: !value.isLink };
  }
  if (next === undefined) throw new Error("Настройка изменилась. Откройте /settings заново.");
  const rank = path[1] === "rankRoleIds" && path.length === 4 && !loc.container?.[path[2]];
  if (rank) {
    const parent = await locate(guild, path.slice(0, -1), hooks);
    await write(guild, parent, { ...parent.value, [path.at(-1)]: next }, hooks);
  } else {
    await write(guild, loc, next, hooks);
  }
  return path;
}

const formActions = new Set(["edit", "newq", "editq", "newdept", "newform", "newcab", "editcab"]);

async function handleDiscordSettings(interaction, hooks) {
  if (!canManageBotSettings(interaction)) {
    return interaction.reply({ content: "Настраивать бота могут владелец сервера и администраторы.", flags: MessageFlags.Ephemeral });
  }
  if (interaction.isChatInputCommand()) return interaction.reply({ ...home(), flags: MessageFlags.Ephemeral });

  const [, version, action, encoded, check] = interaction.customId.split(":");
  if (version !== "v2") return interaction.reply({ content: "Откройте обновлённое меню командой /settings.", flags: MessageFlags.Ephemeral });
  const path = encoded ? encoded.split(".") : [];
  if (path[0] === "tickets" && path[1] === "forms") path[1] = "supportTypes";
  try {
    if (formActions.has(action)) return await openForm(interaction, action, path, hooks);
    await interaction.deferUpdate();
    if (action === "confirm" || action === "confirmcab") {
      const { value } = await locate(interaction.guild, path, hooks);
      const cabinet = action === "confirmcab" ? await features.getCabinet(interaction.guild.id, path[1]) : null;
      if (action === "confirmcab" && !cabinet) throw new Error("Кабинет уже удалён.");
      return await interaction.editReply(page("Подтвердите удаление", cabinet
        ? `Канал <#${cabinet.channelId}> и его ветки будут удалены.`
        : "Запись будет удалена из настроек сервера.", [
        row(button("Удалить", cabinet ? "removecab" : "remove", path, ButtonStyle.Danger, cabinet?.channelId ?? fingerprint(value)),
          button("Отмена", "go", path)),
      ]));
    }
    if (action === "child" || action === "member") path.push(interaction.values[0]);
    const navigation = ["go", "child", "member"].includes(action);
    const target = navigation ? path : await inOrder(interaction.guild.id, () => change(interaction, action, path, check, hooks));
    const payload = await render(interaction.guild, target, hooks);
    if (!navigation) payload.content = "Сохранено.";
    return await interaction.editReply(payload);
  } catch (error) {
    const reply = { content: `Не удалось выполнить действие. ${error.message.slice(0, 400)}`, allowedMentions: { parse: [] } };
    if (interaction.deferred) return interaction.editReply(reply);
    return interaction.reply({ ...reply, flags: MessageFlags.Ephemeral });
  }
}

module.exports = { handleDiscordSettings };
