require("dotenv").config();

const { ApplicationIntegrationType, ChannelType, InteractionContextType, PermissionFlagsBits, REST, Routes, SlashCommandBuilder } = require("discord.js");

const REEVUN_APPLICATION_ID = "1548408900007497808";

// Command texts: Russian (the default) and its English, which Discord shows
// to English-language clients.
const TEXTS = {
  "Переместить всех участников из одного голосового канала в другой.": "Move every member from one voice channel to another.",
  "Голосовой канал, из которого нужно переместить участников": "Voice channel to move members from",
  "Голосовой канал, в который нужно переместить участников": "Voice channel to move members to",
  "Проверить, что бот на связи, и посмотреть задержку.": "Check that the bot is online and see its latency.",
  "Замьютить участника.": "Mute a member.",
  "Участник, которого нужно замьютить": "Member to mute",
  "Причина мьюта": "Reason for the mute",
  "Длительность в минутах (по умолчанию 60, максимум 40320 — 28 суток)": "Duration in minutes (default 60, max 40320 - 28 days)",
  "Снять мьют с участника.": "Unmute a member.",
  "Участник, с которого нужно снять мьют": "Member to unmute",
  "Причина снятия мьюта": "Reason for the unmute",
  "Показать профиль участника: ранг, варны и историю.": "Show a member's profile: rank, warnings and history.",
  "Участник (по умолчанию — вы)": "Member (you by default)",
  "AFK-система.": "AFK system.",
  "Причина": "Reason",
  "Подать заявку на вступление.": "Apply to join.",
  "Создать обращение к администрации.": "Send a request to the administration.",
  "Предупреждения участника.": "A member's warnings.",
  "Участник": "Member",
  "Ранг участника.": "A member's rank.",
  "Забанить участника (по режиму бана из настроек).": "Ban a member (using the server's ban mode).",
  "Снять бан с пользователя.": "Unban a user.",
  "Пользователь": "User",
  "Исключить участника с сервера.": "Kick a member from the server.",
  "Открыть или закрыть набор.": "Open or close recruitment.",
  "Первичная настройка бота на сервере.": "First-time setup of the bot on this server.",
  "Действие": "Action",
  "Уйти в AFK": "Go AFK",
  "Вернуться из AFK": "Return from AFK",
  "Сколько минут вас не будет, в пределах лимита сервера (для «Уйти в AFK»)": "Minutes you'll be away, within the server's limit (for Go AFK)",
  "Причина (для «Уйти в AFK»)": "Reason (for Go AFK)",
  "Выдать предупреждение": "Give a warning",
  "Снять предупреждение": "Remove a warning",
  "Повысить на один ранг": "Promote by one rank",
  "Понизить на один ранг": "Demote by one rank",
  "Удалить запись": "Remove an entry",
  "Показать список": "Show the list",
  "Пользователь (для «Добавить»)": "User (for Add)",
  "Имя персонажа (для «Добавить»)": "Character name (for Add)",
  "Static ID персонажа (для «Добавить»)": "Character's Static ID (for Add)",
  "Причина (для «Добавить»)": "Reason (for Add)",
  "Номер записи из списка (для «Удалить»)": "Entry number from the list (for Remove)",
  "Условие снятия варна (необязательно, для «Выдать»)": "What to do to get the warning removed (optional, for Give)"
};

const ENGLISH_LOCALES = ["en-US", "en-GB"];

// Russian stays the default description; the English one becomes the
// English locales' translation. Applied to a command and its options.
function localizations(english) {
  return Object.fromEntries(ENGLISH_LOCALES.map((locale) => [locale, english]));
}

function withLocalizations(command) {
  const texts = TEXTS[command.description];
  if (texts) command.description_localizations = localizations(texts);
  for (const choice of command.choices ?? []) {
    const choiceTexts = TEXTS[choice.name];
    if (choiceTexts) choice.name_localizations = localizations(choiceTexts);
  }
  for (const option of command.options ?? []) withLocalizations(option);
  return command;
}

// All global commands are limited to servers.
// The first option of a multi-action command: which action to run, picked
// from a list (one command in Discord's menu, not one per action).
function action(option, choices) {
  return option
    .setName("action")
    .setDescription("Действие")
    .setRequired(true)
    .addChoices(...choices.map(([name, value]) => ({ name, value })));
}

const globalCommands = [
  new SlashCommandBuilder()
    .setName("move")
    .setDescription("Переместить всех участников из одного голосового канала в другой.")
    .addChannelOption((option) =>
      option
        .setName("from")
        .setDescription("Голосовой канал, из которого нужно переместить участников")
        .addChannelTypes(ChannelType.GuildVoice)
        .setRequired(true)
    )
    .addChannelOption((option) =>
      option
        .setName("to")
        .setDescription("Голосовой канал, в который нужно переместить участников")
        .addChannelTypes(ChannelType.GuildVoice)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Проверить, что бот на связи, и посмотреть задержку."),
  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Показать профиль участника: ранг, варны и историю.")
    .addUserOption((option) => option.setName("member").setDescription("Участник (по умолчанию — вы)")),
  new SlashCommandBuilder()
    .setName("afk")
    .setDescription("AFK-система.")
    .addStringOption((option) => action(option, [["Уйти в AFK", "start"], ["Вернуться из AFK", "return"]]))
    .addIntegerOption((option) => option.setName("minutes").setDescription("Сколько минут вас не будет, в пределах лимита сервера (для «Уйти в AFK»)").setMinValue(1).setMaxValue(72 * 60))
    .addStringOption((option) => option.setName("reason").setDescription("Причина (для «Уйти в AFK»)").setMaxLength(200)),
  new SlashCommandBuilder()
    .setName("rank")
    .setDescription("Ранг участника.")
    .addStringOption((option) => action(option, [["Повысить на один ранг", "up"], ["Понизить на один ранг", "down"]]))
    .addUserOption((option) => option.setName("member").setDescription("Участник").setRequired(true))
    .addStringOption((option) => option.setName("reason").setDescription("Причина").setMaxLength(500).setRequired(true)),
  new SlashCommandBuilder()
    .setName("recruitment")
    .setDescription("Открыть или закрыть набор."),
  new SlashCommandBuilder()
    .setName("settings")
    .setDescription("Настройки бота и статистика сервера.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
].map((command) => command
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
  .setContexts(InteractionContextType.Guild))
  .map((command) => withLocalizations(command.toJSON()));

async function main() {
  const { DISCORD_TOKEN } = process.env;
  // The Reevun application (public; a variable of the same name overrides it).
  const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || REEVUN_APPLICATION_ID;

  if (!DISCORD_TOKEN) {
    throw new Error("Сначала заполните DISCORD_TOKEN в .env.");
  }

  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), {
    body: globalCommands
  });

  console.log(`Зарегистрировано глобальных slash-команд: ${globalCommands.length}.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { globalCommands, REEVUN_APPLICATION_ID };
