PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;     -- 连接级生效，DB 连接工厂须为每个新连接显式执行
PRAGMA busy_timeout = 5000;   -- 连接级生效

-- 1. 执行节点
CREATE TABLE machines (
    machine_id    TEXT PRIMARY KEY,
    transport     TEXT NOT NULL DEFAULT 'local' CHECK (transport IN ('local', 'hc', 'ssh')), -- v5.4〔V54-1〕：Phase 1~2 默认 local，Phase 3 上云按需切换 hc/ssh
    status        TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    max_slots     INTEGER NOT NULL DEFAULT 3,      -- Worker 并发槽位，认领时同事务校验（口径见 §6.1）
    max_brains    INTEGER NOT NULL DEFAULT 4,      -- v5.1〔N11〕：大脑进程单独计数
    capabilities  TEXT NOT NULL,                   -- JSON: CLI 能力（steer/followup/cancel/mcpCapabilities.http/loadSession/appendSystemPrompt/skill 屏蔽/权限回调覆盖面）
    last_seen_at  INTEGER NOT NULL
);

-- 2. 项目、角色
CREATE TABLE projects (                            -- v5.1〔N1〕：仓库级属性上移；v5.3〔V53-4、V53-16〕：去掉 _integration worktree，补 config_json
    project_id               TEXT PRIMARY KEY,
    display_name             TEXT NOT NULL,
    machine_id               TEXT NOT NULL REFERENCES machines(machine_id),
    repo_path                TEXT NOT NULL,
    base_branch              TEXT NOT NULL DEFAULT 'origin/main',  -- 上游基线（支持纯本地 'main' 或远程跟踪 'origin/main'）
    integration_branch       TEXT NOT NULL,                        -- 本地集成分支，同项目所有实例共享（由 wt merge 快进）
    brain_worktree_path      TEXT,                                 -- _brain_ro，detached HEAD，同项目共享、只读（项目注册时创建、启动对账自愈）
    integration_tip_sha      TEXT,                                 -- Hub 认可的集成分支 tip（§6.3 崩溃恢复核心锚点；§12 开启后兼作防篡改校验）
    last_promoted_sha        TEXT,
    merge_lock_task_id       TEXT,                                 -- 项目级合并锁：UPDATE ... WHERE merge_lock_task_id IS NULL
    integration_alert        TEXT,                                 -- 对账异常 / sync_upstream 冲突 / §12 防篡改告警（非空进 Inbox，处理完置 NULL）
    integration_alert_at     INTEGER,
    config_json              TEXT NOT NULL DEFAULT '{}',           -- v5.3〔V53-16〕：.config/wt.toml 之外的 ADE 补充配置（死循环阈值、自动 commit 策略等）
    created_at               INTEGER NOT NULL,
    UNIQUE (machine_id, repo_path),
    CHECK (integration_alert IS NULL OR integration_alert_at IS NOT NULL) -- v5.4〔V54-12〕：防漏填时间戳生成 proj@0 被 inbox_acks 永久屏蔽
);

CREATE TABLE bot_profiles (                        -- 角色设定唯一来源：memory_docs(kind='bot_card')
    bot_id        TEXT PRIMARY KEY,
    display_name  TEXT NOT NULL,
    created_at    INTEGER NOT NULL
);

-- 3. 通道、Bot 项目实例、回合、消息
CREATE TABLE channels (
    channel_id    TEXT PRIMARY KEY,
    type          TEXT NOT NULL CHECK (type IN ('brain_chat', 'task_chat', 'ticket', 'group')),
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at    INTEGER NOT NULL
);

CREATE TABLE bot_instances (
    instance_id              TEXT PRIMARY KEY,
    bot_id                   TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    project_id               TEXT NOT NULL REFERENCES projects(project_id),
    display_name             TEXT NOT NULL,
    brain_cli                TEXT NOT NULL,                            -- 仓库/分支/机器一律从 projects 读取〔N1〕
    worker_cli               TEXT NOT NULL,
    brain_channel_id         TEXT NOT NULL REFERENCES channels(channel_id),
    brain_runtime_id         TEXT,                                     -- HcTransport: hc stream 句柄/门牌号；LocalTransport: 'local:<pid>'
    brain_cli_session_id     TEXT,
    brain_prefix_hash        TEXT,                                     -- 当前会话冻结前缀的 hash
    brain_applied_state      TEXT,                                     -- v5.1〔N7〕：JSON，已通告到大脑的记忆/Skill 版本（end_turn 后更新）
    brain_session_started_at INTEGER,
    status                   TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy', 'blocked_on_ticket')),
    created_at               INTEGER NOT NULL,
    UNIQUE (bot_id, project_id)
);

CREATE TABLE turns (
    turn_id       TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ended', 'cancelled')),
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER
);

CREATE TABLE messages (                            -- 逻辑边界重组脱敏落库（v5.3 取消逐 chunk 落库 acp_events〔V53-11、V53-12〕）
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,                -- 通道内单调，BEGIN IMMEDIATE 事务内分配
    rev           INTEGER NOT NULL,                -- v5.3〔V53-12〕：每次插入或 tool_call upsert 均递增，供移动端断线增量同步
    turn_id       TEXT REFERENCES turns(turn_id) ON DELETE SET NULL, -- v5.4〔V54-12〕：防止删 turn 时触发外键阻断
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'thought', 'tool_call', 'plan', 'diff', 'permission', 'system')),
    tool_call_id  TEXT,                            -- kind='tool_call' 时按此 upsert（须带 WHERE tool_call_id IS NOT NULL 谓词）并推进 rev
    sender_role   TEXT NOT NULL CHECK (sender_role IN ('human', 'brain', 'worker', 'system')),
    sender_id     TEXT NOT NULL,
    content       TEXT NOT NULL,                   -- 内存重组并脱敏后入库
    meta          TEXT,                            -- JSON：工具参数/结果摘要、diff 引用等
    delivery      TEXT NOT NULL DEFAULT 'n/a' CHECK (delivery IN ('steer', 'queued', 'redirect', 'n/a')),
    absorbed_at   INTEGER,                         -- 模型已"看到"该人类消息的时间（门禁依据）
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

-- 5. 子任务（Subagent 前台登记表）
CREATE TABLE tasks (
    task_id               TEXT PRIMARY KEY,
    instance_id           TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    channel_id            TEXT NOT NULL REFERENCES channels(channel_id),
    machine_id            TEXT NOT NULL REFERENCES machines(machine_id),  -- 冗余自 projects.machine_id，用于端口唯一索引
    slug                  TEXT NOT NULL CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND length(slug) <= 40),
    branch_name           TEXT NOT NULL UNIQUE,        -- 'task/<task_id>-<slug>'，task_id 前缀已保证物理唯一
    worktree_path         TEXT,
    base_sha              TEXT,                        -- 切出时集成分支 tip，Diff 的稳定锚点；任何 rebase 后同步更新
    head_sha              TEXT,
    merged_sha            TEXT,                        -- v5.1〔N5〕：合并产生的集成分支提交，对账依据
    attempt               INTEGER NOT NULL DEFAULT 1,  -- v5.1：failed → queued 重试计数
    port_offset           INTEGER,
    resources_released_at INTEGER,                     -- v5.1〔N6〕：wt remove 成功后写位，端口唯一性以此为准
    runtime_id            TEXT,                        -- NULL 表示 Worker 进程当前未运行（如 waiting_review 或休眠的 human_active）
    cli_session_id        TEXT,
    human_intervened      INTEGER NOT NULL DEFAULT 0,
    resume_mode           TEXT NOT NULL DEFAULT 'prepare' CHECK (resume_mode IN ('prepare', 'resume')), -- v5.3〔V53-8〕：queued 被认领后走新建还是续接
    pending_prompt        TEXT,                        -- v5.3〔V53-8〕：槽满排队时暂存的退回批注或解冲突指令
    status                TEXT NOT NULL CHECK (status IN (
                              'queued', 'preparing', 'running', 'paused_offline', 'paused_guardrail',
                              'human_active', 'waiting_review', 'merging', 'merge_conflict',
                              'merged', 'cancelling', 'cancelled', 'failed'
                          )),
    prep_step             INTEGER NOT NULL DEFAULT 0,  -- nudge-prepare 断点
    brief                 TEXT NOT NULL,
    diff_summary          TEXT,
    checks_result         TEXT,                        -- JSON：测试/lint 结果
    error_message         TEXT,
    tool_call_count       INTEGER NOT NULL DEFAULT 0,  -- v5.3〔V53-16〕/v5.4〔V54-10〕：仅新 tool_call_id 首次 INSERT 时 +1；返工/续接清零
    stall_alert_at        INTEGER,                     -- v5.4〔V54-5〕：watchdog 静默卡死告警时间（恢复活动时置 NULL）
    last_activity_at      INTEGER,                     -- watchdog（静默卡死检测）
    status_changed_at     INTEGER NOT NULL,            -- Inbox 的 waiting_since
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
);
CREATE INDEX ix_tasks_instance_status ON tasks(instance_id, status);
CREATE UNIQUE INDEX ux_tasks_active_port ON tasks(machine_id, port_offset)
    WHERE port_offset IS NOT NULL AND resources_released_at IS NULL;

-- 6. 跨 Bot 工单
CREATE TABLE tickets (
    ticket_id         TEXT PRIMARY KEY,
    channel_id        TEXT NOT NULL REFERENCES channels(channel_id),
    from_instance_id  TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
    to_instance_id    TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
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

-- 7. 极简可靠作业队列 + 大脑唤醒收件箱〔V53-1、V54-4、V54-7〕
CREATE TABLE outbox_events (
    event_id          INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key   TEXT NOT NULL UNIQUE,
    target_machine_id TEXT,                        -- 仅多机扩展使用
    event_type        TEXT NOT NULL CHECK (event_type IN ('spawn_task', 'resolve_ticket', 'cancel_turn', 'deliver_message', 'teardown_task')),
    payload           TEXT NOT NULL,               -- JSON（cancel_turn 必含 turn_id）
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_flight', 'paused_offline', 'delivered', 'failed')),
    lease_until       INTEGER,                     -- in_flight 租约，过期视为消费者崩溃
    retry_count       INTEGER NOT NULL DEFAULT 0,
    next_retry_at     INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    created_at        INTEGER NOT NULL,
    delivered_at      INTEGER
);
CREATE INDEX ix_outbox_pending ON outbox_events(status, next_retry_at) WHERE status IN ('pending', 'in_flight');

CREATE TABLE brain_inbox_events (                  -- v5.3〔V53-1〕/v5.4〔V54-3〕：精确快照消费，严禁按 instance_id 全表置位
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    instance_id       TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    idempotency_key   TEXT NOT NULL UNIQUE,
    event_type        TEXT NOT NULL CHECK (event_type IN (
                          'task_merged', 'task_failed', 'task_cancelled',
                          'ticket_assigned', 'ticket_resolved', 'ticket_cancelled', 'ticket_timed_out'
                      )),
    urgent            INTEGER NOT NULL DEFAULT 0,  -- 1 = 工单事件零去抖；0 = 完工事件 5~10s 去抖合并
    payload           TEXT NOT NULL,               -- JSON
    claimed_turn_id   TEXT REFERENCES turns(turn_id) ON DELETE SET NULL, -- v5.4〔V54-3〕：绑定投递本次快照的回合 ID
    created_at        INTEGER NOT NULL,
    consumed_at       INTEGER                      -- 仅对本次投递的精确 id 列表在正常 end_turn 时置位
);
CREATE INDEX ix_brain_inbox_pending ON brain_inbox_events(instance_id, created_at) WHERE consumed_at IS NULL;

-- 8. Worker 权限请求
CREATE TABLE permission_requests (
    request_id    TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id),
    task_id       TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,                 -- v5.4〔V54-12〕：补齐级联
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
    tool_name     TEXT NOT NULL,
    detail        TEXT NOT NULL,                   -- JSON
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    expires_at    INTEGER,                         -- 超时自动 expired 并按拒绝回复 ACP（Hub 重启对账亦全部置 expired）
    created_at    INTEGER NOT NULL,
    decided_at    INTEGER
);

-- 9. MCP 会话（nonce 登记与吊销）与审计
CREATE TABLE mcp_sessions (
    nonce         TEXT PRIMARY KEY,
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    role          TEXT NOT NULL CHECK (role IN ('brain')),
    runtime_id    TEXT,
    issued_at     INTEGER NOT NULL,
    revoked_at    INTEGER                          -- 进程退出/续接/Hub 重启对账时置位
);

CREATE TABLE audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    actor         TEXT NOT NULL,                   -- 'human:<user_or_passkey_id>' / 'brain:<instance_id>' / 'hub'
    action        TEXT NOT NULL,
    ref_type      TEXT,
    ref_id        TEXT,
    detail        TEXT,
    created_at    INTEGER NOT NULL
);

-- 10. Skill 市场
CREATE TABLE skills (
    skill_id      TEXT NOT NULL,
    version       TEXT NOT NULL,
    name          TEXT NOT NULL,
    description   TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('local', 'git')),
    source_url    TEXT,
    content_hash  TEXT NOT NULL,                   -- 导入时立即计算并锁定；审核展示的即此 hash 对应内容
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

-- 11. 记忆 SSOT
CREATE TABLE memory_docs (
    id            INTEGER PRIMARY KEY,             -- 显式整数主键，避免 VACUUM 重排 rowid 导致 FTS5 外部内容索引错位
    doc_id        TEXT NOT NULL UNIQUE,
    bot_id        TEXT REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    scope         TEXT NOT NULL CHECK (scope IN ('shared', 'global', 'project')),
    project_id    TEXT REFERENCES projects(project_id),
    kind          TEXT NOT NULL CHECK (kind IN ('user_profile', 'bot_card', 'memory', 'topic', 'history')),
    rel_path      TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sleeping')),
    version       INTEGER NOT NULL DEFAULT 1,      -- v5.3〔V53-9〕：显式版本号，供提案批准乐观并发校验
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

CREATE TABLE memory_doc_versions (                 -- 取代磁盘 backups/
    doc_id        TEXT NOT NULL REFERENCES memory_docs(doc_id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    content       TEXT NOT NULL,
    proposal_id   TEXT,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (doc_id, version)
);

CREATE TABLE memory_proposals (                    -- v5.3〔V53-9〕：changes_json 原生支持单文件与 archive_compact 复合多文件提案
    proposal_id   TEXT PRIMARY KEY,
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    action_type   TEXT NOT NULL CHECK (action_type IN ('update_memory', 'upsert_topic', 'archive_compact')),
    diff_preview  TEXT NOT NULL,
    changes_json  TEXT NOT NULL,                   -- JSON 数组：[{target_scope, target_path, base_version, proposed_body}, ...]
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
CREATE TRIGGER memory_docs_au AFTER UPDATE OF title, content ON memory_docs BEGIN   -- 仅内容变化时重建索引
    INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
    INSERT INTO memory_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;

-- 12. Decision Inbox：SQL VIEW + 确认表（终态条目"知悉"后不再展示）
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
    UNION ALL SELECT 'task_stalled', task_id || '@' || stall_alert_at, instance_id, stall_alert_at, 2     -- v5.4〔V54-5〕：watchdog 静默卡死
        FROM tasks WHERE stall_alert_at IS NOT NULL AND status IN ('running', 'human_active')
    UNION ALL SELECT 'task_guardrail', task_id || '#' || attempt, instance_id, status_changed_at, 2          -- v5.4〔V54-5〕：活跃死循环已中止暂停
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
