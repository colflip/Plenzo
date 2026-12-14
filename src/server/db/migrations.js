const logger = require('../utils/logger.js');
// 在主应用启动时运行数据库迁移
const db = require('./db');
const { tableExists } = require('./table-utils');
const { migrateCourseSessions, isApplied, markApplied } = require('./migrations-course-sessions');
// 费用报销状态的唯一源在 utils/fee-status（写方、校验层、导出都吃它），这里只是拼 CHECK 文本
const { FEE_STATUSES } = require('../utils/fee-status');
const SQL_LIST = (values) => values.map(v => `'${v}'`).join(',');

/**
 * 历史迁移批次的版本标记。**一个批次一个 key，批次一旦部署过就不要再往里追加语句**：
 * 已标记的库会直接 return，追加的语句永远不执行。要加新语句就新建一个批次
 * （尾号 +1，见下面的 AI_STATE_SCHEMA_KEY），这正是 ai_user_model_prefs 建表
 * 曾经漏掉的原因 —— 它被追加进了已部署的 v1 块里。
 *
 * 为什么要标记：这批语句全是 information_schema 探测 + 条件 DDL，语义上幂等，
 * 但在远程 Neon 上每条约 250ms，十几条就是 3 秒；而迁移是 app.js 模块加载时
 * fire-and-forget 发出的，正好和首批用户请求抢同一个连接池。加标记后稳态是 0 条。
 */
const LEGACY_SCHEMA_KEY = 'legacy_migrations@v1';

/**
 * 第二批：AI 操作态（排课预览 / 敏感操作确认态）+ 用户级模型偏好。
 *
 * 独立成批而不是并进 v1：v1 已经部署过，往里面追加的语句在已标记的库上不会执行。
 * 独立成批还有个好处 —— v1 块有十几条 Neon 往返（约 3 秒），稳态下已标记的库
 * 不该为了新表再跑一遍；这里只有三条建表 + 两条索引 + 三条注释。
 * 失败也不连累 v1 的标记：两个批次各自 try/catch、各自 markApplied。
 */
const AI_STATE_SCHEMA_KEY = 'legacy_migrations@v2';

/**
 * 第三批：给 ai_user_model_prefs 补上角色维度。
 *
 * 独立成批而不是改 v2 的建表语句：v2 已在线上库标记过，改它的语句对已部署的库无效
 * （guard 直接 return），只会让「v2 建的表」在不同库上形态不一致。v2 保持原样，
 * 这里用 ALTER 把旧形态迁到新形态 —— 全新库会先跑 v2 建旧表、再跑 v3 改造，结果一致。
 *
 * 为什么需要 user_type：user_id 是三张角色表共用的多态外键（号段 100-999 / 2000-2999 /
 * 3000-3999），单凭 user_id 无法判断偏好属于哪个角色。管理员 500 号与教师/学生号段虽
 * 不重叠，但号段外的历史存量 ID 可以同值存在于两张表，删除用户时按 user_id 单列清理
 * 会误删另一个角色的偏好行。
 */
const AI_USER_MODEL_SCOPE_KEY = 'legacy_migrations@v3';

async function migrateAiUserModelScope() {
    try {
        if (await isApplied(AI_USER_MODEL_SCOPE_KEY)) return;

        await db.query(`ALTER TABLE public.ai_user_model_prefs ADD COLUMN IF NOT EXISTS user_type VARCHAR(20)`);

        // 存量行没有角色信息。号段内（应用创建的用户都受号段约束）按号段反推，这是确定的；
        // 号段外的历史 ID 无法判定归属，而读取时一律带 user_type 过滤，留着也永远不会被命中，
        // 所以直接清掉而不是随便塞一个角色 —— 塞错角色等于把偏好还给了一个没设过它的人。
        await db.query(`
            UPDATE public.ai_user_model_prefs SET user_type = CASE
                WHEN user_id BETWEEN 100 AND 999 THEN 'admin'
                WHEN user_id BETWEEN 2000 AND 2999 THEN 'teacher'
                WHEN user_id BETWEEN 3000 AND 3999 THEN 'student'
            END
            WHERE user_type IS NULL
        `);
        await db.query(`DELETE FROM public.ai_user_model_prefs WHERE user_type IS NULL`);

        await db.query(`ALTER TABLE public.ai_user_model_prefs ALTER COLUMN user_type SET NOT NULL`);
        // 主键换列：DROP 用 IF EXISTS，这样「改造到一半失败后重跑」也能接上
        await db.query(`ALTER TABLE public.ai_user_model_prefs DROP CONSTRAINT IF EXISTS ai_user_model_prefs_pkey`);
        await db.query(`ALTER TABLE public.ai_user_model_prefs ADD PRIMARY KEY (user_id, user_type)`);
        await db.query(`COMMENT ON TABLE public.ai_user_model_prefs IS '用户自选 AI 模型（仅对本人会话生效，不含密钥）；主键 (user_id, user_type) 区分角色'`);

        // 标记放在最后：中途任何一条报错都不写标记，下次启动重跑
        await markApplied(AI_USER_MODEL_SCOPE_KEY);
        logger.log(`数据库迁移完成：${AI_USER_MODEL_SCOPE_KEY}`);
    } catch (error) {
        logger.error('用户模型偏好角色维度迁移失败:', db.describeError(error));
        // 不要因为迁移失败而中断应用启动
    }
}

async function migrateAiStateTables() {
    try {
        if (await isApplied(AI_STATE_SCHEMA_KEY)) return;

        // AI 操作态外置：把排课预览 / 敏感操作确认态从进程内存迁到数据库，
        // 解决 Serverless 多实例下「生成预览的实例 ≠ 确认操作的实例」导致的过期/无效。
        await db.query(`
            CREATE TABLE IF NOT EXISTS public.ai_schedule_previews (
                id TEXT PRIMARY KEY,
                created_by INTEGER,
                groups JSONB NOT NULL,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                expire_at TIMESTAMPTZ NOT NULL
            )
        `);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_schedule_previews_expire ON public.ai_schedule_previews(expire_at)`);

        await db.query(`
            CREATE TABLE IF NOT EXISTS public.ai_pending_operations (
                id TEXT PRIMARY KEY,
                type VARCHAR(20) NOT NULL,
                created_by INTEGER,
                payload JSONB NOT NULL,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                expire_at TIMESTAMPTZ NOT NULL
            )
        `);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_pending_operations_expire ON public.ai_pending_operations(expire_at)`);
        await db.query(`COMMENT ON TABLE public.ai_schedule_previews IS 'AI 排课预览暂存（跨实例共享，带过期）'`);
        await db.query(`COMMENT ON TABLE public.ai_pending_operations IS 'AI 敏感操作确认态暂存（跨实例共享，带过期）'`);

        // 用户级模型偏好：只存标识符（preset_id + model_id），密钥仍留在服务端 env，
        // 避免密钥随用户数据扩散。
        //
        // user_id 刻意不加外键：它是多态的，可能落在 administrators / teachers / students
        // 任意一张表上（三张表的 id 区间互不重叠：100-999 / 2000-2999 / 3000-3999），
        // 没有任何单张表能当外键目标 —— 原先写的 REFERENCES public.users(id) 指向的
        // 表在全仓根本不存在，建表语句会直接报 42P01 而整批迁移失败。
        await db.query(`
            CREATE TABLE IF NOT EXISTS public.ai_user_model_prefs (
                user_id INTEGER PRIMARY KEY,
                preset_id VARCHAR(50),
                model_id VARCHAR(100) NOT NULL,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.query(`COMMENT ON TABLE public.ai_user_model_prefs IS '用户自选 AI 模型（仅对本人会话生效，不含密钥）'`);

        // 标记放在最后：中途任何一条报错都不写标记，下次启动重跑（全部语句都是幂等的）
        await markApplied(AI_STATE_SCHEMA_KEY);
        logger.log(`数据库迁移完成：${AI_STATE_SCHEMA_KEY}`);
    } catch (error) {
        logger.error('AI 操作态表迁移失败:', db.describeError(error));
        // 不要因为迁移失败而中断应用启动
    }
}

/**
 * 第四批：审计与导出日志两张表。
 *
 * 为什么单独成批：
 * - `operation_logs` 生产实测（2026-10-08）**根本不存在**，而 `middleware/audit.js`
 *   是「表不存在就静默忽略」—— 于是所有管理员写操作的审计都在空转，且没人知道。
 *   建表之后 recordAudit 才真正有落点。
 * - `export_logs` 的建表/加列语句原本在 `utils/export-log-service.js` 里，
 *   跟着每一次导出请求执行（还和取数查询并发发出）：每个 serverless 实例的
 *   **第一次导出都会对 Neon 施 DDL 并占着请求**（审查报告 P2-18）。挪到这里后
 *   请求路径只 INSERT。
 */
const AUDIT_LOGS_SCHEMA_KEY = 'legacy_migrations@v4';

async function migrateAuditAndExportLogs() {
    try {
        if (await isApplied(AUDIT_LOGS_SCHEMA_KEY)) return;

        // operation_logs：列形状与 middleware/audit.js 顶部文档一致（它按这五列写入）
        await db.query(`
            CREATE TABLE IF NOT EXISTS public.operation_logs (
                id SERIAL PRIMARY KEY,
                op VARCHAR(50),
                entity_type VARCHAR(50),
                entity_id INTEGER,
                actor_id INTEGER,
                details JSONB,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_operation_logs_created_at ON public.operation_logs(created_at)`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_operation_logs_actor ON public.operation_logs(actor_id, op)`);

        // export_logs：建表 + 11 个可空扩展列（原样从 export-log-service 的请求路径搬来）
        await db.query(`
            CREATE TABLE IF NOT EXISTS public.export_logs (
                id SERIAL PRIMARY KEY,
                exported_by INTEGER,
                user_id INTEGER,
                user_type VARCHAR(50),
                export_type VARCHAR(50),
                start_date DATE,
                end_date DATE,
                record_count INTEGER,
                file_size BIGINT,
                duration_ms INTEGER,
                status VARCHAR(20) DEFAULT 'started',
                error_message TEXT,
                file_name VARCHAR(255),
                student_id INTEGER,
                teacher_id INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP,
                exported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        // 2026-10-09 只读实测：生产那张表是**老 DDL** 建的（admin_id/admin_name/export_format/
        // ip_address/user_agent 都在），但缺 exported_by 与 exported_at —— 而
        // export-log-service.logExportStart 的 INSERT 同时写这两列，于是每条导出日志都在
        // catch 里被 warn 掉（返回 null，后续 UPDATE 直接 no-op）。补列清单必须包含它们，
        // 否则 CREATE TABLE IF NOT EXISTS 对已存在的表是空操作，审计会一直静默失败。
        const EXPORT_LOG_COLUMNS = [
            ['exported_by', 'INTEGER'], ['exported_at', 'TIMESTAMP'],
            ['user_type', 'VARCHAR(50)'], ['user_id', 'INTEGER'], ['start_date', 'DATE'],
            ['end_date', 'DATE'], ['record_count', 'INTEGER'], ['file_size', 'BIGINT'],
            ['duration_ms', 'INTEGER'], ['error_message', 'TEXT'], ['student_id', 'INTEGER'],
            ['teacher_id', 'INTEGER'], ['file_name', 'VARCHAR(255)']
        ];
        for (const [col, type] of EXPORT_LOG_COLUMNS) {
            // IF NOT EXISTS 语义由 ADD COLUMN IF NOT EXISTS 保证，可安全重跑
            await db.query(`ALTER TABLE public.export_logs ADD COLUMN IF NOT EXISTS ${col} ${type}`);
        }
        await db.query(`CREATE INDEX IF NOT EXISTS idx_export_logs_user ON public.export_logs(user_id, user_type)`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_export_logs_exported_at ON public.export_logs(exported_at)`);

        await markApplied(AUDIT_LOGS_SCHEMA_KEY);
        logger.log(`数据库迁移完成：${AUDIT_LOGS_SCHEMA_KEY}（operation_logs / export_logs）`);
    } catch (error) {
        logger.error('审计与导出日志表迁移失败:', db.describeError(error));
    }
}

/**
 * 第五批：去掉 course_sessions.created_by / updated_by 上只认 administrators 的外键。
 *
 * 前提与理由：审计归属放行**管理员或班主任**（`resolveAuditActorId`，普通教师与学生仍写 NULL），
 * 而生产实测这两个列上挂着
 *   course_sessions_created_by_fkey / course_sessions_updated_by_fkey
 *     FOREIGN KEY (…) REFERENCES administrators(id) ON UPDATE CASCADE
 * —— 教师 id（2000+）写进去就是 23503，被上层翻译成误导性的 400「外键约束冲突」。
 * 三类账号 id 号段互不相交且长度可辨（实测 100–102 / 2000–2014 / 3000–3005），
 * 单凭 id 即可判定归属人属于哪张表，因此不需要用外键来保证「指向谁」；
 * 真正需要保证的是「这个人还存在」——教师/学生删除时本就会走
 * removeUserFromAllSessions 清理 pair 引用，头部两列由 FK 保护的收益早已不存在。
 */
const AUDIT_FK_DROP_KEY = 'legacy_migrations@v5';

async function dropSessionAuditForeignKeys() {
    try {
        if (await isApplied(AUDIT_FK_DROP_KEY)) return;

        // 按实际存在的约束名删（不同环境可能是 _fkey 或 fk_ 前缀），不猜名字。
        // 用显式 JOIN 取「约束覆盖的列名」—— conkey 是多列数组，不要拿子查询去拼它。
        const found = await db.query(`
            SELECT DISTINCT con.conname AS conname
              FROM pg_constraint con
              JOIN pg_attribute att
                ON att.attrelid = con.conrelid
               AND att.attnum = ANY(con.conkey)
             WHERE con.conrelid = 'public.course_sessions'::regclass
               AND con.contype = 'f'
               AND con.confrelid = 'public.administrators'::regclass
               AND att.attname IN ('created_by', 'updated_by')
        `).catch(() => ({ rows: [] }));

        const names = (found.rows || []).map(r => r.conname);
        for (const name of names) {
            const quoted = '"' + String(name).replace(/"/g, '') + '"';
            await db.query(`ALTER TABLE public.course_sessions DROP CONSTRAINT IF EXISTS ${quoted}`);
            logger.log(`[Migration] 已去掉 course_sessions.${name}（审计归属放行班主任）`);
        }

        await markApplied(AUDIT_FK_DROP_KEY);
        logger.log(`数据库迁移完成：${AUDIT_FK_DROP_KEY}（去掉 ${names.length} 个归属外键）`);
    } catch (error) {
        logger.error('归属外键迁移失败:', db.describeError(error));
    }
}

/**
 * 第七批：AI 助手会话与消息（质量闭环）。
 *
 * 独立于操作态批次（v2）：v2 的表是 5 分钟过期的短时预览态，这批是长期会话资产，
 * 保留期 90 天由每日 cron 清理。混在一起会让「已经标记过 v2 的库」永远建不出会话表。
 *
 * 两张表都不带 REFERENCES：user_id 是三张角色表共用的多态 id，
 * messages → sessions 的级联删除改由 ai-chat-store 显式执行（见该模块 sweepExpired）。
 */
const AI_CHAT_SCHEMA_KEY = 'plenzo_ai_chat_v1';

async function migrateAiChatTables() {
    try {
        if (await isApplied(AI_CHAT_SCHEMA_KEY)) return;

        await db.query(`
            CREATE TABLE IF NOT EXISTS public.ai_chat_sessions (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                user_type VARCHAR(20) NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                expire_at TIMESTAMPTZ,
                CONSTRAINT uq_ai_chat_sessions_owner UNIQUE (user_id, user_type)
            )
        `);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user ON public.ai_chat_sessions(user_id, user_type)`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_expire ON public.ai_chat_sessions(expire_at)`);

        await db.query(`
            CREATE TABLE IF NOT EXISTS public.ai_chat_messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                user_type VARCHAR(20) NOT NULL,
                role VARCHAR(20) NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                tools_used TEXT,
                model VARCHAR(100),
                prompt_tokens INTEGER,
                completion_tokens INTEGER,
                feedback VARCHAR(20) NOT NULL DEFAULT '',
                feedback_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session ON public.ai_chat_messages(session_id, created_at)`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_feedback ON public.ai_chat_messages(feedback)`);

        await db.query(`COMMENT ON TABLE public.ai_chat_sessions IS 'AI 助手会话（跨实例共享，长期资产）'`);
        await db.query(`COMMENT ON TABLE public.ai_chat_messages IS 'AI 助手消息、token 用量与没用反馈'`);

        await markApplied(AI_CHAT_SCHEMA_KEY);
        logger.log(`数据库迁移完成：${AI_CHAT_SCHEMA_KEY}（AI 会话与消息表）`);
    } catch (error) {
        // 迁移失败不阻断启动；下次启动重试（没写标记）。
        // 表不存在时 ai-chat-store 降级到内存，反馈丢失但 AI 主流程不受影响。
        logger.error('AI 会话表迁移失败:', db.describeError(error));
    }
}

async function runDatabaseMigrations() {
    // course_sessions 先跑，并独占一个 try/catch。
    // 下面那一批历史迁移共用一个「记日志但不中断启动」的 catch，任何一条语句报错都会
    // 静默跳过它之后的全部语句 —— 旧表 course_arrangement 一旦改名/删除，那些针对它的
    // ALTER 就会硬报错。course_sessions 是运行时唯一使用的排课表，不能被这类失败带下去。
    try {
        await migrateCourseSessions();
    } catch (error) {
        // 打印因果链而非整个 Error 对象：undici 的 "fetch failed" 只有展开 cause
        // 才能看出是 DNS / 超时 / TLS；直接打对象则是一屏堆栈，信息量反而更低。
        logger.error('course_sessions 迁移失败:', db.describeError(error));
    }

    // 三个批次各自 guard、各自 markApplied，一个批次已应用或失败都不影响另一个。
    // 顺序有意义：v1 在前，v3 改造的是 v2 建的表，必须排在 v2 之后。
    await migrateLegacySchema();
    await migrateAiStateTables();
    await migrateAiUserModelScope();
    await migrateAuditAndExportLogs();
    await dropSessionAuditForeignKeys();
    await migrateAiChatTables();
}

async function migrateLegacySchema() {
    try {
        // 这个 return 只退出本批次。别把它挪回 runDatabaseMigrations —— 那样
        // v1 已应用的库会连 migrateAiStateTables 一起跳过，新表永远建不出来。
        if (await isApplied(LEGACY_SCHEMA_KEY)) return;

        // 检查是否需要添加 updated_at 列
        const result = await db.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'teacher_daily_availability'
              AND column_name = 'updated_at'
        `);

        if (result.rows.length === 0) {
            // 添加 updated_at 列
            await db.query(`
                ALTER TABLE teacher_daily_availability
                ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            `);

            // 创建更新触发器函数
            await db.query(`
                CREATE OR REPLACE FUNCTION update_updated_at()
                RETURNS TRIGGER AS $$
                BEGIN
                    NEW.updated_at = CURRENT_TIMESTAMP;
                    RETURN NEW;
                END;
                $$ LANGUAGE plpgsql
            `);

            // 创建触发器（分两步执行，避免 Neon 不支持多条语句）
            await db.query(`
                DROP TRIGGER IF EXISTS tr_teacher_daily_availability_updated_at ON teacher_daily_availability
            `);
            await db.query(`
                CREATE TRIGGER tr_teacher_daily_availability_updated_at
                BEFORE UPDATE ON teacher_daily_availability
                FOR EACH ROW
                EXECUTE FUNCTION update_updated_at()
            `);

            logger.log('数据库迁移完成：添加更新时间字段');
        }

        // teachers.student_ids：班主任绑定的学生列表，与旧排课表无关，任何时候都要保证存在
        const teacherStudentIdsResult = await db.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'teachers'
              AND column_name = 'student_ids'
        `);
        if (teacherStudentIdsResult.rows.length === 0) {
            await db.query(`ALTER TABLE teachers ADD COLUMN IF NOT EXISTS student_ids VARCHAR(500)`);
            await db.query(`COMMENT ON COLUMN teachers.student_ids IS '关联学生ID列表 (逗号分隔)'`);
            logger.log('数据库迁移完成：添加 teachers.student_ids 字段');
        }

        // ↓↓↓ 以下针对旧排课表 course_arrangement 的迁移块只在该表仍存在时执行。
        // 排课运行时已全量迁到 course_sessions（见 migrations-course-sessions.js），旧表按计划
        // 阶段 7 改名归档；改名后这些 ALTER 会硬报错，而它们与下方 holidays / feedbacks /
        // ai_config / nickname / availability 等迁移共用一个 catch，报错会把后面的语句一起跳过。
        // 因此统一用一次探测门控，等旧表 DROP 后整块删除即可。
        const hasLegacyArrangement = await tableExists('course_arrangement');

        if (hasLegacyArrangement) {
            // 添加 course_arrangement 的费用字段
            const feesResult = await db.query(`
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'course_arrangement'
                  AND column_name = 'transport_fee'
            `);

            if (feesResult.rows.length === 0) {
                await db.query(`ALTER TABLE course_arrangement ADD COLUMN IF NOT EXISTS transport_fee DECIMAL(10,2) DEFAULT 0`);
                await db.query(`ALTER TABLE course_arrangement ADD COLUMN IF NOT EXISTS other_fee DECIMAL(10,2) DEFAULT 0`);
                await db.query(`COMMENT ON COLUMN course_arrangement.transport_fee IS '交通费'`);
                await db.query(`COMMENT ON COLUMN course_arrangement.other_fee IS '其他费用'`);
                logger.log('数据库迁移完成：添加 transport_fee, other_fee 字段');
            }

            // 让 transport_fee / other_fee 能区分「未填写」(NULL) 与「填写 0」(0)
            // 列本身无 NOT NULL，仅移除 DEFAULT 0：新排课默认 NULL = 未填写；
            // 用户主动「清除费用」仍显式写入 0，与从未填写区分。幂等。
            const feeDefaultResult = await db.query(`
                SELECT column_name, column_default
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'course_arrangement'
                  AND column_name IN ('transport_fee', 'other_fee')
            `);
            const needsDropDefault = (feeDefaultResult.rows || []).some(r => r.column_default !== null && r.column_default !== 'NULL');
            if (needsDropDefault) {
                await db.query(`ALTER TABLE course_arrangement ALTER COLUMN transport_fee DROP DEFAULT`);
                await db.query(`ALTER TABLE course_arrangement ALTER COLUMN other_fee DROP DEFAULT`);
                logger.log('数据库迁移完成：transport_fee/other_fee 移除默认值（NULL=未填写，0=已填0）');
            }

            // is_temp / family_participants 曾由 scripts/migrate.js 手工补过。生产实测
            // （2026-10-08）course_arrangement 表已不存在、活代码除本块外无人引用它，
            // 因此不再在此追加 DDL：整个 hasLegacyArrangement 块属待清理死码。

            // 检查是否需要添加 fee_audit_logs 表（schedule_id 外键指向 course_arrangement，
            // 所以它与旧表同生共死；新表的对应审计表是 session_fee_audit_logs）
            const feeAuditTableResult = await db.query(`
                SELECT table_name
                FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 'fee_audit_logs'
            `);

            if (feeAuditTableResult.rows.length === 0) {
                await db.query(`
                    CREATE TABLE public.fee_audit_logs (
                        id SERIAL PRIMARY KEY,
                        schedule_id INTEGER NOT NULL REFERENCES public.course_arrangement(id) ON DELETE CASCADE,
                        operator_id INTEGER NOT NULL,
                        operator_role VARCHAR(20) NOT NULL,
                        old_transport_fee DECIMAL(10,2) DEFAULT 0,
                        new_transport_fee DECIMAL(10,2) DEFAULT 0,
                        old_other_fee DECIMAL(10,2) DEFAULT 0,
                        new_other_fee DECIMAL(10,2) DEFAULT 0,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                    )
                `);
                await db.query(`CREATE INDEX idx_fee_audit_logs_schedule ON public.fee_audit_logs(schedule_id)`);
                await db.query(`CREATE INDEX idx_fee_audit_logs_operator ON public.fee_audit_logs(operator_id, operator_role)`);
                await db.query(`COMMENT ON TABLE public.fee_audit_logs IS '排课费用修改审计日志表'`);
                logger.log('数据库迁移完成：添加 fee_audit_logs 表');
            }
        }

        // 检查是否需要添加 holidays 表
        const holidaysTableResult = await db.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name = 'holidays'
        `);

        if (holidaysTableResult.rows.length === 0) {
            await db.query(`
                CREATE TABLE public.holidays (
                    id SERIAL PRIMARY KEY,
                    year INTEGER NOT NULL,
                    type VARCHAR(20) NOT NULL,
                    label VARCHAR(100) NOT NULL,
                    start_date DATE NOT NULL,
                    end_date DATE NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await db.query(`CREATE INDEX idx_holidays_year ON public.holidays(year)`);
            await db.query(`COMMENT ON TABLE public.holidays IS '节假日/调休补班配置表'`);
            logger.log('数据库迁移完成：添加 holidays 表');
        }

        // 检查是否需要添加 feedbacks 表（用户反馈/Bug 报告/新功能需求）
        const feedbacksTableResult = await db.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name = 'feedbacks'
        `);

        if (feedbacksTableResult.rows.length === 0) {
            await db.query(`
                CREATE TABLE public.feedbacks (
                    id SERIAL PRIMARY KEY,
                    type VARCHAR(20) NOT NULL,
                    priority VARCHAR(10) NOT NULL DEFAULT 'medium',
                    title VARCHAR(120) NOT NULL,
                    description TEXT NOT NULL,
                    status VARCHAR(20) NOT NULL DEFAULT 'open',
                    submitter_id INTEGER,
                    submitter_role VARCHAR(20),
                    submitter_name VARCHAR(80),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await db.query(`CREATE INDEX idx_feedbacks_status ON public.feedbacks(status)`);
            await db.query(`CREATE INDEX idx_feedbacks_submitter ON public.feedbacks(submitter_id, submitter_role)`);
            await db.query(`COMMENT ON TABLE public.feedbacks IS '用户反馈/Bug/新功能需求表'`);
            logger.log('数据库迁移完成：添加 feedbacks 表');
        }

        // Migration: Add nickname column to teachers, students and administrators
        const nicknameTables = ['teachers', 'students', 'administrators'];
        for (const table of nicknameTables) {
            const nicknameResult = await db.query(`
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = '${table}'
                  AND column_name = 'nickname'
            `);
            if ((nicknameResult.rows || []).length === 0) {
                await db.query(`ALTER TABLE ${table} ADD COLUMN nickname VARCHAR(50)`);
                logger.log(`[Migration] Added nickname column to ${table}`);
            }
        }

        // 检查是否需要添加 ai_config 表（AI 运行时配置持久化）
        // 替代老旧的「运行时读写 .env 文件」方案：该方案在 Vercel 等 Serverless
        // 环境下会因 /var/task/.env 不存在而崩溃（ENOENT），且只读文件系统 +
        // 实例无状态导致修改无法跨请求生效。改用数据库单行持久化。
        const aiConfigTableResult = await db.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name = 'ai_config'
        `);

        if (aiConfigTableResult.rows.length === 0) {
            await db.query(`
                CREATE TABLE public.ai_config (
                    id INTEGER PRIMARY KEY DEFAULT 1,
                    provider VARCHAR(50) NOT NULL DEFAULT 'deepseek',
                    protocol VARCHAR(20) NOT NULL DEFAULT 'openai',
                    api_key TEXT,
                    base_url TEXT,
                    model VARCHAR(100),
                    timeout INTEGER NOT NULL DEFAULT 30000,
                    max_tokens INTEGER NOT NULL DEFAULT 8000,
                    enabled BOOLEAN NOT NULL DEFAULT false,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await db.query(`COMMENT ON TABLE public.ai_config IS 'AI 运行时配置（管理后台动态切换模型，持久化以跨 Serverless 实例生效）'`);
            logger.log('数据库迁移完成：添加 ai_config 表');
        }

        if (hasLegacyArrangement) {
            // 费用报销状态：course_arrangement.fee_status 字段 + fee_status_logs 审计表
            const feeStatusColResult = await db.query(`
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'course_arrangement'
                  AND column_name = 'fee_status'
            `);
            if (feeStatusColResult.rows.length === 0) {
                await db.query(`ALTER TABLE course_arrangement ADD COLUMN IF NOT EXISTS fee_status VARCHAR(32) DEFAULT 'draft'`);
                await db.query(`CREATE INDEX IF NOT EXISTS idx_ca_fee_status_date ON course_arrangement(fee_status, class_date)`);
                await db.query(`COMMENT ON COLUMN course_arrangement.fee_status IS '费用报销状态: draft 待提交 / teacher_submitted 待审核 / admin_submitted 已审核 / reimbursed 已报销 / returned 已退回 / reimbursement_returned 退回报销'`);
                logger.log('数据库迁移完成：添加 course_arrangement.fee_status 字段');
            }
            // 确保 CHECK 约束覆盖最新枚举（先删后建，幂等；兼容已部署旧约束）
            await db.query(`ALTER TABLE course_arrangement DROP CONSTRAINT IF EXISTS chk_ca_fee_status`);
            await db.query(`ALTER TABLE course_arrangement ADD CONSTRAINT chk_ca_fee_status CHECK (fee_status IN (${SQL_LIST(FEE_STATUSES)}))`);

            // 修复历史列宽不足：'reimbursement_returned' 共 22 字符，早期 VARCHAR(20) 会导致
            // 退回报销 UPDATE 直接报错、审计写入静默失败。加宽到 32（幂等，仅对旧库生效）。
            const narrowFeeCols = await db.query(`
                SELECT table_name, column_name
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND data_type = 'character varying'
                  AND character_maximum_length IS NOT NULL
                  AND character_maximum_length < 32
                  AND (
                        (table_name = 'course_arrangement' AND column_name = 'fee_status')
                     OR (table_name = 'fee_status_logs' AND column_name IN ('old_status', 'new_status'))
                      )
            `);
            for (const col of narrowFeeCols.rows || []) {
                await db.query(`ALTER TABLE ${col.table_name} ALTER COLUMN ${col.column_name} TYPE VARCHAR(32)`);
                logger.log(`[Migration] ${col.table_name}.${col.column_name} 加宽为 VARCHAR(32)（容纳 reimbursement_returned）`);
            }

            const feeStatusLogResult = await db.query(`
                SELECT table_name
                FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 'fee_status_logs'
            `);
            if (feeStatusLogResult.rows.length === 0) {
                await db.query(`
                    CREATE TABLE public.fee_status_logs (
                        id SERIAL PRIMARY KEY,
                        schedule_id INTEGER NOT NULL REFERENCES public.course_arrangement(id) ON DELETE CASCADE,
                        old_status VARCHAR(32),
                        new_status VARCHAR(32) NOT NULL,
                        operator_id INTEGER,
                        actor_type VARCHAR(20) NOT NULL DEFAULT 'admin',
                        note TEXT,
                        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                    )
                `);
                await db.query(`CREATE INDEX IF NOT EXISTS idx_fee_status_logs_sid ON public.fee_status_logs(schedule_id)`);
                await db.query(`COMMENT ON TABLE public.fee_status_logs IS '费用状态流转审计日志（可分辨 admin/headteacher/teacher 操作身份）'`);
                logger.log('数据库迁移完成：添加 fee_status_logs 表');
            }
        }

        // 权限落地（Phase 1）：availability 两表增加 created_by 创建者追踪。
        // L3 操作员的数据范围过滤依赖此列（仅自己创建 + 无主存量全员可见）。幂等。
        const availabilityOwnerTables = ['teacher_daily_availability', 'student_daily_availability'];
        for (const table of availabilityOwnerTables) {
            const ownerColResult = await db.query(`
                SELECT column_name
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = '${table}'
                  AND column_name = 'created_by'
            `);
            if ((ownerColResult.rows || []).length === 0) {
                await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS created_by INTEGER`);
                // 管理员被删时不级联清理可用性数据，置空即可（NO ACTION 默认行为）
                try {
                    await db.query(`ALTER TABLE ${table} ADD CONSTRAINT fk_${table}_created_by FOREIGN KEY (created_by) REFERENCES administrators(id) ON UPDATE CASCADE`);
                } catch (fkErr) {
                    // 约束已存在或创建失败不阻断迁移（列已就位即可）
                    logger.warn(`[Migration] ${table} created_by 外键创建跳过:`, fkErr.message);
                }
                await db.query(`CREATE INDEX IF NOT EXISTS idx_${table}_created_by ON ${table}(created_by)`);
                logger.log(`[Migration] ${table} 增加 created_by 列（权限级别数据范围过滤）`);
            }
        }

        // 标记放在最后：中途任何一条报错都不写标记，下次启动重跑（全部语句都是幂等的）
        await markApplied(LEGACY_SCHEMA_KEY);
        logger.log(`数据库迁移完成：${LEGACY_SCHEMA_KEY}（后续启动只查一次版本标记）`);

    } catch (error) {
        logger.error('数据库迁移失败:', db.describeError(error));
        // 不要因为迁移失败而中断应用启动
    }
}

module.exports = runDatabaseMigrations;

// ── CLI 入口（`npm run migrate`）─────────────────────────────────────────────
//
// 放在本文件里而不是 scripts/ 下，是因为 scripts/ 不入库（仓库只收部署必需文件），
// 而 `npm run migrate` 必须在干净检出后也能用。只有「直接运行」才进这段：
// 被 app.js require 时 require.main !== module，立即跳过。
//
// 为什么要独立入口：app.js 现在【本地形态默认不迁移】（本机 .env 常指向生产库，
// 起服务 = 对生产库跑 DDL），要迁移就得显式跑本命令；部署形态仍在启动时自动迁移。
if (require.main === module) {
    require('dotenv').config();
    (async () => {
        if (!process.env.DATABASE_URL) {
            console.error('迁移失败：未配置 DATABASE_URL');
            process.exit(1);
        }
        let host = null;
        try { host = new URL(process.env.DATABASE_URL).hostname; } catch (_) { /* 无法解析时按非本地处理 */ }
        const isLocal = !host || /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/.test(host);
        const forced = process.argv.includes('--yes') || process.argv.includes('--force');
        console.log(`[migrate] 目标数据库: ${host || '(无法解析 DATABASE_URL)'}`);
        if (!isLocal && !forced) {
            if (!process.stdin.isTTY) {
                console.error('[migrate] 拒绝在非交互环境对非本地库执行迁移；确认无误请加 --yes');
                process.exit(1);
            }
            const readline = require('readline');
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            const answer = await new Promise((resolve) =>
                rl.question(`[migrate] 这将修改 ${host}（可能是生产库）。输入 yes 继续: `, resolve));
            rl.close();
            if (answer.trim().toLowerCase() !== 'yes') {
                console.error('[migrate] 已取消');
                process.exit(1);
            }
        }
        try {
            await runDatabaseMigrations();
            console.log('[migrate] 完成');
            process.exit(0);
        } catch (err) {
            console.error('[migrate] 失败:', db.describeError(err));
            process.exit(1);
        }
    })();
}
