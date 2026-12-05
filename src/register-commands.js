require("dotenv").config();

const { ApplicationIntegrationType, ChannelType, InteractionContextType, PermissionFlagsBits, REST, Routes, SlashCommandBuilder } = require("discord.js");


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
    .setDescription("Настройки бота, роли, каналы, формы и личные кабинеты.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
].map((command) => command
  .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
  .setContexts(InteractionContextType.Guild))
  .map((command) => command.toJSON());

async function main() {
  const { DISCORD_TOKEN, DISCORD_CLIENT_ID } = process.env;

  if (!DISCORD_TOKEN) {
    throw new Error("Set the DISCORD_TOKEN environment variable.");
  }

  if (!DISCORD_CLIENT_ID) throw new Error("Set the DISCORD_CLIENT_ID environment variable.");

  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(DISCORD_CLIENT_ID), {
    body: globalCommands
  });

  console.log(`Registered global slash commands: ${globalCommands.length}.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { globalCommands };
