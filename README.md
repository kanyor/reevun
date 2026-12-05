<img src="./logo.png" width="88" alt="Логотип Reevun">

# Reevun

Открытый Discord-бот для GTA RP-семей. Настраивай набор, обращения, ранги, предупреждения и AFK прямо в Discord.

## Установка

<p class="deploy-buttons">
  <a href="https://render.com/deploy?repo=https://github.com/kanyor/reevun"><img src="https://render.com/images/deploy-to-render-button.svg" height="28" alt="Deploy to Render"></a>
  <a href="#настройка-на-northflank"><img src="https://img.shields.io/badge/Northflank-Setup-6345E9?style=for-the-badge" height="28" alt="Northflank Setup"></a>
  <a href="https://railway.com/deploy/reevun"><img src="https://railway.com/button.svg" height="28" alt="Deploy on Railway"></a>
  <a href="https://cloud.digitalocean.com/apps/new?repo=https://github.com/kanyor/reevun/tree/main"><img src="https://www.deploytodo.com/do-btn-blue.svg" height="28" alt="Deploy to DigitalOcean"></a>
  <a href="https://www.heroku.com/deploy?template=https://github.com/kanyor/reevun"><img src="https://www.herokucdn.com/deploy/button.svg" height="28" alt="Deploy to Heroku"></a>
  <a href="https://app.koyeb.com/deploy?type=git&amp;repository=github.com/kanyor/reevun&amp;branch=main&amp;builder=buildpack&amp;name=reevun&amp;service_type=worker&amp;run_command=npm%20start"><img src="https://www.koyeb.com/static/images/deploy/button.svg" height="28" alt="Deploy to Koyeb"></a>
</p>

### 1. Создай приложение Discord

1. Открой [Discord Developer Portal](https://discord.com/developers/applications), нажми **New Application** и задай имя.
2. В **General Information** скопируй **Application ID**. Он понадобится для `DISCORD_CLIENT_ID`.
3. Во вкладке **Bot** получи токен через **Reset Token**. Это значение для `DISCORD_TOKEN`. Сохрани его у себя.
4. Там же в **Privileged Gateway Intents** включи **Server Members Intent**. Reevun использует его для отслеживания участников и их ролей.
5. В разделе **Installation** включи **Guild Install**. В настройках этой установки выбери scopes `bot` и `applications.commands`. Открой ссылку установки и выбери свой Discord-сервер.

### 2. Запусти бота

**Railway.** Нажми **Deploy on Railway** вверху. Шаблон создаст сервис бота и PostgreSQL. Введи `DISCORD_TOKEN` и `DISCORD_CLIENT_ID` своего приложения. Адрес базы подставит хостинг.

**Render.** Нажми **Deploy to Render**, подключи репозиторий и введи `DISCORD_TOKEN` и `DISCORD_CLIENT_ID`. Из файла `render.yaml` Render создаст платный процесс бота и PostgreSQL.

**Koyeb.** Нажми **Deploy to Koyeb**. Кнопка открывает настройку фонового сервиса Node.js. Выбери тариф для этого сервиса, подключи свою PostgreSQL и добавь `DISCORD_TOKEN`, `DISCORD_CLIENT_ID` и `DATABASE_URL` в переменные окружения.

**DigitalOcean.** Нажми **Deploy to DigitalOcean** и введи `DISCORD_TOKEN` и `DISCORD_CLIENT_ID`. App Platform создаст платный сервис бота и PostgreSQL Dev Database.

**Heroku.** Нажми **Deploy to Heroku** и введи `DISCORD_TOKEN` и `DISCORD_CLIENT_ID`. Heroku создаст платный фоновый процесс и подключит PostgreSQL.

**Свой ПК, VPS или другой хостинг.** Понадобятся Node.js 24 и PostgreSQL. Скачай репозиторий:

```bash
git clone https://github.com/kanyor/reevun.git
cd reevun
```

Создай файл `.env` в корне проекта или задай те же переменные в панели хостинга:

```dotenv
DISCORD_TOKEN=your-discord-bot-token
DISCORD_CLIENT_ID=your-discord-application-id
DATABASE_URL=postgresql://reevun:replace-me@127.0.0.1:5432/reevun
```

| Environment variable | Description |
|---|---|
| `DISCORD_TOKEN` | Bot token from the Bot tab of your application in the Discord Developer Portal. Keep this value secret. |
| `DISCORD_CLIENT_ID` | Application ID from General Information in the Discord Developer Portal. Reevun uses it to register slash commands. |
| `DATABASE_URL` | PostgreSQL connection string for the bot database. |
| `PORT` | Optional port for the readiness endpoint. Defaults to `8080`. |

Для примера выше нужна локальная база `reevun`. Если PostgreSQL уже установлен, создай пользователя и базу через `psql` с правами администратора. Замени `replace-me` на свой пароль:

```sql
CREATE ROLE reevun LOGIN PASSWORD 'replace-me';
CREATE DATABASE reevun OWNER reevun;
```

Для облачной базы используй выданный провайдером URL. Если вводишь пароль в URL вручную, закодируй специальные символы. Токен и пароль храни в `.env` или переменных хостинга.

```bash
npm ci
npm start
```

При первом запуске бот создаст таблицы и зарегистрирует команды Discord. На хостинге выбери постоянно запущенный сервис Node.js. Для ручной установки на Railway выбери сборщик **Railpack** и команду запуска `npm start`. Старт и зависимости определяются через `package.json`.

#### Настройка на Northflank

1. Открой [панель Northflank](https://app.northflank.com/), создай проект и выбери **Create service → Combined service**. Подключи репозиторий `kanyor/reevun` и ветку `main`.
2. В настройках сборки выбери **Buildpacks** с Node.js 24. В **Custom command** укажи `npm start`.
3. Добавь PostgreSQL в проект или подключи свою базу. В переменных сервиса задай `DISCORD_TOKEN`, `DISCORD_CLIENT_ID` и `DATABASE_URL`, затем запусти сервис.

### 3. Настрой свой сервер

1. Выполни `/ping`. Затем открой `/settings` от имени владельца сервера или пользователя с правом Discord **Administrator**.
2. В **Панели и каналы** выбери, где будут заявки, обращения, AFK и журнал. Там же задаются категории кабинетов и голосовой канал обзвона.
3. В **Набор и анкеты** выбери роль принятого участника и настрой вопросы анкеты. В **Роли и ранги** задай ступени рангов. Списки ролей и каналов открываются прямо в Discord.
4. Проверь панели на тестовой заявке. Для ручного создания кабинета выбери **Личные кабинеты**, затем нужного участника.

### Права бота на сервере

| Что будет делать бот | Права Discord |
|---|---|
| Публиковать панели и отвечать | View Channels, Send Messages, Read Message History, Embed Links, Attach Files, Add Reactions |
| Открывать и закрывать ветки заявок и обращений | Create Private Threads, Send Messages in Threads, Manage Threads |
| Создавать личные кабинеты и настраивать доступ к ним | Manage Channels, Manage Roles, Create Public Threads, Manage Messages |
| Выдавать роли и менять ранги | Manage Roles. Роль бота должна стоять выше ролей, которыми он управляет. |
| Перемещать участников командой `/move` | Move Members и Connect в нужных голосовых каналах |
| Исключать участника за третий варн, если выбран такой режим | Kick Members |

Проверь также разрешения в конкретных каналах и категориях. Если используешь восстановление никнеймов при возвращении участника, добавь **Manage Nicknames**.

## Что умеет Reevun

| Функция | Как работает |
|---|---|
| Набор и отделы | Публичная панель набора, отдельные анкеты для составов, приватные ветки для проверки, вызов на обзвон, принятие и отклонение с причиной. |
| Обращения | Приватные ветки и настраиваемые формы. Есть готовые сценарии для отпуска, премии, предложений, изменения ранга и снятия варна. При рассмотрении можно применить действие прямо из ветки. |
| Роли и ранги | Выдача роли после принятия, повышение и понижение, журнал смены рангов и настройка ролей при вступлении. |
| Предупреждения | Активные варны в профиле, роли предупреждений и снятие через обращение или личный кабинет. |
| Личные кабинеты | Закрытые каналы с профилем и ветками. Бот может открыть кабинет при принятии заявки, а администрация управляет им через `/settings`. |
| AFK | Причина и срок отсутствия, список участников в AFK и автоматическое завершение по таймеру. |
| Журнал и голосовые каналы | Записи о действиях бота в выбранном канале и перенос участников между голосовыми каналами. |

### Слэш-команды

| Команда | Действие |
|---|---|
| `/settings` | Меню для настройки модулей, панелей, ролей, анкет, отделов и кабинетов. |
| `/recruitment` | Открыть или закрыть набор. |
| `/rank` | Повысить или понизить участника с указанием причины. |
| `/profile` | Посмотреть профиль и историю. |
| `/afk` | Уйти в AFK или вернуться. |
| `/move` | Перенести участников между голосовыми каналами. |
| `/ping` | Проверить связь и задержку. |

## Если что-то не работает

| Симптом | Что проверить |
|---|---|
| Ошибка про отсутствующую переменную или подключение к Postgres | Проверь `DATABASE_URL`, доступность базы из среды запуска и права пользователя на создание схемы. |
| Discord отклоняет подключение с ошибкой про intents | Включи **Server Members Intent** у приложения в Developer Portal. |
| Бот онлайн, но команды не появились | Сверь токен с `DISCORD_CLIENT_ID`, проверь серверную установку со scope `applications.commands` и посмотри лог регистрации. |
| Команда `/settings` скрыта | Запусти её от владельца сервера или участника с правом **Administrator**. |
| Бот не публикует панели, не создаёт ветки или не выдаёт роли | Сверь ID в настройках, разрешения в канале и положение роли бота относительно управляемых ролей. |

Для проверки готовности открой `http://localhost:8080/` на машине с запущенным ботом. Готовый бот отвечает `200 OK`.

## Файлы проекта

- [src/index.js](src/index.js) — запуск, обработчики Discord, набор, обращения, ранги, варны и AFK.
- [src/register-commands.js](src/register-commands.js) — описание и регистрация слэш-команд.
- [src/discord-settings.js](src/discord-settings.js) — меню `/settings`, поля и формы редактирования.
- [src/discord-permissions.js](src/discord-permissions.js) — проверки прав на действия бота.
- [src/guild-settings.js](src/guild-settings.js) — проверка и сохранение настроек из Discord.
- [src/storage.js](src/storage.js) и [sql/schema.sql](sql/schema.sql) — работа с PostgreSQL и схема базы.
- [src/features.js](src/features.js) — кабинеты участников, уведомления о варнах и вызовы на собеседование.
- [src/message-templates.js](src/message-templates.js) — тексты уведомлений и подстановка значений.

О проблемах безопасности можно сообщить приватно. [Правила подачи отчёта](SECURITY.md)

## Лицензия

© 2026 NIKITA BRONISHTOV

Reevun распространяется по лицензии [MIT](LICENSE). При публикации или передаче копий проекта либо существенных частей его кода обязательно сохраняйте уведомление об авторских правах и текст лицензии. Это условие распространяется и на изменённые копии.
