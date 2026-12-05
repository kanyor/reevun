const { variantsOf } = require("./i18n");

const RULE_LABELS = {
  filterBadWords: "Нежелательные слова",
  filterBadWordsPresets: "Нежелательные слова (списки Discord)",
  filterInvites: "Приглашения",
  filterScamLinks: "Мошеннические ссылки",
  filterLinks: "Ссылки",
  filterMentionSpam: "Спам упоминаниями"
};
const RULE_PREFIX = "Reevun · ";

// Existing native rules run in Discord independently of the bot.
const retiredRuleNames = new Set(Object.values(RULE_LABELS)
  .flatMap((label) => variantsOf(label).map((variant) => RULE_PREFIX + variant)));

async function disableRetiredAutomodRules(guild) {
  const rules = await guild.autoModerationRules.fetch();
  for (const rule of rules.values()) {
    if (rule.enabled && rule.creatorId === guild.client.user.id && retiredRuleNames.has(rule.name)) {
      await rule.setEnabled(false, "Reevun: модуль автомодерации удалён");
    }
  }
}

module.exports = { disableRetiredAutomodRules };
