const assert = require("node:assert/strict");
const test = require("node:test");
const { ApplicationIntegrationType, PermissionFlagsBits, PermissionsBitField } = require("discord.js");
const { globalCommands } = require("../src/register-commands");
const { handleDiscordSettings } = require("../src/discord-settings");
const { startHealthServer } = require("../src/api");

test("Discord registers settings while retiring the old setup and moderation commands", () => {
  const names = new Set(globalCommands.map(({ name }) => name));
  const settings = globalCommands.find(({ name }) => name === "settings");
  assert(settings);
  assert.equal(settings.default_member_permissions, String(PermissionFlagsBits.Administrator));
  assert.deepEqual(settings.integration_types, [ApplicationIntegrationType.GuildInstall]);
  for (const removed of ["setup", "apply", "ticket", "mute", "unmute", "warn", "ban", "unban", "kick"]) {
    assert(!names.has(removed), `registered a retired command: ${removed}`);
  }
});

test("the private settings menu and its callbacks allow only the owner and Discord administrators", async () => {
  const replies = [];
  const guild = { ownerId: "123" };
  const makeInteraction = (id, command = true, permissions = []) => ({
    guild, user: { id }, isChatInputCommand: () => command, customId: "settings:edit:general",
    memberPermissions: new PermissionsBitField(permissions),
    reply: async (payload) => replies.push(payload),
  });
  await handleDiscordSettings(makeInteraction("456", false, PermissionFlagsBits.ManageGuild), {
  });
  assert.match(replies[0].content, /владелец сервера и администраторы/);

  await handleDiscordSettings(makeInteraction("123"), {});
  await handleDiscordSettings(makeInteraction("456", true, PermissionFlagsBits.Administrator), {});
  for (const reply of replies.slice(1)) {
    const menu = reply.components[0].toJSON().components[0];
    assert.deepEqual(menu.options.map(({ value }) => value), [
      "general", "channels", "recruitment", "roles", "warnings", "tickets", "afk", "departments",
    ]);
    assert.equal(reply.components.length, 1);
  }
});

test("the bot HTTP port serves readiness and closes the old dashboard endpoints", async (t) => {
  const savedPort = process.env.PORT;
  process.env.PORT = "0";
  const server = startHealthServer({ isReady: () => true });
  if (savedPort === undefined) delete process.env.PORT;
  else process.env.PORT = savedPort;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await (await fetch(origin)).text(), "OK");
  assert.equal((await fetch(origin + "/api/bot-guilds")).status, 404);
});
