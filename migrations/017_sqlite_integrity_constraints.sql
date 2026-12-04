UPDATE clan_memberships
SET left_at = (
    SELECT keep.joined_at
    FROM clan_memberships AS keep
    WHERE keep.clan_tag = clan_memberships.clan_tag
      AND keep.player_tag = clan_memberships.player_tag
      AND keep.left_at IS NULL
    ORDER BY keep.joined_at DESC, keep.id DESC
    LIMIT 1
)
WHERE left_at IS NULL
  AND id != (
      SELECT keep.id
      FROM clan_memberships AS keep
      WHERE keep.clan_tag = clan_memberships.clan_tag
        AND keep.player_tag = clan_memberships.player_tag
        AND keep.left_at IS NULL
      ORDER BY keep.joined_at DESC, keep.id DESC
      LIMIT 1
  );

DROP INDEX IF EXISTS idx_memberships_active;

CREATE UNIQUE INDEX idx_memberships_active
    ON clan_memberships (clan_tag, player_tag)
    WHERE left_at IS NULL;

INSERT OR IGNORE INTO clans (tag, name, tracking_enabled)
SELECT DISTINCT
    w.clan_tag,
    COALESCE(
        (
            SELECT NULLIF(TRIM(wc.clan_name), '')
            FROM war_clans AS wc
            WHERE wc.clan_tag = w.clan_tag
            ORDER BY wc.war_clan_id DESC
            LIMIT 1
        ),
        'Pending synchronization'
    ),
    0
FROM wars AS w
WHERE NOT EXISTS (
    SELECT 1
    FROM clans AS c
    WHERE c.tag = w.clan_tag
);

CREATE TABLE wars_new
(
    war_id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    war_uid                TEXT    NOT NULL UNIQUE,
    clan_tag               TEXT    NOT NULL,
    state                  TEXT    NOT NULL,
    war_type               TEXT    NOT NULL CHECK (war_type IN ('regular', 'cwl', 'friendly')),
    team_size              INTEGER NOT NULL,
    attacks_per_member     INTEGER NOT NULL DEFAULT 2,
    preparation_start_time INTEGER NOT NULL,
    start_time             INTEGER,
    end_time               INTEGER,
    season_id              INTEGER,
    round_number           INTEGER,
    created_at             INTEGER          DEFAULT (strftime('%s', 'now')),
    is_complete            INTEGER NOT NULL DEFAULT 0 CHECK (is_complete IN (0, 1)),
    last_observed_at       INTEGER,
    FOREIGN KEY (clan_tag) REFERENCES clans (tag) ON DELETE NO ACTION,
    FOREIGN KEY (season_id) REFERENCES cwl_seasons (cwl_season_id)
);

INSERT INTO wars_new (
    war_id,
    war_uid,
    clan_tag,
    state,
    war_type,
    team_size,
    attacks_per_member,
    preparation_start_time,
    start_time,
    end_time,
    season_id,
    round_number,
    created_at,
    is_complete,
    last_observed_at
)
SELECT war_id,
       war_uid,
       clan_tag,
       state,
       war_type,
       team_size,
       attacks_per_member,
       preparation_start_time,
       start_time,
       end_time,
       season_id,
       round_number,
       created_at,
       is_complete,
       last_observed_at
FROM wars;

DROP TABLE wars;

ALTER TABLE wars_new
    RENAME TO wars;

CREATE INDEX idx_wars_cwl_season_id ON wars (season_id);
CREATE INDEX idx_wars_start ON wars (start_time);
CREATE INDEX idx_wars_regular_history
    ON wars (clan_tag, war_type, preparation_start_time DESC);

CREATE TABLE player_raid_snapshots_new
(
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    raid_id       INTEGER NOT NULL,
    player_tag    TEXT    NOT NULL,
    attacks_count INTEGER DEFAULT 0,
    bonus_attacks INTEGER DEFAULT 0,
    total_loot    INTEGER DEFAULT 0,
    created_at    INTEGER DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (raid_id) REFERENCES clan_raids (id) ON DELETE CASCADE,
    FOREIGN KEY (player_tag) REFERENCES players (tag) ON DELETE NO ACTION,
    UNIQUE (raid_id, player_tag)
);

INSERT INTO player_raid_snapshots_new (
    id,
    raid_id,
    player_tag,
    attacks_count,
    bonus_attacks,
    total_loot,
    created_at
)
SELECT id,
       raid_id,
       player_tag,
       attacks_count,
       bonus_attacks,
       total_loot,
       created_at
FROM player_raid_snapshots;

DROP TABLE player_raid_snapshots;

ALTER TABLE player_raid_snapshots_new
    RENAME TO player_raid_snapshots;

CREATE INDEX idx_player_raid_snapshots_player_tag
    ON player_raid_snapshots (player_tag);
