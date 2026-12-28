CREATE TABLE IF NOT EXISTS users (
 id BIGINT PRIMARY KEY AUTO_INCREMENT, email VARCHAR(254) NOT NULL UNIQUE,
 password VARCHAR(255) NOT NULL, verified TINYINT NOT NULL DEFAULT 0,
 player VARCHAR(32) UNIQUE, clan VARCHAR(32), INDEX linked_clans(verified,clan)
);
CREATE TABLE IF NOT EXISTS sessions (
 token CHAR(64) PRIMARY KEY, user BIGINT NOT NULL, expires BIGINT NOT NULL,
 FOREIGN KEY (user) REFERENCES users(id), INDEX (expires)
);
CREATE TABLE IF NOT EXISTS confirmations (
 token CHAR(64) PRIMARY KEY, user BIGINT NOT NULL, expires BIGINT NOT NULL,
 FOREIGN KEY (user) REFERENCES users(id), INDEX (expires)
);
CREATE TABLE IF NOT EXISTS password_resets (
 token CHAR(64) PRIMARY KEY, user BIGINT NOT NULL, expires BIGINT NOT NULL,
 FOREIGN KEY (user) REFERENCES users(id), INDEX (expires)
);
CREATE TABLE IF NOT EXISTS mail_limits (limit_key CHAR(64) PRIMARY KEY, sent BIGINT NOT NULL, INDEX (sent));
CREATE TABLE IF NOT EXISTS settings (clan VARCHAR(32) PRIMARY KEY,note TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reputation (
 clan VARCHAR(32) NOT NULL, tag VARCHAR(32) NOT NULL, joined BIGINT NOT NULL,
 present TINYINT NOT NULL, counter BIGINT, donated BIGINT NOT NULL, PRIMARY KEY(clan,tag)
);
CREATE TABLE IF NOT EXISTS prize_feeders (
 clan VARCHAR(32) PRIMARY KEY, tags TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS donation_seasons (
 clan VARCHAR(32) NOT NULL, season_start BIGINT NOT NULL, observed_at BIGINT NOT NULL,
 totals LONGTEXT NOT NULL, PRIMARY KEY(clan,season_start)
);
CREATE TABLE IF NOT EXISTS layouts (
 id BIGINT PRIMARY KEY AUTO_INCREMENT, clan VARCHAR(32) NOT NULL, th INT NOT NULL,
 kind VARCHAR(64) NOT NULL, title VARCHAR(100) NOT NULL, url VARCHAR(2048) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 created BIGINT NOT NULL, UNIQUE (clan,url)
);
CREATE TABLE IF NOT EXISTS prize_draws (
 id BIGINT PRIMARY KEY AUTO_INCREMENT,clan VARCHAR(32) NOT NULL,title VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL,
 minimum BIGINT NOT NULL, participants LONGTEXT NOT NULL, winner VARCHAR(32) NOT NULL,created BIGINT NOT NULL,
 delivered BIGINT,UNIQUE(clan,title)
);
CREATE TABLE IF NOT EXISTS villages (
 user BIGINT PRIMARY KEY, email_enabled TINYINT NOT NULL DEFAULT 0, summary LONGTEXT,
 FOREIGN KEY (user) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS village_alerts (
 id BIGINT PRIMARY KEY AUTO_INCREMENT, user BIGINT NOT NULL, kind VARCHAR(32) NOT NULL,
 name VARCHAR(255) NOT NULL,due BIGINT NOT NULL,source VARCHAR(32) NOT NULL,status VARCHAR(32) NOT NULL DEFAULT 'pending',
 attempts INT NOT NULL DEFAULT 0,retry BIGINT NOT NULL DEFAULT 0, FOREIGN KEY(user) REFERENCES users(id),INDEX village_due(status,due)
);
CREATE TABLE IF NOT EXISTS tracked_clans (
 clan_tag VARCHAR(32) PRIMARY KEY,created_at BIGINT NOT NULL,last_sync BIGINT,warnings LONGTEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history_log_sync (
 clan_tag VARCHAR(32) PRIMARY KEY,recent_entries LONGTEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history_wars (
 id BIGINT PRIMARY KEY AUTO_INCREMENT,clan_tag VARCHAR(32) NOT NULL,kind VARCHAR(16) NOT NULL,
 war_key VARCHAR(128) NOT NULL,war_tag VARCHAR(32),season VARCHAR(32),round_number INT,
 opponent_tag VARCHAR(32),opponent_name VARCHAR(255),state VARCHAR(32) NOT NULL,
 end_time VARCHAR(32) NOT NULL,start_time VARCHAR(32),team_size INT,attack_limit INT NOT NULL,
 outcome VARCHAR(32),coverage VARCHAR(32) NOT NULL,payload LONGTEXT NOT NULL,first_seen BIGINT NOT NULL,last_seen BIGINT NOT NULL,
 UNIQUE(clan_tag,kind,war_key),INDEX history_clan_date(clan_tag,end_time)
);
CREATE TABLE IF NOT EXISTS history_members (
 war_id BIGINT NOT NULL,tag VARCHAR(32) NOT NULL,name VARCHAR(255) NOT NULL,position INT,townhall INT,used INT NOT NULL,remaining INT NOT NULL,
 PRIMARY KEY(war_id,tag),INDEX history_member_tag(tag,war_id),FOREIGN KEY(war_id) REFERENCES history_wars(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS history_attacks (
 war_id BIGINT NOT NULL,attack_order INT NOT NULL,attacker_tag VARCHAR(32) NOT NULL,defender_tag VARCHAR(32),defender_name VARCHAR(255),
 stars INT NOT NULL,destruction DOUBLE NOT NULL,duration INT,PRIMARY KEY(war_id,attack_order),
 FOREIGN KEY(war_id) REFERENCES history_wars(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS reminder_settings (
 clan_tag VARCHAR(32) PRIMARY KEY, enabled TINYINT NOT NULL DEFAULT 1,last_checked BIGINT,last_error TEXT
);
CREATE TABLE IF NOT EXISTS reminder_templates (
 clan_tag VARCHAR(32) PRIMARY KEY, message_text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reminder_contacts (
 clan_tag VARCHAR(32) NOT NULL,member_tag VARCHAR(32) NOT NULL,phone VARCHAR(32) NOT NULL,updated_at BIGINT NOT NULL,
 PRIMARY KEY(clan_tag,member_tag)
);
CREATE TABLE IF NOT EXISTS protected_contacts (
 clan_tag VARCHAR(32) NOT NULL,member_tag VARCHAR(32) NOT NULL,phone VARCHAR(180) NOT NULL,updated_at BIGINT NOT NULL,
 PRIMARY KEY(clan_tag,member_tag)
);
CREATE TABLE IF NOT EXISTS war_reminders (
 id BIGINT PRIMARY KEY AUTO_INCREMENT,war_id BIGINT NOT NULL,clan_tag VARCHAR(32) NOT NULL,member_tag VARCHAR(32) NOT NULL,
 member_name VARCHAR(255) NOT NULL,clan_name VARCHAR(255) NOT NULL,end_time VARCHAR(32) NOT NULL,status VARCHAR(32) NOT NULL,
 created_at BIGINT NOT NULL,last_opened BIGINT,UNIQUE(war_id,member_tag),INDEX(clan_tag,status),
 FOREIGN KEY(war_id) REFERENCES history_wars(id)
);
CREATE TABLE IF NOT EXISTS discord_channels (
 clan_tag VARCHAR(32) PRIMARY KEY, webhook VARCHAR(300) NOT NULL, channel_id VARCHAR(20) NOT NULL,
 automatic TINYINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS protected_channels (
 clan_tag VARCHAR(32) PRIMARY KEY, webhook VARCHAR(600) NOT NULL, channel_id VARCHAR(20) NOT NULL,
 automatic TINYINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS discord_members (
 clan_tag VARCHAR(32) NOT NULL, member_tag VARCHAR(32) NOT NULL, discord_id VARCHAR(20) NOT NULL,
 PRIMARY KEY(clan_tag,member_tag)
);
CREATE TABLE IF NOT EXISTS discord_alerts (
 war_id BIGINT PRIMARY KEY, attempted_at BIGINT, sent_at BIGINT, automatic_used TINYINT NOT NULL DEFAULT 0,
 last_error VARCHAR(255), FOREIGN KEY(war_id) REFERENCES history_wars(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS usage_opens (
 day_id INT NOT NULL, country CHAR(2) NOT NULL, opens BIGINT NOT NULL,
 PRIMARY KEY(day_id,country)
);
CREATE TABLE IF NOT EXISTS usage_accounts (
 day_id INT NOT NULL, account_id BIGINT NOT NULL, country CHAR(2) NOT NULL,
 PRIMARY KEY(day_id,account_id), FOREIGN KEY(account_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS usage_clans (
 day_id INT NOT NULL, clan_tag VARCHAR(32) NOT NULL, PRIMARY KEY(day_id,clan_tag)
);
CREATE TABLE IF NOT EXISTS village_ranks (
 clan VARCHAR(32) NOT NULL, day_id INT NOT NULL, positions LONGTEXT NOT NULL, PRIMARY KEY(clan,day_id)
);
CREATE TABLE IF NOT EXISTS village_badges (
 clan VARCHAR(32) NOT NULL, tag VARCHAR(32) NOT NULL, streak INT NOT NULL, resisted INT NOT NULL,
 gifts INT NOT NULL, tenure INT NOT NULL, perfect INT NOT NULL, PRIMARY KEY(clan,tag)
);
CREATE TABLE IF NOT EXISTS village_scores (
 tag VARCHAR(32) PRIMARY KEY, best INT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
 item_id INT PRIMARY KEY, details TEXT NOT NULL, image MEDIUMBLOB NOT NULL, added_at BIGINT NOT NULL,
 INDEX collection_recent (added_at, item_id)
);
CREATE TABLE IF NOT EXISTS collection_base_metadata (
 id TINYINT PRIMARY KEY, details LONGTEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_sync (
 id TINYINT PRIMARY KEY, state VARCHAR(16) NOT NULL DEFAULT 'idle', started_at BIGINT,
 finished_at BIGINT, success_at BIGINT, next_at BIGINT NOT NULL DEFAULT 0,
 added INT NOT NULL DEFAULT 0, issues TEXT
);
CREATE TABLE IF NOT EXISTS security_key_check (
 id TINYINT PRIMARY KEY, probe VARCHAR(180) NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_mfa (
 user BIGINT PRIMARY KEY, secret VARCHAR(180) NOT NULL, last_step BIGINT NOT NULL, recovery TEXT NOT NULL,
 FOREIGN KEY (user) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS admin_challenges (
 token CHAR(64) PRIMARY KEY, user BIGINT NOT NULL, expires BIGINT NOT NULL, attempts INT NOT NULL DEFAULT 0,
 email_hash CHAR(64), pending_secret VARCHAR(180), recovery TEXT,
 INDEX(expires), FOREIGN KEY (user) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS admin_sessions (
 token CHAR(64) PRIMARY KEY, FOREIGN KEY (token) REFERENCES sessions(token) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS security_events (
 bucket BIGINT NOT NULL, event_type VARCHAR(40) NOT NULL, occurrences INT NOT NULL, last_at BIGINT NOT NULL,
 PRIMARY KEY(bucket,event_type)
);
CREATE TABLE IF NOT EXISTS dark_of_clans_migrations (
 migration_id VARCHAR(100) PRIMARY KEY, applied_at BIGINT NOT NULL, details TEXT NOT NULL
);
