-- PostgreSQL schema for main-bot, in its current shape. The bot applies it
-- on every start (storage.js); every statement is IF NOT EXISTS, so an
-- existing database is left as it is.
--
-- CREATE TABLE IF NOT EXISTS never changes a table that's already there: a
-- new column goes into its CREATE TABLE below AND, at the end of this file,
-- into an ALTER TABLE ... ADD COLUMN IF NOT EXISTS, so existing databases
-- get it too.
--
-- Multi-tenant: every table below (except the cross-guild `users` identity
-- cache) carries guild_id and is indexed on it, so a lookup for one guild
-- never scans another guild's rows.

CREATE TABLE IF NOT EXISTS guilds (
  id                TEXT PRIMARY KEY, -- Discord guild id
  name              TEXT NOT NULL,
  icon              TEXT,
  owner_discord_id  TEXT,
  installed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cross-guild identity cache - a Discord user's username and DM preference
-- don't vary per guild. Per-guild state (rank, warnings) lives in
-- guild_members instead.
CREATE TABLE IF NOT EXISTS users (
  discord_id       TEXT PRIMARY KEY,
  username         TEXT,
  dm_notifications BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS guild_members (
  guild_id         TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  discord_id       TEXT NOT NULL,
  current_rank     INTEGER,
  active_warnings  INTEGER NOT NULL DEFAULT 0,
  total_warnings   INTEGER NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, discord_id)
);
CREATE INDEX IF NOT EXISTS guild_members_guild_id_idx ON guild_members (guild_id);

CREATE TABLE IF NOT EXISTS user_logs (
  id                BIGSERIAL PRIMARY KEY,
  guild_id          TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  log_type          TEXT NOT NULL, -- 'rank' | 'warn' | 'ban_added' | 'ban_removed' | 'config'
  user_id           TEXT NOT NULL,
  old_rank          INTEGER,
  new_rank          INTEGER,
  administrator_id  TEXT,
  reason            TEXT,
  warn_action       TEXT,          -- 'issued' | 'removed'
  warning_reason    TEXT,
  old_value         TEXT,          -- 'config' rows: before, as plain text
  new_value         TEXT,          -- 'config' rows: after, as plain text
  is_active         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_logs_guild_id_idx ON user_logs (guild_id);
CREATE INDEX IF NOT EXISTS user_logs_user_id_idx ON user_logs (user_id);
CREATE INDEX IF NOT EXISTS user_logs_log_type_idx ON user_logs (log_type);
CREATE INDEX IF NOT EXISTS user_logs_guild_created_idx ON user_logs (guild_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS tickets (
  id                        BIGSERIAL PRIMARY KEY,
  guild_id                  TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  category                  TEXT NOT NULL, -- 'application' | 'support'
  ticket_key                TEXT NOT NULL,
  uid                       TEXT,
  user_id                   TEXT NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'new',
  request_type              TEXT,
  department_name           TEXT,
  ic_name                   TEXT,
  character_level           TEXT,
  character_static_id       TEXT,
  ooc_age                   TEXT,
  details                   TEXT,
  characters_link           TEXT,
  -- [{"label", "value"}] - set instead of ooc_age/details/characters_link
  -- when the department that was applied to has its own custom questions.
  custom_answers            JSONB NOT NULL DEFAULT '[]'::jsonb,
  decided_by                TEXT,
  decision_reason           TEXT,
  channel_id                TEXT,
  message_id                TEXT,
  announcement_channel_id   TEXT,
  announcement_message_id   TEXT,
  -- Multi-server families: the RP server an application was for (its id,
  -- and its name then).
  rp_server_id              TEXT,
  rp_server_label           TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ,
  closed_at                 TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tickets_guild_id_idx ON tickets (guild_id);
CREATE INDEX IF NOT EXISTS tickets_category_idx ON tickets (category);
CREATE INDEX IF NOT EXISTS tickets_user_id_idx ON tickets (user_id);

CREATE TABLE IF NOT EXISTS afk_sessions (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  reason      TEXT,
  started_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS afk_sessions_expires_at_idx ON afk_sessions (expires_at);

CREATE TABLE IF NOT EXISTS guild_security_settings (
  guild_id                            TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  moderator_role_ids                  TEXT[] NOT NULL DEFAULT '{}',
  ignore_command_cooldown_for_mods    BOOLEAN NOT NULL DEFAULT FALSE,
  allow_higher_mods_to_moderate_lower BOOLEAN NOT NULL DEFAULT FALSE,
  filter_links                        BOOLEAN NOT NULL DEFAULT FALSE,
  filter_invites                      BOOLEAN NOT NULL DEFAULT TRUE,
  filter_scam_links                   BOOLEAN NOT NULL DEFAULT TRUE,
  filter_bad_words                    BOOLEAN NOT NULL DEFAULT FALSE,
  filter_caps_lock                    BOOLEAN NOT NULL DEFAULT FALSE,
  filter_mention_spam                 BOOLEAN NOT NULL DEFAULT FALSE,
  mute_mode                           TEXT NOT NULL DEFAULT 'timeout', -- 'role' | 'timeout' | 'both'
  mute_role_id                        TEXT,
  mute_blocks_reactions               BOOLEAN NOT NULL DEFAULT FALSE,
  ban_mode                            TEXT NOT NULL DEFAULT 'ban', -- 'ban' | 'role'
  ban_role_id                         TEXT,
  ban_delete_messages                 BOOLEAN NOT NULL DEFAULT FALSE, -- real bans also delete the last 24h of messages
  trusted_admin_role_ids              TEXT[] NOT NULL DEFAULT '{}', -- who besides the owner may manage the server
  updated_at                          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bot-operational per-guild config - which channel is which panel, which
-- roles mean what. Edited from the Reevun dashboard, one row per guild.
CREATE TABLE IF NOT EXISTS guild_config (
  guild_id                      TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  leadership_role_ids           TEXT[] NOT NULL DEFAULT '{}',
  -- {"<rank>": {"roleIds": [...], "label": "...", "nicknamePrefix": "..."}} -
  -- arbitrary rank count and labels, not a fixed 1-7 ladder.
  rank_role_ids                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  warn_role_ids                 JSONB NOT NULL DEFAULT '{}'::jsonb, -- {"1": "roleId", "2": "roleId"}
  verified_member_role_id       TEXT,
  log_channel_id                TEXT,
  applications_channel_id       TEXT,
  application_panel_channel_id  TEXT,
  support_panel_channel_id      TEXT,
  admin_panel_channel_id        TEXT,
  -- Mirrors the dashboard's "departments" module toggle - distinguishes
  -- "no departments configured yet" (falls back to the generic apply
  -- button) from "departments exist but explicitly disabled" (same
  -- fallback, different reason). Defaults true like every module.
  departments_enabled           BOOLEAN NOT NULL DEFAULT TRUE,
  -- What happens on a member's 3rd active warn: 'stripRoles' (default,
  -- historical behavior) | 'kick' | 'ban' | 'assignRole' (uses
  -- warn_punishment_role_id instead of touching their other roles).
  warn_punishment_mode          TEXT NOT NULL DEFAULT 'stripRoles',
  warn_punishment_role_id       TEXT,
  -- Roles auto-assigned to a member on join (see always_assign_default_roles
  -- below for whether a detected rejoin also gets them).
  default_role_ids              TEXT[] NOT NULL DEFAULT '{}',
  always_assign_default_roles   BOOLEAN NOT NULL DEFAULT FALSE,
  restore_nickname_on_rejoin    BOOLEAN NOT NULL DEFAULT FALSE,
  restore_old_roles_on_rejoin   BOOLEAN NOT NULL DEFAULT FALSE,
  -- Only roles in this set are eligible to be restored on rejoin, even if
  -- the departed member had others - scopes what the site owner is willing
  -- to hand back automatically vs. what should require a human look.
  restorable_role_ids           TEXT[] NOT NULL DEFAULT '{}',
  -- Roles never captured in a leave-snapshot at all, e.g. temporary/punitive
  -- roles that should never silently come back on rejoin.
  exempt_role_ids               TEXT[] NOT NULL DEFAULT '{}',
  -- Immune to warns, mutes and auto-moderation kicks/bans from anyone but
  -- the server owner.
  protected_role_ids            TEXT[] NOT NULL DEFAULT '{}',
  -- Hand a rejoining member back the active warnings / mute role they left
  -- with (kept in guild_departed_members), so leaving isn't a way out.
  restore_warnings_on_rejoin    BOOLEAN NOT NULL DEFAULT FALSE,
  restore_mute_on_rejoin        BOOLEAN NOT NULL DEFAULT FALSE,
  enable_slash_commands         BOOLEAN NOT NULL DEFAULT TRUE,
  enable_text_commands          BOOLEAN NOT NULL DEFAULT TRUE, -- unused: the bot has no text commands
  -- Post every slash command used on the server to the log channel.
  log_command_usage             BOOLEAN NOT NULL DEFAULT FALSE,
  -- Accent color for the bot's own "system" embeds/containers (applications,
  -- panels, notices) - hex string like '#79040C'. Not the status colors
  -- (success/error/warning), those stay fixed.
  system_message_color          TEXT NOT NULL DEFAULT '#79040C',
  standard_questions            JSONB NOT NULL DEFAULT '[]'::jsonb,
  character_question            JSONB,
  support_types                 JSONB,
  interface_language            TEXT NOT NULL DEFAULT 'ru',
  recruitment_open              BOOLEAN NOT NULL DEFAULT TRUE,
  -- Custom display name for the family/server, shown in bot-generated
  -- embeds (e.g. the application panel title) instead of the raw Discord
  -- guild name - NULL falls back to the guild's real Discord name.
  family_name                   TEXT,
  -- Resolved by the dashboard's Settings page from its own project/server
  -- pick (e.g. "SERVER / PROJECT") - the bot has no server name list of
  -- its own, so it just displays this verbatim in the application panel.
  rp_server_label               TEXT,
  -- Multi-server: a family recruiting for several RP projects/servers at
  -- once. The applicant picks one; accepting gives that server's roles.
  multi_server                  BOOLEAN NOT NULL DEFAULT FALSE,
  rp_servers                    JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Join criteria shown to applicants - informational only, never enforced.
  join_criteria_age_min         INTEGER,
  join_criteria_age_max         INTEGER,
  join_criteria_review_time     TEXT,
  join_criteria_notes           TEXT,
  notify_rejoin_with_warnings   BOOLEAN NOT NULL DEFAULT FALSE, -- unused: superseded by restore_warnings_on_rejoin
  -- {"warnings": false, "tickets": false, "afk": false} -
  -- a key absent or true means enabled (matches the dashboard's own "no row
  -- = enabled" convention). Checked by the bot itself before accepting the
  -- matching interactions, not just hidden dashboard-side.
  module_states                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Free-text lines: what a member can do to get a warn removed. Shown in
  -- the admin panel and the personal cabinet's "Варны" button.
  warn_removal_conditions       JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Rank-up conditions, shown when closing a rank-change request.
  rank_up_conditions            JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Recruiting: the role that reviews applications to join (only those, and
  -- it's pinged on new ones), days before a rejected applicant may apply
  -- again.
  recruiter_role_id             TEXT,
  application_retry_days        INTEGER NOT NULL DEFAULT 10,
  -- The same wait in minutes, when set from the dashboard in any unit
  -- (minutes to months); NULL falls back to application_retry_days.
  application_retry_minutes     INTEGER,
  -- Standard reasons a reviewer picks from when rejecting an application
  -- (dashboard: Recruiting). Empty means a free-text reason, as before.
  reject_reasons                JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The longest AFK a member may set in the AFK panel, in hours.
  afk_max_hours                 INTEGER NOT NULL DEFAULT 4,
  -- Set once the first-run setup (/setup or the dashboard wizard) finishes;
  -- /setup only works while this is false.
  setup_completed               BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per departed member with something worth restoring if they rejoin
-- (nickname and/or exempt_role_ids-excluded roles they held at the time).
-- Cleared once consumed by a rejoin, so this never grows unbounded from
-- members who left for good.
CREATE TABLE IF NOT EXISTS guild_departed_members (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  discord_id  TEXT NOT NULL,
  nickname    TEXT,
  role_ids    TEXT[] NOT NULL DEFAULT '{}',
  warnings    JSONB,                           -- {active, history} at leave time
  muted       BOOLEAN NOT NULL DEFAULT FALSE,  -- held the mute role at leave time
  left_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, discord_id)
);

-- When each role-based mute ends; the bot lifts the mute role then.
CREATE TABLE IF NOT EXISTS guild_mutes (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  discord_id  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (guild_id, discord_id)
);

CREATE TABLE IF NOT EXISTS guild_departments (
  id                  BIGSERIAL PRIMARY KEY,
  guild_id            TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  member_discord_ids  TEXT[] NOT NULL DEFAULT '{}',
  -- Whether this department is currently accepting applications - the
  -- application panel lists only open departments, and shows a single
  -- generic "apply to the family" button instead when a guild has none.
  recruitment_open    BOOLEAN NOT NULL DEFAULT TRUE,
  -- Custom application-form questions for this department, up to 4 (a 5th
  -- modal field is always the fixed IC-name/level/Static-ID one - see
  -- buildApplicationModal). [{"id", "label", "style": "short"|"paragraph",
  -- "required"}]. Empty means "use the default question set".
  questions           JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Multi-server families: the RP server this department recruits for.
  rp_server_id        TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guild_departments_guild_id_idx ON guild_departments (guild_id);

-- Per-guild overrides for the bot's Discord message wording (see
-- src/message-templates.js) - one row per key a family has actually
-- customized, everything else falls back to the registry default.
CREATE TABLE IF NOT EXISTS guild_message_templates (
  guild_id      TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  template_key  TEXT NOT NULL,
  content       TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, template_key)
);
CREATE INDEX IF NOT EXISTS guild_message_templates_guild_id_idx ON guild_message_templates (guild_id);

-- Per-filter advanced automod settings - one row per (guild, filter type)
-- that only exists once someone actually saves that filter's settings; a
-- filter with no row here just runs with defaults.
CREATE TABLE IF NOT EXISTS automod_filter_config (
  guild_id                TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  filter_type             TEXT NOT NULL, -- e.g. "filterLinks"
  delete_message          BOOLEAN NOT NULL DEFAULT TRUE,
  punishment               TEXT NOT NULL DEFAULT 'none', -- 'none' | 'warn' | 'mute' | 'kick' | 'ban'
  strategy                 TEXT NOT NULL DEFAULT 'blocklist', -- 'blocklist' | 'allowlist'
  list                     TEXT[] NOT NULL DEFAULT '{}',
  notify_user              BOOLEAN NOT NULL DEFAULT FALSE,
  ignore_admins_and_mods   BOOLEAN NOT NULL DEFAULT FALSE,
  ignore_slash_commands    BOOLEAN NOT NULL DEFAULT FALSE, -- unused: automod never sees slash commands
  target_role_ids          TEXT[] NOT NULL DEFAULT '{}',
  ignored_role_ids         TEXT[] NOT NULL DEFAULT '{}',
  target_channel_ids       TEXT[] NOT NULL DEFAULT '{}',
  ignored_channel_ids      TEXT[] NOT NULL DEFAULT '{}',
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, filter_type)
);

-- Only Russian and English are left: a server still on one of the removed
-- languages (German, Spanish, Turkish, Chinese) gets English.
UPDATE guild_config SET interface_language = 'en' WHERE interface_language NOT IN ('ru', 'en');

ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS reject_reasons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS application_retry_minutes INTEGER;

-- Channels of the split member area: the requests panel stays in
-- support_panel_channel_id; the AFK panel has a channel of its own; each
-- accepted member gets a personal channel in cabinet_category_id; events
-- are announced in gathering_channel_id; "Вызвать на обзвон" points at
-- interview_voice_channel_id.
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS afk_panel_channel_id TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS cabinet_category_id TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS gathering_channel_id TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS interview_voice_channel_id TEXT;

-- One personal channel per accepted member, named "<ic name>-<static>".
CREATE TABLE IF NOT EXISTS member_cabinets (
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  discord_id  TEXT NOT NULL,
  channel_id  TEXT NOT NULL,
  ic_name     TEXT,
  static_id   TEXT,
  profile_message_id TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, discord_id)
);
CREATE INDEX IF NOT EXISTS member_cabinets_channel_idx ON member_cabinets (channel_id);

-- The "you got a warn" message in a member's cabinet, one per active warn
-- (matched to the warn by its issued_at). Deleted with its thread when the
-- warn is removed.
CREATE TABLE IF NOT EXISTS warn_notices (
  guild_id          TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  discord_id        TEXT NOT NULL,
  issued_at         TEXT NOT NULL,
  channel_id        TEXT NOT NULL,
  message_id        TEXT NOT NULL,
  thread_id         TEXT,
  reason            TEXT,
  removal_condition TEXT,
  issued_by         TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, message_id)
);
CREATE INDEX IF NOT EXISTS warn_notices_member_idx ON warn_notices (guild_id, discord_id);

-- Events ("сборы"): created on the dashboard, announced in the gathering
-- channel, attendance marked when the event is finished.
CREATE TABLE IF NOT EXISTS guild_events (
  id          BIGSERIAL PRIMARY KEY,
  guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  kind        TEXT,
  title       TEXT NOT NULL,
  description TEXT,
  starts_at   TIMESTAMPTZ,
  slot_limit  INTEGER,
  created_by  TEXT,
  channel_id  TEXT,
  message_id  TEXT,
  status      TEXT NOT NULL DEFAULT 'open', -- 'open' | 'closed' | 'cancelled'
  closed_by   TEXT,
  closed_at   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guild_events_guild_idx ON guild_events (guild_id, created_at DESC);

CREATE TABLE IF NOT EXISTS guild_event_participants (
  event_id    BIGINT NOT NULL REFERENCES guild_events(id) ON DELETE CASCADE,
  discord_id  TEXT NOT NULL,
  status      TEXT NOT NULL, -- 'joined' | 'left' (joined, then withdrew) | 'declined' | 'walkin' (came without signing up)
  reason      TEXT,
  joined_at   TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  attended    BOOLEAN,
  PRIMARY KEY (event_id, discord_id)
);

-- 1: profile posted as a pinned card; 2: read-only channel, profile behind
-- a button on the welcome message (whose id is in profile_message_id).
ALTER TABLE member_cabinets ADD COLUMN IF NOT EXISTS layout INTEGER NOT NULL DEFAULT 1;

-- Event defaults (dashboard: Events → settings): ping a role instead of
-- @everyone, remind those signed up N minutes before the start, whether
-- "Not going" needs a reason, close an event N hours after its start, and
-- the format / slot limit the create form starts with.
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_ping_role_id TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_reminder_minutes INTEGER NOT NULL DEFAULT 15;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_decline_reason_required BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_auto_close_hours INTEGER;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_default_kind TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_default_slot_limit INTEGER;
ALTER TABLE guild_events ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;

-- Events by category (competitive / RP) for the summary; how many times the
-- announcement pings (4 by default).
ALTER TABLE guild_events ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS event_ping_count INTEGER NOT NULL DEFAULT 4;

-- More categories for personal cabinets (Discord: 50 channels a category).
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS cabinet_extra_category_ids TEXT[] NOT NULL DEFAULT '{}';

-- What each Discord admin role may do through the bot (Security → Discord):
-- {"<roleId>": ["warns.manage", ...]}; a role with no entry may do everything.
ALTER TABLE guild_security_settings ADD COLUMN IF NOT EXISTS role_permissions JSONB NOT NULL DEFAULT '{}'::jsonb;
