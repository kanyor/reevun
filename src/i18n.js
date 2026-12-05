// Bot language. Source text is Russian: T("Русский текст {0}", [value]) returns
// the guild's translation of that exact string (src/i18n/<lang>.json), or the
// Russian original when the guild is on Russian, has no context, or the string
// isn't translated yet. The guild is taken from the running request/event
// (runWithGuild) so call sites don't pass it around.
const { AsyncLocalStorage } = require("node:async_hooks");
const { getGuildConfig } = require("./storage");

const LANGUAGES = ["ru", "en"];
const guildContext = new AsyncLocalStorage();
const dictionaries = {};

function dictionary(lang) {
  if (!dictionaries[lang]) {
    try {
      dictionaries[lang] = require(`./i18n/${lang}.json`);
    } catch {
      dictionaries[lang] = {};
    }
  }
  return dictionaries[lang];
}

function runWithGuild(guildId, fn) {
  return guildContext.run({ guildId }, fn);
}

function languageOf(guildId) {
  const lang = guildId ? getGuildConfig(guildId).interfaceLanguage : "ru";
  return LANGUAGES.includes(lang) ? lang : "ru";
}

function currentLanguage() {
  return languageOf(guildContext.getStore()?.guildId);
}

function fill(text, vars) {
  return vars ? text.replace(/\{(\d+)\}/g, (_, index) => String(vars[Number(index)])) : text;
}

function T(text, vars) {
  const lang = currentLanguage();
  return fill(lang === "ru" ? text : (dictionary(lang)[text] ?? text), vars);
}

// For code that already knows the guild (the message template registry).
function translateFor(guildId, text) {
  const lang = languageOf(guildId);
  return lang === "ru" ? text : (dictionary(lang)[text] ?? text);
}

// The text in every language, for finding a message the bot posted before the
// guild switched language.
function variantsOf(text) {
  return [text, ...LANGUAGES.filter((lang) => lang !== "ru").map((lang) => dictionary(lang)[text]).filter(Boolean)];
}

module.exports = { T, runWithGuild, translateFor, variantsOf, LANGUAGES };
