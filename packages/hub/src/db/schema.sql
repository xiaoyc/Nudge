PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;     -- 连接级生效，DB 连接工厂须为每个新连接显式执行
PRAGMA busy_timeout = 5000;   -- 连接级生效

-- 1. 执行节点
CREATE TABLE machines (
    machine_id    TEXT PRIMARY KEY,
    transport     TEXT NOT NULL DEFAULT 'local' CHECK (transport IN ('local', 'hc', 'ssh')),
    status        TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    max_slots     INTEGER NOT NULL DEFAULT 3,      -- Worker 并发槽位，认领时同事务校验
    max_brains    INTEGER NOT NULL DEFAULT 4,      -- Brain 会话并发参考上限
    capabilities  TEXT NOT NULL,                   -- JSON: 执行节点能力
    last_seen_at  INTEGER NOT NULL
);

-- 2. 全局 Provider 引擎池（无虚构额度指标，仅存真实探活状态）
CREATE TABLE providers (
    provider_id     TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('acp', 'codex', 'claude', 'pi')),
    display_name    TEXT NOT NULL,
    binary_path     TEXT NOT NULL,
    args_json       TEXT NOT NULL DEFAULT '[]',
    default_model   TEXT,
    enabled         INTEGER NOT NULL DEFAULT 1,
    probe_status    TEXT NOT NULL DEFAULT 'unknown' CHECK (probe_status IN ('unknown', 'ready', 'missing', 'error')),
    probe_version   TEXT,
    probe_error     TEXT,
    models_json     TEXT NOT NULL DEFAULT '[]',
    probed_at       INTEGER,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);

-- 3. 项目与角色
CREATE TABLE projects (
    project_id               TEXT PRIMARY KEY,
    display_name             TEXT NOT NULL,
    machine_id               TEXT NOT NULL REFERENCES machines(machine_id),
    repo_path                TEXT NOT NULL,
    base_branch              TEXT NOT NULL DEFAULT 'origin/main',
    integration_branch       TEXT NOT NULL,
    brain_worktree_path      TEXT,
    integration_tip_sha      TEXT,
    last_promoted_sha        TEXT,
    merge_lock_task_id       TEXT,
    integration_alert        TEXT,
    integration_alert_at     INTEGER,
    config_json              TEXT NOT NULL DEFAULT '{}',
    created_at               INTEGER NOT NULL,
    UNIQUE (machine_id, repo_path),
    CHECK (integration_alert IS NULL OR integration_alert_at IS NOT NULL)
);

CREATE TABLE bot_profiles (                        -- 角色设定唯一来源：memory_docs(kind='bot_card')
    bot_id              TEXT PRIMARY KEY,
    display_name        TEXT NOT NULL,
    role_title          TEXT NOT NULL DEFAULT '',
    bio                 TEXT NOT NULL DEFAULT '',
    avatar_color        TEXT NOT NULL DEFAULT '#18181b',
    default_provider_id TEXT REFERENCES providers(provider_id) ON DELETE SET NULL,
    default_model       TEXT,
    created_at          INTEGER NOT NULL
);

-- 4. BotInstance 彻底瘦身：仅保留 Bot × Project 隔离锚点与工单挂起态
CREATE TABLE bot_instances (
    instance_id    TEXT PRIMARY KEY,
    bot_id         TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    project_id     TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    display_name   TEXT NOT NULL,
    ticket_blocked INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    UNIQUE (bot_id, project_id)
);

-- 5. 通道、多会话（一等公民）、跨 Provider 线程映射、回合、消息
CREATE TABLE channels (
    channel_id    TEXT PRIMARY KEY,
    type          TEXT NOT NULL CHECK (type IN ('brain_chat', 'task_chat', 'ticket', 'group')),
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
    session_id          TEXT PRIMARY KEY,
    bot_id              TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    project_id          TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    instance_id         TEXT REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL UNIQUE REFERENCES channels(channel_id),
    kind                TEXT NOT NULL CHECK (kind IN ('home', 'chat')),
    title               TEXT NOT NULL,
    provider_id         TEXT NOT NULL REFERENCES providers(provider_id),
    model               TEXT,
    staged_provider_id  TEXT REFERENCES providers(provider_id),
    staged_model        TEXT,
    runtime_id          TEXT,
    branch_name         TEXT,
    worktree_path       TEXT,
    base_sha            TEXT,
    head_sha            TEXT,
    status              TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy')),
    prefix_hash         TEXT,
    applied_state       TEXT,
    session_started_at  INTEGER,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    CHECK (
        (project_id IS NULL     AND instance_id IS NULL) OR
        (project_id IS NOT NULL AND instance_id IS NOT NULL)
    )
);
CREATE UNIQUE INDEX ux_sessions_home_instance ON sessions(instance_id) WHERE kind = 'home' AND instance_id IS NOT NULL;
CREATE UNIQUE INDEX ux_sessions_home_global   ON sessions(bot_id)      WHERE kind = 'home' AND instance_id IS NULL;
CREATE INDEX ix_sessions_bot      ON sessions(bot_id, updated_at DESC);
CREATE INDEX ix_sessions_project  ON sessions(project_id, updated_at DESC);
CREATE INDEX ix_sessions_instance ON sessions(instance_id, updated_at DESC);

CREATE TABLE session_provider_threads (
    session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    provider_id      TEXT NOT NULL REFERENCES providers(provider_id) ON DELETE CASCADE,
    thread_ref       TEXT NOT NULL,
    last_synced_seq  INTEGER NOT NULL DEFAULT 0,
    updated_at       INTEGER NOT NULL,
    PRIMARY KEY (session_id, provider_id)
);

CREATE TABLE turns (
    turn_id       TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ended', 'cancelled')),
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER
);

CREATE TABLE messages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,
    rev           INTEGER NOT NULL,
    turn_id       TEXT REFERENCES turns(turn_id) ON DELETE SET NULL,
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'thought', 'tool_call', 'plan', 'diff', 'permission', 'system')),
    tool_call_id  TEXT,
    sender_role   TEXT NOT NULL CHECK (sender_role IN ('human', 'brain', 'worker', 'system')),
    sender_id     TEXT NOT NULL,
    content       TEXT NOT NULL,
    meta          TEXT,
    delivery      TEXT NOT NULL DEFAULT 'n/a' CHECK (delivery IN ('steer', 'queued', 'redirect', 'n/a')),
    absorbed_at   INTEGER,
    created_at    INTEGER NOT NULL,
    UNIQUE (channel_id, seq)
);
CREATE UNIQUE INDEX ux_messages_toolcall ON messages(channel_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX ix_messages_gate ON messages(channel_id, sender_role, delivery) WHERE absorbed_at IS NULL;
CREATE INDEX ix_messages_channel_rev ON messages(channel_id, rev);

CREATE TABLE read_cursors (
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    reader_id     TEXT NOT NULL,
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, reader_id)
);

-- 6. 子任务（Subagent 13 状态机，SSOT）
CREATE TABLE tasks (
    task_id               TEXT PRIMARY KEY,
    instance_id           TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    origin_session_id     TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
    channel_id            TEXT NOT NULL REFERENCES channels(channel_id),
    machine_id            TEXT NOT NULL REFERENCES machines(machine_id),
    provider_id           TEXT REFERENCES providers(provider_id) ON DELETE SET NULL,
    model                 TEXT,
    slug                  TEXT NOT NULL CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND length(slug) <= 40),
    branch_name           TEXT NOT NULL UNIQUE,
    worktree_path         TEXT,
    base_sha              TEXT,
    head_sha              TEXT,
    merged_sha            TEXT,
    attempt               INTEGER NOT NULL DEFAULT 1,
    port_offset           INTEGER,
    resources_released_at INTEGER,
    runtime_id            TEXT,
    cli_session_id        TEXT,
    human_intervened      INTEGER NOT NULL DEFAULT 0,
    resume_mode           TEXT NOT NULL DEFAULT 'prepare' CHECK (resume_mode IN ('prepare', 'resume')),
    pending_prompt        TEXT,
    status                TEXT NOT NULL CHECK (status IN (
                              'queued', 'preparing', 'running', 'paused_offline', 'paused_guardrail',
                              'human_active', 'waiting_review', 'merging', 'merge_conflict',
                              'merged', 'cancelling', 'cancelled', 'failed'
                          )),
    prep_step             INTEGER NOT NULL DEFAULT 0,
    brief                 TEXT NOT NULL,
    diff_summary          TEXT,
    checks_result         TEXT,
    error_message         TEXT,
    tool_call_count       INTEGER NOT NULL DEFAULT 0,
    stall_alert_at        INTEGER,
    last_activity_at      INTEGER,
    status_changed_at     INTEGER NOT NULL,
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
);
CREATE INDEX ix_tasks_instance_status ON tasks(instance_id, status);
CREATE INDEX ix_tasks_origin_session ON tasks(origin_session_id);
CREATE UNIQUE INDEX ux_tasks_active_port ON tasks(machine_id, port_offset)
    WHERE port_offset IS NOT NULL AND resources_released_at IS NULL;

-- 7. 跨 Bot 异步协作工单（含 DFS 死锁环检测）
CREATE TABLE tickets (
    ticket_id         TEXT PRIMARY KEY,
    channel_id        TEXT NOT NULL REFERENCES channels(channel_id),
    from_instance_id  TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    to_instance_id    TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    blocking          INTEGER NOT NULL DEFAULT 1,
    title             TEXT NOT NULL,
    details           TEXT NOT NULL,
    result            TEXT,
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'cancelled', 'timed_out')),
    timeout_at        INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    CHECK (from_instance_id <> to_instance_id)
);

-- 8. 可靠作业队列 + 精确路由大脑收件箱
CREATE TABLE outbox_events (
    event_id          INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key   TEXT NOT NULL UNIQUE,
    target_machine_id TEXT,
    event_type        TEXT NOT NULL CHECK (event_type IN ('spawn_task', 'resolve_ticket', 'cancel_turn', 'deliver_message', 'teardown_task')),
    payload           TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_flight', 'paused_offline', 'delivered', 'failed')),
    lease_until       INTEGER,
    retry_count       INTEGER NOT NULL DEFAULT 0,
    next_retry_at     INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    created_at        INTEGER NOT NULL,
    delivered_at      INTEGER
);
CREATE INDEX ix_outbox_pending ON outbox_events(status, next_retry_at) WHERE status IN ('pending', 'in_flight');

CREATE TABLE brain_inbox_events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    instance_id       TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    target_session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
    idempotency_key   TEXT NOT NULL UNIQUE,
    event_type        TEXT NOT NULL CHECK (event_type IN (
                          'task_merged', 'task_failed', 'task_cancelled',
                          'ticket_assigned', 'ticket_resolved', 'ticket_cancelled', 'ticket_timed_out'
                      )),
    urgent            INTEGER NOT NULL DEFAULT 0,
    payload           TEXT NOT NULL,
    claimed_turn_id   TEXT REFERENCES turns(turn_id) ON DELETE SET NULL,
    attempts          INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    created_at        INTEGER NOT NULL,
    consumed_at       INTEGER
);
CREATE INDEX ix_brain_inbox_pending ON brain_inbox_events(instance_id, target_session_id, created_at) WHERE consumed_at IS NULL;

-- 9. Worker 权限请求
CREATE TABLE permission_requests (
    request_id    TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id),
    task_id       TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    tool_name     TEXT NOT NULL,
    detail        TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    expires_at    INTEGER,
    created_at    INTEGER NOT NULL,
    decided_at    INTEGER
);

-- 10. MCP 会话原生绑定 session_id（彻底根除多会话互踢）与审计日志
CREATE TABLE mcp_sessions (
    nonce       TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('brain')),
    runtime_id  TEXT,
    issued_at   INTEGER NOT NULL,
    revoked_at  INTEGER
);
CREATE INDEX ix_mcp_sessions_active ON mcp_sessions(session_id) WHERE revoked_at IS NULL;

CREATE TABLE audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    actor         TEXT NOT NULL,
    action        TEXT NOT NULL,
    ref_type      TEXT,
    ref_id        TEXT,
    detail        TEXT,
    created_at    INTEGER NOT NULL
);

-- 11. Skill 市场
CREATE TABLE skills (
    skill_id      TEXT NOT NULL,
    version       TEXT NOT NULL,
    name          TEXT NOT NULL,
    description   TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('local', 'git')),
    source_url    TEXT,
    content_hash  TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'disabled')),
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (skill_id, version)
);

CREATE TABLE bot_profile_skills (
    bot_id        TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    skill_id      TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    scope         TEXT NOT NULL DEFAULT 'both' CHECK (scope IN ('brain', 'worker', 'both')),
    PRIMARY KEY (bot_id, skill_id),
    FOREIGN KEY (skill_id, skill_version) REFERENCES skills(skill_id, version)
);

CREATE TABLE instance_skills (
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    skill_id      TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    scope         TEXT NOT NULL DEFAULT 'both' CHECK (scope IN ('brain', 'worker', 'both')),
    enabled       INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (instance_id, skill_id),
    FOREIGN KEY (skill_id, skill_version) REFERENCES skills(skill_id, version)
);

-- 12. 记忆 SSOT
CREATE TABLE memory_docs (
    id            INTEGER PRIMARY KEY,
    doc_id        TEXT NOT NULL UNIQUE,
    bot_id        TEXT REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    scope         TEXT NOT NULL CHECK (scope IN ('shared', 'global', 'project')),
    project_id    TEXT REFERENCES projects(project_id),
    kind          TEXT NOT NULL CHECK (kind IN ('user_profile', 'bot_card', 'memory', 'topic', 'history')),
    rel_path      TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sleeping')),
    version       INTEGER NOT NULL DEFAULT 1,
    content       TEXT NOT NULL,
    byte_size     INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    CHECK (
        (scope = 'shared'  AND bot_id IS NULL     AND project_id IS NULL) OR
        (scope = 'global'  AND bot_id IS NOT NULL AND project_id IS NULL) OR
        (scope = 'project' AND bot_id IS NOT NULL AND project_id IS NOT NULL)
    )
);
CREATE UNIQUE INDEX ux_memory_path ON memory_docs(scope, COALESCE(bot_id, ''), COALESCE(project_id, ''), rel_path);

CREATE TABLE memory_doc_versions (
    doc_id        TEXT NOT NULL REFERENCES memory_docs(doc_id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    content       TEXT NOT NULL,
    proposal_id   TEXT,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (doc_id, version)
);

CREATE TABLE memory_proposals (
    proposal_id   TEXT PRIMARY KEY,
    bot_id        TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    instance_id   TEXT REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    action_type   TEXT NOT NULL CHECK (action_type IN ('update_memory', 'upsert_topic', 'archive_compact')),
    diff_preview  TEXT NOT NULL,
    changes_json  TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
    created_at    INTEGER NOT NULL,
    reviewed_at   INTEGER
);

CREATE VIRTUAL TABLE memory_fts USING fts5(
    title, content,
    content='memory_docs', content_rowid='id',
    tokenize='trigram'
);

CREATE TRIGGER memory_docs_ai AFTER INSERT ON memory_docs BEGIN
    INSERT INTO memory_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;
CREATE TRIGGER memory_docs_ad AFTER DELETE ON memory_docs BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
END;
CREATE TRIGGER memory_docs_au AFTER UPDATE OF title, content ON memory_docs BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
    INSERT INTO memory_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;

-- 13. Decision Inbox：13 分支 SQL VIEW（前端 Needs you 唯一真源）
CREATE TABLE inbox_acks (
    item_type     TEXT NOT NULL,
    ref_id        TEXT NOT NULL,
    acked_at      INTEGER NOT NULL,
    PRIMARY KEY (item_type, ref_id)
);

CREATE VIEW inbox_items AS
SELECT * FROM (
    SELECT 'review'         AS item_type, task_id AS ref_id, instance_id, status_changed_at AS waiting_since, 1 AS priority
        FROM tasks WHERE status = 'waiting_review'
    UNION ALL SELECT 'merge_conflict', task_id, instance_id, status_changed_at, 2
        FROM tasks WHERE status = 'merge_conflict'
    UNION ALL SELECT 'permission', request_id, instance_id, created_at, 2
        FROM permission_requests WHERE status = 'pending'
    UNION ALL SELECT 'human_confirm', t.task_id, t.instance_id, t.status_changed_at, 3
        FROM tasks t WHERE t.status = 'human_active'
         AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.channel_id = t.channel_id AND u.status = 'running')
    UNION ALL SELECT 'task_stalled', task_id || '@' || stall_alert_at, instance_id, stall_alert_at, 2
        FROM tasks WHERE stall_alert_at IS NOT NULL AND status IN ('running', 'human_active')
    UNION ALL SELECT 'task_guardrail', task_id || '#' || attempt, instance_id, status_changed_at, 2
        FROM tasks WHERE status = 'paused_guardrail'
    UNION ALL SELECT 'task_failed', task_id || '#' || attempt, instance_id, status_changed_at, 3
        FROM tasks WHERE status = 'failed'
    UNION ALL SELECT 'dead_letter', CAST(event_id AS TEXT), NULL, created_at, 4
        FROM outbox_events WHERE status = 'failed'
    UNION ALL SELECT 'ticket_timeout', ticket_id, from_instance_id, updated_at, 4
        FROM tickets WHERE status = 'timed_out'
    UNION ALL SELECT 'memory_review', proposal_id, instance_id, created_at, 5
        FROM memory_proposals WHERE status = 'pending'
    UNION ALL SELECT 'skill_review', skill_id || '@' || version, NULL, created_at, 6
        FROM skills WHERE status = 'pending_review'
    UNION ALL SELECT 'machine_offline', machine_id || '@' || last_seen_at, NULL, last_seen_at, 7
        FROM machines WHERE status = 'offline'
    UNION ALL SELECT 'integration_alert', project_id || '@' || COALESCE(integration_alert_at, 0), NULL, COALESCE(integration_alert_at, created_at), 1
        FROM projects WHERE integration_alert IS NOT NULL
) i
WHERE NOT EXISTS (SELECT 1 FROM inbox_acks a WHERE a.item_type = i.item_type AND a.ref_id = i.ref_id);
