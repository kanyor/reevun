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
  log_type          TEXT NOT NULL, -- 'rank' | 'warn'
  user_id           TEXT NOT NULL,
  old_rank          INTEGER,
  new_rank          INTEGER,
  administrator_id  TEXT,
  reason            TEXT,
  warn_action       TEXT,          -- 'issued' | 'removed'
  warning_reason    TEXT,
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

-- Bot-operational per-guild config - which channel is which panel, which
-- roles mean what. One row per guild.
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
  -- What happens on a member's 3rd active warn: 'stripRoles' (default,
  -- historical behavior) | 'kick' | 'none' | 'assignRole' (uses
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
  -- Only the server owner can warn members holding these roles.
  protected_role_ids            TEXT[] NOT NULL DEFAULT '{}',
  -- Hand a rejoining member back the active warnings they left
  -- with (kept in guild_departed_members), so leaving isn't a way out.
  restore_warnings_on_rejoin    BOOLEAN NOT NULL DEFAULT FALSE,
  -- Post every slash command used on the server to the log channel.
  log_command_usage             BOOLEAN NOT NULL DEFAULT FALSE,
  -- Accent color for the bot's own "system" embeds/containers (applications,
  -- panels, notices) - hex string like '#79040C'. Not the status colors
  -- (success/error/warning), those stay fixed.
  system_message_color          TEXT NOT NULL DEFAULT '#79040C',
  standard_questions            JSONB NOT NULL DEFAULT '[]'::jsonb,
  character_question            JSONB,
  support_types                 JSONB,
  recruitment_open              BOOLEAN NOT NULL DEFAULT TRUE,
  -- Custom display name for the family/server, shown in bot-generated
  -- embeds (e.g. the application panel title) instead of the raw Discord
  -- guild name - NULL falls back to the guild's real Discord name.
  family_name                   TEXT,
  -- Multi-server: a family recruiting for several RP projects/servers at
  -- once. The applicant picks one; accepting gives that server's roles.
  multi_server                  BOOLEAN NOT NULL DEFAULT FALSE,
  rp_servers                    JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Join criteria shown to applicants - informational only, never enforced.
  join_criteria_age_min         INTEGER,
  join_criteria_age_max         INTEGER,
  join_criteria_review_time     TEXT,
  join_criteria_notes           TEXT,
  -- {"warnings": false, "tickets": false, "afk": false} -
  -- Missing keys and true values leave the corresponding module enabled.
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
  -- NULL falls back to application_retry_days.
  application_retry_minutes     INTEGER,
  -- Standard reasons a reviewer picks from when rejecting an application
  -- Empty means the reviewer enters a reason.
  reject_reasons                JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The longest AFK a member may set in the AFK panel, in hours.
  afk_max_hours                 INTEGER NOT NULL DEFAULT 4,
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
  left_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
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

ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS reject_reasons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS application_retry_minutes INTEGER;

-- Channels of the split member area: the requests panel stays in
-- support_panel_channel_id; the AFK panel has a channel of its own; each
-- accepted member gets a personal channel in cabinet_category_id.
-- The interview button points at interview_voice_channel_id.
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS afk_panel_channel_id TEXT;
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS cabinet_category_id TEXT;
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

-- 1: profile posted as a pinned card; 2: read-only channel, profile behind
-- a button on the welcome message (whose id is in profile_message_id).
ALTER TABLE member_cabinets ADD COLUMN IF NOT EXISTS layout INTEGER NOT NULL DEFAULT 1;

-- More categories for personal cabinets (Discord: 50 channels a category).
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS cabinet_extra_category_ids TEXT[] NOT NULL DEFAULT '{}';

-- Preserve restrictions on existing leadership roles when upgrading.
ALTER TABLE guild_config ADD COLUMN IF NOT EXISTS leadership_role_permissions JSONB;
DO $$
BEGIN
  IF to_regclass('guild_security_settings') IS NOT NULL THEN
    UPDATE guild_config AS config
    SET leadership_role_permissions = COALESCE(to_jsonb(legacy)->'role_permissions', '{}'::jsonb)
    FROM guild_security_settings AS legacy
    WHERE config.guild_id = legacy.guild_id AND config.leadership_role_permissions IS NULL;
  END IF;
END $$;
UPDATE guild_config SET leadership_role_permissions = '{}'::jsonb WHERE leadership_role_permissions IS NULL;
ALTER TABLE guild_config ALTER COLUMN leadership_role_permissions SET DEFAULT '{}'::jsonb;

-- Existing servers that chose a ban skip the third-warning action.
UPDATE guild_config SET warn_punishment_mode = 'none' WHERE warn_punishment_mode = 'ban';
