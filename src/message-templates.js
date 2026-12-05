// Default text for the bot’s announcements, replies and direct messages.

const MESSAGE_TEMPLATE_REGISTRY = {
  // ---- Applications -----------------------------------------------------
  "application.submitted.dm": {
    defaultContent: "Ваша заявка в **{guildName}** создана и направлена администрации. Ожидайте начала рассмотрения.",
  },
  "application.submitted.channel.notice": {
    defaultContent: "Заявка создана! {channel}",
  },
  "application.submitted.announcement": {
    defaultContent: "Новая заявка в **{departmentName}** **{uid}**: {channel}",
  },
  "application.submitted.adminlog": {
    defaultContent:
      "{applicantMention} создал заявку в {guildName}.\n" +
      "UID: **{uid}**\n" +
      "{departmentLine}" +
      "IC имя / уровень / Static ID: {characterInfo}\n" +
      "{extraField}",
  },
  "application.accepted.dm": {
    defaultContent: "Ваша заявка принята {adminMention}. Добро пожаловать!",
  },
  "application.accepted.adminlog": {
    defaultContent:
      "{adminMention} принял заявку {applicantMention}.\n" +
      "Ветка: {channel}\n" +
      "Ранг: **{rank}**",
  },
  "application.rejected.dm": {
    defaultContent: "Заявку на вступление можно будет подать повторно {retryIn}.",
  },
  "application.rejected.channel.notice": {
    defaultContent: "Заявку **{uid}** отклонил {adminMention}.",
  },
  "application.rejected.adminlog": {
    defaultContent: "{adminMention} отклонил заявку {applicantMention}.\nПричина: **{reason}**\nВетка: {channel}",
  },
  "application.info.ephemeral": {
    defaultContent:
      "### Как проходит рассмотрение\n" +
      "После отправки анкеты для вас откроется отдельный приватный канал. Там с вами будет общаться администрация.\n\n" +
      "Кто-то из ответственных возьмёт вашу заявку в работу и изучит анкету. Если появятся вопросы, их зададут прямо в этом канале.\n\n" +
      "По итогу вы получите решение личным сообщением от бота. Заявку либо примут (тогда вам выдадут роль семьи), либо отклонят с указанием причины.\n\n" +
      "Пока заявка на рассмотрении, подавать повторную не нужно. Просто дождитесь ответа.",
  },

  // ---- Tickets (обращения) ------------------------------------------------
  "ticket.create.confirm.channel": {
    defaultContent: "Обращение создано! {channel}",
  },
  "ticket.create.dm": {
    defaultContent: "Обращение создано и направлено администрации. Ожидайте ответа.\n\nОткрыть обращение: {channel}",
  },
  "ticket.create.adminlog": {
    defaultContent: "{openerMention} создал обращение.\nТип: **{requestTypeLabel}**\nВетка: {channel}",
  },
  "ticket.close.dm": {
    // sideEffectLine already carries its own leading "\n" when non-empty
    // (see finalizeSupportTicketClose) - no {sideEffectLine} here would
    // otherwise mean an unwanted trailing newline when it's empty.
    defaultContent: "Ваше обращение закрыл {adminMention}.{sideEffectLine}",
  },
  "ticket.close.adminlog": {
    defaultContent: "{adminMention} закрыл обращение {openerMention}.\nВетка: {channel}{sideEffectLine}",
  },
  "ticket.close.thread.notice": {
    defaultContent: "Обращение **{uid}** закрыл {adminMention}.",
  },
  "ticket.close.reply": {
    defaultContent: "Обращение **{uid}** закрыто!",
  },
  "ticket.sideEffect.warnRemoved": {
    defaultContent: "Предупреждение снято, осталось **{remaining}/3**.",
  },
  "ticket.sideEffect.warnNotRemoved": {
    defaultContent: "Предупреждение не снято — выполнение условия не подтверждено.",
  },
  "ticket.sideEffect.rankChanged": {
    defaultContent: "Ранг изменён: **{oldRank} → {newRank}**.",
  },
  "ticket.sideEffect.rankNotChanged": {
    defaultContent: "Ранг не изменён — условия повышения не выполнены.",
  },

  // ---- AFK ----------------------------------------------------------------
  "afk.start.adminlog": {
    defaultContent: "{userMention} ушёл в AFK до {expiresAt}.\nПричина: {reason}\nДлительность: {durationLabel}",
  },
  "afk.return.adminlog": {
    defaultContent:
      "{userMention} самостоятельно вернулся из AFK.\nПричина: {reason}\nНачало: {startedAt}\nПланировалось до: {plannedUntil}",
  },
  "afk.expired.dm": {
    defaultContent: "Указанное вами время AFK истекло. Вы автоматически удалены из списка AFK.",
  },
  "afk.expired.adminlog": {
    defaultContent: "{userMention} автоматически удалён из списка AFK.\nПричина: {reason}\nНачало: {startedAt}\nЗавершение: {expiresAt}",
  },

  // ---- Moderation -----------------------------------------------------------
  "warn.issued.dm": {
    defaultContent: "Причина: {reason}\nВсего варнов: {count}/3\nАдминистратор: {issuedByLabel}",
  },
  "warn.bulkAdd.adminlog": {
    defaultContent: "{entriesList}\nПричина: {reason}\nАдминистратор: {moderatorMention}",
  },
  "warn.bulkRemove.adminlog": {
    defaultContent: "{entriesList}\nПричина: {reason}\nАдминистратор: {moderatorMention}",
  },
};

function resolveMessageTemplate(key, vars) {
  const entry = MESSAGE_TEMPLATE_REGISTRY[key];
  if (!entry) throw new Error(`Unknown message template key: ${key}`);
  return entry.defaultContent.replace(/\{(\w+)\}/g, (_, name) => (name in vars ? String(vars[name]) : ""));
}

function formatText(text, values) {
  return text.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}

module.exports = { formatText, resolveMessageTemplate };
