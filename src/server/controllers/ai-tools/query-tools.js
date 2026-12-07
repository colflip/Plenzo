/**
 * AI 助手的查询类工具（只读，不改任何数据）。
 *
 * 从 ai-controller.js 抽出来的原因：查询与写入混在一个 1700 行的 switch 里时，
 * 「改一条查询口径」与「改一次写入逻辑」共用同一条代码路径，出事时分不清是谁的问题。
 * 这里把 10 个纯读工具独立成模块，控制器只保留写入类工具与流程编排。
 *
 * 上下文（userType / userId / selfScoped）由调用方传入，模块不依赖控制器内部状态。
 */
const db = require('../../db/db');
const { AppError } = require('../../middleware/error');
const { queryResult, describeScope } = require('./model-and-result');
const { resolveDateTime, getDayOfWeek } = require('./datetime');
const { beijingMonthWindow, beijingCalendarParts, beijingWeekWindow, toBeijingDateKey } = require('../../utils/shared-utils');

/**
 * 课程类型映射的进程内 Promise 缓存。
 *
 * 缓存的是 **Promise** 而不是结果值 —— 只缓存结果时，在 Promise.all 里并发调用
 * 会让每一行都看到空缓存，于是并发发出几十条完全一样的
 * `SELECT name, description FROM schedule_types`（实测最多 50 条），
 * 在连接池小的环境下会把真正的业务查询挤掉。
 */
let courseTypePromise = null;

/**
 * 从数据库加载课程类型映射
 */
async function loadCourseTypeMapping() {
    if (courseTypePromise) return courseTypePromise;
    courseTypePromise = db.query('SELECT name, description FROM schedule_types ORDER BY id;')
        .then(result => {
            const map = {};
            (result.rows || []).forEach(row => { map[row.name] = row.description; });
            return map;
        })
        .catch(error => {
            // 失败不固化结果，下次调用可以重新查询，但当前请求必须看到真实故障。
            courseTypePromise = null;
            throw error;
        });
    return courseTypePromise;
}
const courseSessionService = require('../../services/course-session-service');
const { sqlNotMovedAway } = courseSessionService;
const { STATUS_MAP: STATUS_MAPPING, getStatusLabel: translateStatus, splitStatus } = require('../../utils/shared-utils');

function collapsePairsToSessions(rows) {
    const byId = new Map();
    for (const r of rows || []) {
        const id = Number(r.session_id != null ? r.session_id : r.id);
        let session = byId.get(id);
        if (!session) {
            session = {
                id,
                class_date: r.class_date,
                start_time: r.start_time,
                end_time: r.end_time,
                location: r.location,
                notes: r.notes,
                created_by: r.created_by,
                transport_fee: r.transport_fee,
                other_fee: r.other_fee,
                teachers: [],
                students: []
            };
            byId.set(id, session);
        }
        const tUid = String(r.teacher_uid);
        if (!session.teachers.some(t => t.uid === tUid)) {
            session.teachers.push({
                uid: tUid,
                teacher_id: r.teacher_id,
                teacher_name: r.teacher_name,
                course_type: r.course_type,
                course_type_cn: r.course_type_cn,
                course_type_id: r.course_type_id,
                status: r.status,
                status_code: r.status_code,
                is_record: isRecordCourseType({ name: r.course_type, description: r.course_type_cn })
            });
        }
        const sUid = String(r.student_uid);
        if (!session.students.some(s => s.uid === sUid)) {
            session.students.push({
                uid: sUid,
                student_id: r.student_id,
                student_name: r.student_name,
                family_participants: r.family_participants
            });
        }
    }
    return [...byId.values()].map(session => ({
        ...session,
        teacher_uids: session.teachers.map(t => t.uid),
        teacher_display: formatTeacherDisplay(session.teachers),
        student_display: session.students.map(s => s.student_name).join('、'),
        course_type_cn: [...new Set(session.teachers.map(t => t.course_type_cn))].join('、'),
        active_teachers: session.teachers.filter(t => courseSessionService.isActive(t.status_code))
    }));
}

function isRecordCourseType(type) {
    const name = String((type && type.name) || '');
    const desc = String((type && type.description) || '');
    return /(^|_)record(_|$)/.test(name) || desc.includes('记录');
}

/** 是否线上类型：中文 description 的（线上）/线上前缀、或英文 slug 的 _online 前后缀 */
function isOnlineCourseType(type) {
    const name = String((type && type.name) || '');
    const desc = String((type && type.description) || '');
    return /[（(]线上[)）]|^线上|online/i.test(name) || /[（(]线上[)）]|^线上/.test(desc);
}

/**
 * 同一场课的教师合并成一段显示：普通教师在前、记录教师沉底并标「（记录）」，
 * 线上教师标「(线上)」（线上记录 → 「(线上)（记录）」）。
 * 与卡片、导出文件同一条信息规则：线上信息不能在合并显示里丢。
 */
function formatTeacherDisplay(teachers) {
    const list = Array.isArray(teachers) ? teachers : [];
    const describe = (t) => {
        const type = { name: t.course_type, description: t.course_type_cn };
        const record = t.is_record != null ? !!t.is_record : isRecordCourseType(type);
        const online = !!t.is_online || isOnlineCourseType(type);
        return {
            name: t.teacher_name,
            record,
            text: `${t.teacher_name}${online ? '(线上)' : ''}${record ? '（记录）' : ''}`
        };
    };
    const described = list.map(describe);
    const regular = described.filter(d => !d.record).map(d => d.text);
    const record = described.filter(d => d.record).map(d => d.text);
    return [...regular, ...record].join('、');
}

function toMergedDisplayRow(session, teachers, students) {
    const active = teachers.filter(t => courseSessionService.isActive(t.status_code));
    const chosen = active.length ? active : teachers;
    const lifecycles = [...new Set(chosen.map(t => splitStatus(t.status_code || 'normal.pending').lifecycle))];
    // 一场课的状态就是这一场：各位教师状态一致就照实写，不一致时不替用户挑一位（那会显示成
    // 「已确认」而实际还有人待确认），如实标成多种状态。
    const status = lifecycles.length === 1 ? lifecycles[0] : (lifecycles.length > 1 ? 'mixed' : null);
    return {
        ...session,
        session_id: session.id,
        day_of_week: getDayOfWeek(session.class_date),
        teachers, students,
        teacher_ids: teachers.map(t => t.teacher_id),
        student_ids: students.map(s => s.student_id),
        teacher_name: formatTeacherDisplay(teachers),
        student_name: students.map(s => s.student_name).join('、'),
        course_type_cn: [...new Set(teachers.map(t => t.course_type_cn))].join('、'),
        status,
        status_cn: status ? (status === 'mixed' ? '多种状态' : translateStatus(status)) : ''
    };
}

async function translateCourseType(type) {
    const mapping = await loadCourseTypeMapping();
    return mapping[type] || type;
}

async function executeQueryTool(toolName, args, ctx) {
    const { userType, userId, selfScoped } = ctx;
    switch (toolName) {
        case 'resolve_datetime': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '仅管理员可解析排课时间' });
            const parsed = resolveDateTime(args.text || '');
            const note = parsed.warnings && parsed.warnings.length > 0 ? parsed.warnings.join('；') : '';
            return {
                type: 'data_table',
                title: '时间解析',
                data: {
                    input: args.text || '',
                    resolved: parsed.matched,
                    date: parsed.date,
                    dayOfWeek: parsed.dayOfWeek,
                    weekLabel: parsed.weekLabel,
                    startTime: parsed.startTime,
                    endTime: parsed.endTime,
                    note: note || (parsed.matched ? '' : '解析不完整，请向用户确认缺失信息，不要臆造')
                }
            };
        }

        case 'query_my_statistics': {
            if (userType !== 'student') throw new AppError({ code: 'FORBIDDEN', message: '仅学生可查询学习统计' });

            // 默认查询最近3个月
            const startDate = args.startDate || new Date(new Date().setMonth(new Date().getMonth() - 3)).toISOString().split('T')[0];
            const endDate = args.endDate || new Date().toISOString().split('T')[0];

            const [typeStats, monthlyStats] = await Promise.all([
                db.query(`SELECT st.name as category, st.description as category_cn, COUNT(*) as count
                    FROM v_session_pairs ca
                    JOIN schedule_types st ON ca.type_id=st.id
                    WHERE ca.student_id=$1 AND ca.class_date>=$2 AND ca.class_date<=$3
                    GROUP BY st.name, st.description ORDER BY count DESC`, [userId, startDate, endDate]),
                db.query(`SELECT TO_CHAR(ca.class_date, 'YYYY-MM') as month, COUNT(*) as count
                    FROM v_session_pairs ca
                    WHERE ca.student_id=$1 AND ca.class_date>=$2 AND ca.class_date<=$3
                    GROUP BY month ORDER BY month`, [userId, startDate, endDate])
            ]);

            // 课程类型归一化：大评审 等同 评审（与管理端/教师端/学生端统计口径一致）
            const REVIEW_ALIASES = ['大评审', '大評審', 'big_review', 'bigreview'];
            const isReviewAlias = (l) => {
                const s = String(l == null ? '' : l).trim();
                return REVIEW_ALIASES.includes(s) || REVIEW_ALIASES.includes(s.toLowerCase());
            };
            const mergedTypeStats = [];
            const typeMap = new Map();
            (typeStats.rows || []).forEach(r => {
                const cn = r.category_cn || r.category || '未分类';
                const key = isReviewAlias(cn) ? '评审' : cn;
                if (!typeMap.has(key)) {
                    const entry = { category: key, category_cn: key, count: 0 };
                    typeMap.set(key, entry);
                    mergedTypeStats.push(entry);
                }
                typeMap.get(key).count += parseInt(r.count, 10) || 0;
            });

            return queryResult('chart_data', '学习统计', {
                typeStats: mergedTypeStats,
                monthlyStats: monthlyStats.rows,
                period: { startDate, endDate }
            }, {
                startDate: args.startDate,
                endDate: args.endDate,
                relation: '我的课程统计'
            });
        }

        case 'query_my_schedules': {
            if (userType !== 'teacher' && userType !== 'student') throw new AppError({ code: 'FORBIDDEN', message: '仅教师和学生可查询' });

            const idField = userType === 'teacher' ? 'teacher_id' : 'student_id';
            const joinField = userType === 'teacher' ? 's.name as student_name' : 't.name as teacher_name';
            // 教师端正式接口（schedule-service.teacherListSchedules）默认排除「被调走的
            // 原课」（sqlNotMovedAway）—— AI 侧此前没有这个过滤，会把归档的原课也列出来，
            // 用户在 AI 里看到的课表和正式课表对不上。此处对齐正式接口口径。
            const notMovedAway = courseSessionService.sqlNotMovedAway('ca');

            let query = `SELECT ca.id, ca.session_id, ca.class_date, ca.start_time, ca.end_time,
                        ca.location, ca.teacher_uid, ca.student_uid, ca.status,
                        ${joinField}, st.name as course_type
                        FROM v_session_pairs ca
                        JOIN teachers t ON ca.teacher_id=t.id
                        JOIN students s ON ca.student_id=s.id
                        JOIN schedule_types st ON ca.type_id=st.id
                        WHERE ca.${idField}=$1 AND ${notMovedAway}`;
            const params = [userId];
            let paramCount = 2;

            if (args.startDate) {
                query += ` AND ca.class_date>=$${paramCount++}`;
                params.push(args.startDate);
            }
            if (args.endDate) {
                query += ` AND ca.class_date<=$${paramCount++}`;
                params.push(args.endDate);
            }
            if (args.status) {
                query += ` AND ca.status=$${paramCount++}`;
                params.push(args.status);
            }

            // 取 51 判定 hasMore；个人课表量级小，但口径与 query_schedules 保持一致
            query += ' ORDER BY ca.class_date DESC, ca.start_time DESC LIMIT 51';
            const result = await db.query(query, params);
            const hasMore = result.rows.length > 50;
            if (hasMore) result.rows.length = 50;

            // 翻译课程类型和状态为中文
            const translatedData = await Promise.all(result.rows.map(async row => ({
                ...row,
                course_type_cn: await translateCourseType(row.course_type),
                status_cn: translateStatus(row.status)
            })));

            const scope = {
                startDate: args.startDate,
                endDate: args.endDate,
                status: args.status,
                relation: userType === 'teacher' ? '我的排课（已排除被调走的原课）' : '我的课程（已排除被调走的原课）'
            };

            return queryResult('schedule_list', '我的课程', translatedData, scope, {
                hasMore,
                note: translatedData.length === 0
                    ? `没有找到课程记录（查询条件：${describeScope(scope) || '我的全部课程'}）`
                    : (hasMore ? '匹配的课程超过 50 场，仅显示最近 50 场，请缩小日期范围' : `共 ${translatedData.length} 场课`)
            });
        }

        case 'query_my_overview': {
            if (userType !== 'teacher' && userType !== 'student') throw new AppError({ code: 'FORBIDDEN', message: '仅教师和学生可查询' });

            const idField = userType === 'teacher' ? 'teacher_id' : 'student_id';

            // 6 个计数用一条语句的条件聚合算完（原来是 6 条并发查询，占 6 条连接）。
            // v_session_pairs 是「教师 pair × 学生 pair」的交叉积：一场 2 教师 × 2 学生
            // 的课会占 4 行，直接 COUNT(*) 数的是「人次」不是「场次」。按 DISTINCT
            // session_id 折回场次口径，与教师端正式接口的统计一致。
            // 窗口全部按北京日历算（不用 UTC 的 CURRENT_DATE/EXTRACT）。
            // 参数：$1 = userId、$2 = 北京今天（近7天基准）、$3/$4 = 北京月起/末、$5/$6 = 北京年起/次年起。
            const nowBj = new Date();
            const monthWin = beijingMonthWindow(nowBj);
            const yearStart = `${beijingCalendarParts(nowBj).year}-01-01`;
            const nextYearStart = `${beijingCalendarParts(nowBj).year + 1}-01-01`;
            const todayKey = toBeijingDateKey(nowBj);
            const r = await db.query(`
                SELECT
                    COUNT(DISTINCT session_id) FILTER (WHERE class_date >= $2::date - 7) AS week_count,
                    COUNT(DISTINCT session_id) FILTER (WHERE class_date BETWEEN $3::date AND $4::date) AS month_count,
                    COUNT(DISTINCT session_id) FILTER (WHERE class_date >= $5::date AND class_date < $6::date) AS year_count,
                    COUNT(DISTINCT session_id) FILTER (WHERE status='pending') AS pending_count,
                    COUNT(DISTINCT session_id) FILTER (WHERE status='confirmed') AS confirmed_count,
                    COUNT(DISTINCT session_id) FILTER (WHERE status='cancelled') AS cancelled_count
                  FROM v_session_pairs WHERE ${idField}=$1
            `, [userId, todayKey, monthWin.startDate, monthWin.endDate, yearStart, nextYearStart]);
            const row = (r.rows || [])[0] || {};

            return queryResult('data_table', '我的总览', {
                weekSchedules: parseInt(row.week_count || 0),
                monthSchedules: parseInt(row.month_count || 0),
                yearSchedules: parseInt(row.year_count || 0),
                pending: parseInt(row.pending_count || 0),
                confirmed: parseInt(row.confirmed_count || 0),
                cancelled: parseInt(row.cancelled_count || 0)
            }, { relation: `${userType === 'teacher' ? '我' : '我'}的排课（按场次计，不含人次重复）` });
        }

        case 'query_schedule_stats': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            const { dimension, startDate, endDate } = args;
            let query, params = [];

            if (dimension === 'type') {
                query = `SELECT st.name as category, COUNT(*) as count
                        FROM v_session_pairs ca
                        JOIN schedule_types st ON ca.type_id=st.id
                        WHERE 1=1`;
            } else if (dimension === 'teacher') {
                query = `SELECT t.name as category, COUNT(*) as count
                        FROM v_session_pairs ca
                        JOIN teachers t ON ca.teacher_id=t.id
                        WHERE 1=1`;
            } else {
                query = `SELECT s.name as category, COUNT(*) as count
                        FROM v_session_pairs ca
                        JOIN students s ON ca.student_id=s.id
                        WHERE 1=1`;
            }

            let paramCount = 1;
            if (startDate) {
                query += ` AND ca.class_date>=$${paramCount++}`;
                params.push(startDate);
            }
            if (endDate) {
                query += ` AND ca.class_date<=$${paramCount++}`;
                params.push(endDate);
            }
            // 权限落地：L3 仅统计自己创建 + 无主存量
            if (selfScoped) {
                query += ` AND (ca.created_by=$${paramCount++} OR ca.created_by IS NULL)`;
                params.push(userId);
            }

            query += ' GROUP BY category ORDER BY count DESC LIMIT 20';
            const result = await db.query(query, params);

            const dimensionLabel = dimension === 'type' ? '课程类型' : dimension === 'teacher' ? '教师' : '学生';
            const scope = {
                dimension: dimensionLabel,
                startDate: args.startDate,
                endDate: args.endDate,
                relation: selfScoped ? '自己创建 + 无主存量的排课' : '全部排课'
            };
            return queryResult('chart_data', `按${dimensionLabel}统计`, result.rows, scope, {
                note: result.rows.length
                    ? `按${dimensionLabel}维度统计，共 ${result.rows.length} 组`
                    : `该条件下没有可统计的数据（查询条件：${describeScope(scope) || '无筛选'}）`
            });
        }

        case 'query_students': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            let query = 'SELECT id, name, nickname, profession, status FROM students';
            const params = [];
            const conditions = [];
            let paramCount = 1;

            if (args.status !== undefined) {
                conditions.push(`status=$${paramCount++}`);
                params.push(args.status);
            }

            if (args.name) {
                conditions.push(`name LIKE $${paramCount++}`);
                params.push(`%${args.name}%`);
            }

            if (args.nickname) {
                conditions.push(`nickname LIKE $${paramCount++}`);
                params.push(`%${args.nickname}%`);
            }

            if (conditions.length > 0) {
                query += ' WHERE ' + conditions.join(' AND ');
            }

            query += ' ORDER BY id';
            const result = await db.query(query, params);

            const scope = {
                status: args.status,
                keyword: args.name || args.nickname || '',
                relation: '全校学生'
            };

            return queryResult('data_table', '学生列表', result.rows, scope, {
                note: result.rows.length
                    ? `共 ${result.rows.length} 名学生${describeScope(scope) ? `（${describeScope(scope)}）` : ''}`
                    : `没有匹配的学生${describeScope(scope) ? `（${describeScope(scope)}）` : ''}`
            });
        }

        case 'query_my_students': {
            // 教师专用：只看与自己相关联的学生（有排课记录 ∪ 班主任绑定）。
            // 教师端正式接口本来就没有「全校学生列表」，这里不能比正式 UI 更宽。
            if (userType !== 'teacher') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            const conditions = [];
            const params = [];
            // 占位符编号从 3 起：$1 = teacher_id，$2 = 班主任绑定学生 id 数组
            let paramCount = 3;

            if (args.status !== undefined) {
                conditions.push(`s.status=$${paramCount++}`);
                params.push(args.status);
            }
            if (args.name) {
                conditions.push(`s.name LIKE $${paramCount++}`);
                params.push(`%${args.name}%`);
            }
            if (args.nickname) {
                conditions.push(`s.nickname LIKE $${paramCount++}`);
                params.push(`%${args.nickname}%`);
            }

            const whereSql = conditions.length > 0 ? ' AND ' + conditions.join(' AND ') : '';
            const limitParam = `$${paramCount++}`;

            // 「与我相关」= 与我有排课记录的学生 ∪ 班主任绑定的学生。
            // 排课来源排除被调走的原课（sqlNotMovedAway）—— 与教师端正式接口的
            // 「关联学生」口径一致，否则 AI 会把已调整掉的历史学生也列出来。
            const notMovedAway = courseSessionService.sqlNotMovedAway('ca');
            const { studentIds: boundIds } = await headTeacherService.getBoundStudentIds(userId);
            const result = await db.query(`
                SELECT DISTINCT s.id, s.name, s.nickname, s.profession, s.status
                FROM students s
                WHERE (
                    s.id IN (
                        SELECT DISTINCT ca.student_id
                        FROM v_session_pairs ca
                        WHERE ca.teacher_id = $1 AND ${notMovedAway}
                    )
                    OR s.id = ANY($2::int[])
                )${whereSql}
                ORDER BY s.name
                LIMIT ${limitParam}
            `, [userId, boundIds, ...params, 200]);

            const scope = {
                relation: '与我排课相关联的学生',
                status: args.status,
                keyword: args.name || args.nickname || ''
            };

            return queryResult('data_table', '我关联的学生', result.rows, scope, {
                note: result.rows.length
                    ? `共 ${result.rows.length} 名与你相关联的学生（与你排课相关或你是其班主任）`
                    : '没有与你相关联的学生（既没有排课记录，也没有班主任绑定）'
            });
        }

        case 'query_teachers': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            let query = 'SELECT id, name, profession, status FROM teachers';
            const params = [];
            const conditions = [];
            let paramCount = 1;

            if (args.status !== undefined) {
                conditions.push(`status=$${paramCount++}`);
                params.push(args.status);
            }

            if (args.name) {
                conditions.push(`name LIKE $${paramCount++}`);
                params.push(`%${args.name}%`);
            }

            if (conditions.length > 0) {
                query += ' WHERE ' + conditions.join(' AND ');
            }

            query += ' ORDER BY id';
            const result = await db.query(query, params);

            const scope = {
                status: args.status,
                keyword: args.name || '',
                relation: '全部教师'
            };
            return queryResult('data_table', '教师列表', result.rows, scope, {
                note: result.rows.length
                    ? `共 ${result.rows.length} 位教师`
                    : `没有匹配的教师（查询条件：${describeScope(scope) || '无筛选'}）`
            });
        }

        case 'query_schedules': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            // 一场课一条记录：把 v_session_pairs 的交叉积折回场次，
            // 教师与学生各是带 uid 的名册 —— 改/删要用 uid 指名本场里的哪一位。
            const fromClause = 'FROM v_session_pairs ca ' +
                       'JOIN teachers t ON ca.teacher_id=t.id ' +
                       'JOIN students s ON ca.student_id=s.id ' +
                       'JOIN schedule_types st ON ca.type_id=st.id';
            let whereClause = ' WHERE 1=1';
            const params = [];
            let paramCount = 1;

            if (args.teacherId) {
                whereClause += ` AND ca.teacher_id=$${paramCount++}`;
                params.push(args.teacherId);
            }
            if (args.studentId) {
                whereClause += ` AND ca.student_id=$${paramCount++}`;
                params.push(args.studentId);
            }
            if (args.startDate) {
                whereClause += ` AND ca.class_date>=$${paramCount++}`;
                params.push(args.startDate);
            }
            if (args.endDate) {
                whereClause += ` AND ca.class_date<=$${paramCount++}`;
                params.push(args.endDate);
            }
            if (args.status) {
                whereClause += ` AND ca.status=$${paramCount++}`;
                params.push(args.status);
            }
            // 权限落地：L3 仅见自己创建 + 无主存量
            if (selfScoped) {
                whereClause += ` AND (ca.created_by=$${paramCount++} OR ca.created_by IS NULL)`;
                params.push(userId);
            }

            // 先按「场」分页取最多 50 个 session_id，再回取这些场的全部 pair。
            // 以前 LIMIT 直接挂在这条交叉积查询上：一场 4 位教师 × 1 位学生就占 4 行，
            // 50 行折完只剩约 12 场，模型据此判断「这门课不存在」—— 静默少返回。
            // 取 51 条：第 51 条只用来判定 hasMore，不为省一次 COUNT 查询多发一次远程往返。
            const pageRows = await db.query(
                `SELECT ca.session_id ${fromClause}${whereClause} ` +
                `GROUP BY ca.session_id ` +
                `ORDER BY max(ca.class_date) DESC, max(ca.start_time) DESC LIMIT 51`,
                params
            );
            const pageSessionIds = pageRows.rows.map(r => r.session_id);
            // 命中 51 条说明还有更多；真返回给模型的只有前 50 场
            const hasMore = pageSessionIds.length > 50;
            if (hasMore) pageSessionIds.length = 50;
            const scope = {
                teacherId: args.teacherId,
                studentId: args.studentId,
                startDate: args.startDate,
                endDate: args.endDate,
                status: args.status,
                relation: selfScoped ? '自己创建 + 无主存量的排课' : '全部排课'
            };
            if (!pageSessionIds.length) {
                return queryResult('schedule_list', '排课列表', [], scope, {
                    note: `没有找到排课记录（查询条件：${describeScope(scope) || '无筛选'}）`
                });
            }

            let query = 'SELECT ca.session_id, ca.class_date, ca.start_time, ca.end_time, ' +
                       'ca.location, ca.status, ca.status_code, ca.teacher_uid, ca.student_uid, ' +
                       'ca.teacher_id, ca.student_id, ca.type_id AS course_type_id, ' +
                       'ca.transport_fee, ca.other_fee, ca.fee_status, ca.family_participants, ' +
                       't.name as teacher_name, s.name as student_name, ' +
                       'st.name as course_type, st.description as course_type_cn ' +
                       `${fromClause}${whereClause}` +
                       ` AND ca.session_id = ANY($${paramCount++}::int[])` +
                       ' ORDER BY ca.class_date DESC, ca.start_time DESC';

            // 不把 id 清单 push 回 params：分页那条查询已经把同一个数组交出去了，
            // 事后追加会让这条查询多带一个参数（也让断言看到脏的调用记录）
            const result = await db.query(query, [...params, pageSessionIds]);
            const sessions = collapsePairsToSessions(result.rows);

            // 一场课一行：教师/学生名册原样带出（含 uid），状态取本场在职 pair
            return queryResult('schedule_list', '排课列表', sessions.map(session => {
                    const row = toMergedDisplayRow(session, session.teachers, session.students);
                    return {
                        id: row.id,
                        session_id: row.id,
                        class_date: row.class_date,
                        day_of_week: row.day_of_week,
                        start_time: row.start_time,
                        end_time: row.end_time,
                        location: row.location,
                        teacher_name: row.teacher_name,
                        student_name: row.student_name,
                        course_type_cn: row.course_type_cn,
                        status: row.status,
                        status_cn: row.status_cn,
                        teacher_uids: session.teachers.map(t => t.uid),
                        student_uids: session.students.map(s => s.uid),
                        teachers: session.teachers.map(t => ({
                            uid: t.uid, teacher_id: t.teacher_id, teacher_name: t.teacher_name,
                            course_type: t.course_type, course_type_cn: t.course_type_cn, status: t.status
                        })),
                        students: session.students.map(s => ({
                            uid: s.uid, student_id: s.student_id, student_name: s.student_name,
                            family_participants: s.family_participants
                        }))
                    };
                }), scope, {
                // 截断必须对模型可见：hasMore=true 时它知道还有更多，
                // 回复里要带上「仅显示最近 50 场」（QUERY_RESULT_RULES 第 2 条）
                hasMore,
                note: hasMore
                    ? '匹配的场次超过 50 场，仅显示最近的 50 场；请让用户缩小范围（按日期或指定教师/学生）'
                    : `共 ${sessions.length} 场排课`
            });
        }

        case 'query_overview': {
            if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '权限不足' });

            const scopeSql = selfScoped ? ' AND (created_by=$1 OR created_by IS NULL)' : '';
            const scopeParams = selfScoped ? [userId] : [];
            // 4 个计数压进同一条语句的 subselect：并发也要占 4 条连接，合成一条只花一次往返
            //（bounded 靠 course_sessions 行数限制；month/pending 用 v_session_pairs 展开后
            //   的状态字段，行数上限 = 教师×学生交叉积，库存量安全）
            // 「本月」按北京日历算，不用 UTC 的 CURRENT_DATE（北京 11-01 00:00–08:00 会算成 10 月）。
            // 参数：$1 = actorId（仅 L3）、$2 = 北京月起、$3 = 北京月末。
            const monthWin = beijingMonthWindow(new Date());
            const ovParams = scopeParams.slice();
            const pMonthStart = ovParams.length + 1;
            const pMonthEnd = ovParams.length + 2;
            ovParams.push(monthWin.startDate, monthWin.endDate);
            const r = await db.query(`
                SELECT
                    (SELECT COUNT(*) FROM teachers WHERE status=1) AS teacher_count,
                    (SELECT COUNT(*) FROM students WHERE status=1) AS student_count,
                    (SELECT COUNT(*) FROM v_session_pairs
                      WHERE class_date BETWEEN $${pMonthStart}::date AND $${pMonthEnd}::date${scopeSql}) AS month_schedules,
                    (SELECT COUNT(*) FROM v_session_pairs WHERE status='pending'${scopeSql}) AS pending_schedules
            `, ovParams);
            const row = (r.rows || [])[0] || {};

            return queryResult('data_table', '系统总览', {
                teacherCount: parseInt(row.teacher_count || 0),
                studentCount: parseInt(row.student_count || 0),
                monthSchedules: parseInt(row.month_schedules || 0),
                pendingSchedules: parseInt(row.pending_schedules || 0)
            }, { relation: selfScoped ? '自己创建 + 无主存量的排课' : '全部排课' });
        }
    }
    return null;
}

module.exports = {
    executeQueryTool,
    isRecordCourseType,
    formatTeacherDisplay,
    collapsePairsToSessions,
    toMergedDisplayRow,
    translateCourseType
};
