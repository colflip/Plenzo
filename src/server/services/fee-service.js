/**
 * fee-service.js —— 费用子域共享逻辑层（D1-5）
 *
 * 集中 admin / teacher 两端共用的费用金额解析、费用更新（含审计）与
 * 费用报销状态机流转逻辑。控制器负责：请求校验、权限/范围约束、HTTP 封装；
 * 本层负责数据访问契约与业务规则（金额归一、状态机校验、审计写入、范围授权）。
 *
 * 设计约定：
 * - 纯函数（parseFeeAmount / checkScheduleScope）零副作用，可单测；
 * - 事务方法接受 `tx`（事务内查询函数），由控制器负责事务边界；
 * - SQL 逐字沿用原控制器实现，保证行为一致、零回归。
 */

const SchemaHelper = require('../utils/schema-helper');
const feeAmountUtil = require('../utils/fee-amount');
const courseSessionService = require('./course-session-service');
const { validateFeeStatusTransition, writeFeeStatusLog, writeBatchFeeStatusLogs, resolveAutoFeeStatus } = require('../utils/fee-status');
const logger = require('../utils/logger');
const { AppError } = require('../middleware/error');

/**
 * 费用业务规则抛错的中文消息与机器码对照表。
 * 消息表与抛错点放在同一个文件：控制器需要稳定的 code/statusCode 才能产出
 * canonical 错误信封，而这些规则归本层所有，放一起才不会两边漂移。
 */
const FEE_ERROR_RULES = [
    [/包含负数费用/, 'BAD_REQUEST', 400],
    [/不在您管理的班级范围内|不属于您/, 'FORBIDDEN', 403],
    [/未能定位到任何有效的排课记录/, 'RESOURCE_NOT_FOUND', 404]
];

/**
 * 把费用业务的错误归一成带机器码的 AppError。
 * 已是结构化错误（AppError / 带 pg code）的原样返回，未知错误也原样返回，
 * 交给全局 errorHandler 处理——不在这里把未知异常吞成 500。
 * @param {Error} error
 * @returns {Error}
 */
function toCanonicalFeeError(error) {
    if (!error || error.statusCode || error.code) return error;
    const hit = FEE_ERROR_RULES.find(([re]) => re.test(error.message || ''));
    if (!hit) return error;
    return new AppError({ code: hit[1], statusCode: hit[2], message: error.message, cause: error });
}

/**
 * 费用金额归一（委托 utils/fee-amount 的唯一实现）。
 * 空值/未传 → null（NULL，表示未填）；合法数字 → number；**非法 → 400 明确拒绝**。
 *
 * 过去这里用 parseFloat，异形输入会被静默改写成另一个数或直接变成 null：
 *   '1,000' → 1、'100元' → 100、'Infinity' → 最终落成 null（=「未填」，钱消失了）。
 * 本项目的规则是「手填金额按原样读取」，所以宁可拒绝，也不猜一个值入库。
 * 保留 null 与 0 的语义差异（未填 vs 主动填 0）。
 */
function parseFeeAmount(val) {
    const parsed = feeAmountUtil.parseFeeAmount(val);
    if (!parsed.ok) {
        throw new AppError({
            code: 'VALIDATION_FAILED',
            statusCode: 400,
            message: `费用金额无效：${parsed.reason}`
        });
    }
    return parsed.value;
}

/**
 * 本次提交是否「填写了费用」：交通 / 其他任一非 null 即视为填写（0 = 主动填 0，算填写）。
 * 决定「保存并提交」是否触发状态流转：批量弹窗会带上范围内全部课时（未填写的为 null），
 * 只有本次填写的记录才应改状态，留空 / 清除的记录保持原状态不动。
 */
function hasFilledFee(tFee, oFee) {
    return tFee !== null || oFee !== null;
}

/**
 * 排课范围授权（领域规则，集中此处以便 admin/teacher 复用）：
 * - admin：无限制；
 * - headteacher：仅能操作绑定学生（actor.studentIds）—— 场次里任一学生在名下即通过；
 * - teacher：仅能操作本人的教师 pair。
 * 入参 `pair` 是 { session, teacher }（场次行 + 该教师 pair）。
 * 返回 null 表示通过；返回字符串表示越权原因（供控制器 403 / service 跳过）。
 */
function checkScheduleScope(actor, pair, id) {
    if (!actor || actor.actorType === 'admin') return null;
    const session = pair && pair.session ? pair.session : pair;
    const teacher = pair && pair.teacher ? pair.teacher : null;

    if (actor.actorType === 'headteacher') {
        const bound = actor.studentIds || [];
        const inScope = (session.students || []).some(s => bound.includes(Number(s.student_id)));
        if (!inScope) return `排课 ID ${id} 不在您管理的班级范围内`;
        return null;
    }
    // teacher：只能碰自己那个 pair
    if (!teacher || Number(teacher.teacher_id) !== Number(actor.id)) {
        return `排课 ID ${id} 不属于您`;
    }
    return null;
}

/** 从场次里取出某个教师 pair；uid 缺省时若本场只有一位教师就用那一位 */
function locateTeacherPair(session, teacherUid) {
    const teachers = (session && session.teachers) || [];
    if (teacherUid) return teachers.find(t => String(t.uid) === String(teacherUid)) || null;
    return teachers.length === 1 ? teachers[0] : null;
}

/**
 * 教师 pair 上的逐学生金额映射 `fees`：`{ "<学生 pair uid>": { transport_fee, other_fee } }`。
 * 钱由老师/管理员一格一格手填，系统只读不摊 —— 这一格存的就是「这位老师这一趟、这位学生那份」。
 * 形状不合法（老数据没有这个键、或不是对象）一律当「没有」，回落到整趟一笔金额。
 */
function studentFeesOf(pair) {
    const fees = pair && pair.fees;
    return fees && typeof fees === 'object' && !Array.isArray(fees) ? fees : {};
}

/**
 * 某位学生在某趟里的生效金额：有自己的条目就只认它，否则回落到整趟一笔。
 * 与视图 v_session_pairs 的 transport_fee/other_fee 同口径，两处口径必须一致。
 */
function effectiveFeeOf(pair, studentUid) {
    const entry = studentUid != null ? studentFeesOf(pair)[String(studentUid)] : null;
    const src = entry && typeof entry === 'object' ? entry : (pair || {});
    return { transport_fee: src.transport_fee ?? null, other_fee: src.other_fee ?? null };
}

/** 合并出写入用的 fees 映射：只替换这一位学生那份，别人填好的不动 */
function withStudentFee(pair, studentUid, tFee, oFee) {
    return {
        ...studentFeesOf(pair),
        [String(studentUid)]: { transport_fee: tFee, other_fee: oFee }
    };
}

/**
 * 原地重建教师 pair 的若干键（费用 / 费用状态共用）。
 * 与状态路径同形：一条语句、按 uid 匹配、EXISTS 守卫、ORDER BY ord 保序，
 * 结构上改不到别的 pair、也改不到别的字段。
 */
function buildPairPatchSql(keys) {
    // jsonb_set 逐键嵌套：jsonb_set(jsonb_set(e,'{a}',$3),'{b}',$4)
    let expr = 'e';
    keys.forEach((k, i) => {
        expr = `jsonb_set(${expr}, '{${k}}', $${i + 3}::jsonb)`;
    });
    return `
        UPDATE course_sessions cs
           SET teachers = (
                 SELECT jsonb_agg(CASE WHEN e->>'uid' = $2 THEN ${expr} ELSE e END ORDER BY ord)
                   FROM jsonb_array_elements(cs.teachers) WITH ORDINALITY AS a(e, ord)),
               updated_at = CURRENT_TIMESTAMP
         WHERE cs.id = $1
           AND EXISTS (SELECT 1 FROM jsonb_array_elements(cs.teachers) x WHERE x->>'uid' = $2)`;
}

const asJsonb = (v) => JSON.stringify(v === undefined ? null : v);

/**
 * 逐学生金额写入：一条 UPDATE 把这一格的钱写进 `teachers[i].fees[学生 uid]`，
 * 同时把该教师 pair 的「整趟一笔」两个金额清空 —— 这一趟从「一笔钱盖全场学生」
 * 转成「每人各填各的」，之后合计按学生逐份相加，不再按 (场次, 老师) 折叠。
 *
 * 参数：$1 场次 id、$2 教师 uid、$3 费用状态（可空=不改）、$4 该 pair 的新 fees 映射
 *       （整趟金额在 JS 侧算好后一并清空，SQL 不再单独处理）
 *
 * 【关键】整趟金额清空前，先把它复制到**还没填格的学生**：
 * 这一趟从「一笔钱盖全场学生」转成「每人各填各的」时，只填了一格就清空整趟，
 * 会让还没填格的学生读到 fee_scope='pair' + 金额 NULL —— 他们的那一份凭空消失
 * （报销单上整行不见）。所以：
 *   · 已经填过自己格子的学生 → 保留他填的值（用户填多少就是多少，系统不代改）；
 *   · 还没填格的学生 → 继承原来的整趟金额；
 *   · 然后才清空整趟金额。
 *
 * 映射在 JS 侧算好（spreadFeesToStudents），SQL 只做整体替换 —— 一次远程往返。
 */
function buildStudentFeePatchSql() {
    return `
        UPDATE course_sessions cs
           SET teachers = (
                 SELECT jsonb_agg(
                     CASE WHEN e->>'uid' = $2
                          THEN jsonb_set(
                                 jsonb_set(
                                   jsonb_set(
                                     jsonb_set(
                                       jsonb_set(
                                         e, '{fees}', $4::jsonb),
                                     -- 整趟金额清空（已在 JS 侧分摊到未填格的学生）
                                     '{transport_fee}', 'null'::jsonb),
                                   '{other_fee}', 'null'::jsonb),
                                 -- $3 为空时保持原值（两个都是 NULL 时 jsonb_set 等于不动这一键）
                                 '{fee_status}', COALESCE(to_jsonb($3::text), e -> 'fee_status'))
                          ELSE e END
                   ORDER BY ord)
                   FROM jsonb_array_elements(cs.teachers) WITH ORDINALITY AS a(e, ord)),
               updated_at = CURRENT_TIMESTAMP
         WHERE cs.id = $1
           AND EXISTS (SELECT 1 FROM jsonb_array_elements(cs.teachers) x WHERE x->>'uid' = $2)`;
}

/**
 * 把「这一趟一笔」的金额摊进每个还没填格的学生格。
 *
 * 为什么不直接在 SQL 里做：分摊需要「谁已经填过自己的格子」这一判断，
 * 在 SQL 的 jsonb_set 嵌套里写出来极难读且易错（曾经就写错成无条件置 null）。
 * 这里在 JS 里算好整个 fees 映射，SQL 只做一次整体替换。
 *
 * @param {object} pair - 教师 pair（含 fees 映射与整趟金额）
 * @param {Array} studentUids - 本场全部学生的 uid
 * @param {string} targetUid - 本次要写的那位学生 uid
 * @param {object} targetFees - 本次写入的那位学生的金额对象
 * @returns {object} 新的 fees 映射
 */
function spreadFeesToStudents(pair, studentUids, targetUid, targetFees) {
    const existing = (pair && pair.fees && typeof pair.fees === 'object') ? pair.fees : {};
    const tripTransport = pair && pair.transport_fee != null ? Number(pair.transport_fee) : 0;
    const tripOther = pair && pair.other_fee != null ? Number(pair.other_fee) : 0;
    const next = {};

    for (const uid of studentUids || []) {
        const key = String(uid);
        if (key === String(targetUid)) continue;              // 本次这一格后面单独写
        const filled = existing[key];
        if (filled && typeof filled === 'object') {
            next[key] = filled;                               // 已填过的保留用户填的值
        } else {
            next[key] = { transport_fee: tripTransport, other_fee: tripOther }; // 没填过的继承整趟金额
        }
    }
    next[String(targetUid)] = targetFees;
    return next;
}

/**
 * 在事务内更新一格费用（必要时同步折叠费用报销状态）。
 * 两种口径同一条语句：
 * - 传 `studentUid` → 写「这位老师这一趟、这位学生那份」（`teachers[i].fees[学生 uid]`），
 *   并把该 pair 的整趟一笔金额清空（这一趟转成逐学生）；
 * - 不传 → 写整趟一笔金额（老口径，一笔钱盖全场学生）。
 * 系统只读取、只落库，绝不做分摊：填多少就是多少。
 *
 * 性能契约：**单条 UPDATE 一次完成**。旧实现是「更新金额」+「autoSubmit 再单独
 * 更新 fee_status」两条语句（各一次远程往返 ≈250ms）；这里把 fee_status 并入同一
 * 条更新，两条变一条。审计两行（金额 + 状态）随后并行落地，
 * 失败只告警不阻断（与 recordAudit / writeStatusLogs 同口径）。
 *
 * @param {*} tx 事务内查询函数（controller 传 client.query；无事务时传 db.query）
 * @param {{sessionId:number, teacherUid:string}} target
 * @param {object} opt tFee/oFee 金额；studentUid 非空时按学生写；
 *   targetStatus 非 null 时一并写入 fee_status（null = 保持原状态）
 * @param {object} [opt.pair] 该教师 pair（含整趟金额与已有 fees 映射）。
 *   传了才能把整趟金额分摊给没填格的学生；不传则退回「只写这一格」的老行为。
 * @param {Array} [opt.studentUids] 本场全部学生的 uid（配合 opt.pair 使用）
 */
async function updateScheduleFeesInTx(tx, target, {
    tFee, oFee, studentUid, oldTFee, oldOFee, targetStatus, oldStatus, operatorId, operatorRole,
    pair = null, studentUids = null
}) {
    const sessionId = typeof target === 'object' ? target.sessionId : target;
    const teacherUid = typeof target === 'object' ? target.teacherUid : null;

    if (studentUid != null) {
        // 整趟金额清空前先分摊给没填格的学生 —— 否则他们的那一份会凭空消失。
        // 没有 pair / 学生名单时（老调用方）退回报纸写这一格。
        const feesMap = (pair && Array.isArray(studentUids))
            ? spreadFeesToStudents(pair, studentUids, studentUid, { transport_fee: tFee, other_fee: oFee })
            : { [String(studentUid)]: { transport_fee: tFee, other_fee: oFee } };
        await tx(buildStudentFeePatchSql(), [
            sessionId, String(teacherUid), targetStatus == null ? null : String(targetStatus),
            asJsonb(feesMap)
        ]);
    } else {
        const keys = ['transport_fee', 'other_fee'];
        if (targetStatus != null) keys.push('fee_status');
        const params = [sessionId, String(teacherUid), asJsonb(tFee), asJsonb(oFee)];
        if (targetStatus != null) params.push(asJsonb(targetStatus));
        await tx(buildPairPatchSql(keys), params);
    }

    // 金额审计与状态审计互不依赖，并发落地省一次往返；任一条失败只告警。
    await Promise.all([
        (async () => {
            try {
                await tx(
                    `INSERT INTO session_fee_audit_logs
                     (session_id, teacher_uid, student_uid, operator_id, operator_role,
                      old_transport_fee, new_transport_fee, old_other_fee, new_other_fee)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                    [sessionId, String(teacherUid),
                     studentUid == null ? null : String(studentUid),
                     operatorId, operatorRole, oldTFee, tFee, oldOFee, oFee]
                );
            } catch (e) {
                logger.warn('[fee-service] 费用审计写入跳过:', e.message);
            }
        })(),
        (async () => {
            if (targetStatus == null) return;
            try {
                await writeFeeStatusLog(tx, {
                    sessionId, teacherUid, oldStatus, newStatus: targetStatus,
                    operatorId, actorType: operatorRole || 'admin', note: '保存并提交'
                });
            } catch (e) {
                logger.warn('[fee-service] 费用状态审计写入跳过:', e.message);
            }
        })()
    ]);
    return { updated: true };
}

/**
 * 单个教师 pair 的费用报销状态流转（含状态机校验 + 审计）。
 * 返回 { ok: true, fee_status } 或 { ok: false, error }
 */
async function transitionFeeStatus(tx, { sessionId, teacherUid, id, from, target, note, operatorId, actorType }) {
    const sid = sessionId != null ? sessionId : id;
    const check = validateFeeStatusTransition(actorType, from, target);
    if (!check.ok) {
        return { ok: false, error: check.reason };
    }
    await tx(buildPairPatchSql(['fee_status']), [sid, String(teacherUid), asJsonb(target)]);
    await writeFeeStatusLog(tx, {
        sessionId: sid, teacherUid, oldStatus: from, newStatus: target,
        operatorId, actorType, note
    });
    return { ok: true, fee_status: target };
}

/**
 * 批量费用报销状态流转。
 *
 * 性能约定（不可回退成逐条循环）：Neon HTTP 驱动下每条 SQL 都是一次网络往返（实测 ~300ms），
 * 所以固定 3 步：① 一次批量读场次 → ② Node 内逐 pair 跑状态机与范围授权 → ③ 一次批量写 + 一次批量审计。
 * targets 支持两种写法：`{ session_id, teacher_uid }` 对象，或旧的裸 id（此时取本场唯一教师 pair）。
 * 返回实际生效的 pair 数。
 */
async function batchTransitionFeeStatus(tx, { targetIds, targets, target, note, operatorId, actorType, skipStatus, actor }) {
    const list = Array.isArray(targets) && targets.length ? targets : (targetIds || []);
    if (!Array.isArray(list) || list.length === 0) return 0;

    // 去重：同一 (场次, uid) 二次出现时 from===to 必然被状态机拒绝，不应产生重复审计
    const wanted = new Map();
    for (const item of list) {
        const sid = Number(typeof item === 'object' ? (item.session_id ?? item.id) : item);
        if (!Number.isFinite(sid)) continue;
        const uid = typeof item === 'object' ? (item.teacher_uid || null) : null;
        wanted.set(`${sid}|${uid || ''}`, { sid, uid });
    }
    if (wanted.size === 0) return 0;

    const sessionIds = [...new Set([...wanted.values()].map(v => v.sid))];
    const cur = await tx(
        'SELECT id, teachers, students, version FROM course_sessions '
            // 读快照后要用**整列**覆盖 teachers/students，必须锁住行：
            // 否则并发的一侧（另一批操作，或教师自己保存费用）先落库，
            // 这里就会拿旧快照把它已经写进去的金额静默盖掉并返回 200（审查报告 P1-13）。
            // 锁到事务结束 = 本项目既有的裁定：「FOR UPDATE 让并发下无需 version」
            // （见 jobs/update-schedule-status.js 的同一处理方式）。
            // ORDER BY id 保证多个批次以同一顺序加锁，避免互相死锁。
            + ' WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
        [sessionIds]
    );
    const byId = new Map((cur.rows || []).map(r => [Number(r.id), r]));

    const writes = new Map();   // sessionId → teachers 数组（改完的）
    const auditItems = [];
    for (const { sid, uid } of wanted.values()) {
        const session = byId.get(sid);
        if (!session) continue;
        const teachers = writes.get(sid) || session.teachers || [];
        // uid 为空 → 覆盖本场全部教师 pair（与旧的「按 id 改整行」语义最接近）
        const picks = uid ? teachers.filter(t => String(t.uid) === String(uid)) : teachers;
        let next = teachers;
        for (const pair of picks) {
            if (actor) {
                const scopeMsg = checkScheduleScope(actor, { session, teacher: pair }, sid);
                if (scopeMsg) continue;   // 越权记录跳过，与历史行为一致
            }
            const from = pair.fee_status;
            if (skipStatus && from === skipStatus) continue;
            const check = validateFeeStatusTransition(actorType, from, target);
            if (!check.ok) continue;
            next = next.map(t => (String(t.uid) === String(pair.uid) ? { ...t, fee_status: target } : t));
            auditItems.push({ sessionId: sid, teacherUid: pair.uid, oldStatus: from });
        }
        if (next !== teachers) writes.set(sid, next);
    }
    if (auditItems.length === 0) return 0;

    // 批量写回：一条 UPDATE ... FROM (VALUES ...) 覆盖所有受影响场次
    // updated_by FK 引用 administrators(id)：非 admin 操作者（教师/班主任）的 id 落在不相交的编号段，
    // 若原样写入会触发 23503；因此非 admin 一律写 NULL（前端渲染为「最后修改人：—」）。
    // 归属人可以是管理员或班主任/教师（号段可辨），不再按 admin 折成 NULL
    const updatedBy = courseSessionService.resolveAuditActorId({ id: operatorId, actorType });
    const rows = [...writes.entries()];
    const valueRows = rows.map((_, i) => `($${i * 2 + 2}::int, $${i * 2 + 3}::jsonb)`);
    const params = [updatedBy, ...rows.flatMap(([sid, teachers]) => [sid, JSON.stringify(teachers)])];
    await tx(
        `UPDATE course_sessions cs
            SET teachers = v.teachers, version = cs.version + 1,
                updated_at = CURRENT_TIMESTAMP, updated_by = $1
           FROM (VALUES ${valueRows.join(', ')}) AS v(id, teachers)
          WHERE cs.id = v.id`,
        params
    );
    await writeBatchFeeStatusLogs(tx, {
        items: auditItems, newStatus: target, operatorId, actorType, note
    });
    return auditItems.length;
}

/**
 * 批量更新费用（事务内：解析 + 负数拒绝 + 范围授权 + 无变化跳过 + 写入 + 审计）。
 * 同样压成固定几步往返：一次批量读 → Node 内计算 → 一次批量写 → 一次批量审计。
 * 每项更新可带 `student_uid`：带上就写这一位学生那份（并清掉该 pair 的整趟一笔金额），
 * 不带则写整趟一笔 —— 与单条路径 updateScheduleFeesInTx 同一套口径。
 * autoSubmitActorType：对每条「本次填写了费用」的已授权 pair 执行「保存并提交」自动流转；
 *   留空 / 清除（金额置 null）的不改状态，避免批量弹窗里未填写的同学生课时被连带提交。
 * 返回 { changed, submitted }。
 */
async function batchUpdateScheduleFeesInTx(tx, updates, { actor, operatorId, autoSubmitActorType }) {
    if (!Array.isArray(updates) || updates.length === 0) return { changed: 0, submitted: 0 };

    const norm = updates.map(u => ({
        sessionId: Number(u.session_id ?? u.id),
        teacherUid: u.teacher_uid || null,
        studentUid: u.student_uid || null,
        tFee: parseFeeAmount(u.transport_fee),
        oFee: parseFeeAmount(u.other_fee)
    })).filter(u => Number.isFinite(u.sessionId));

    for (const u of norm) {
        if ((u.tFee !== null && u.tFee < 0) || (u.oFee !== null && u.oFee < 0)) {
            throw new Error(`排课 ID ${u.sessionId} 包含负数费用`);
        }
    }

    const cur = await tx(
        'SELECT id, teachers, students, version FROM course_sessions '
            // 读快照后要用**整列**覆盖 teachers/students，必须锁住行：
            // 否则并发的一侧（另一批操作，或教师自己保存费用）先落库，
            // 这里就会拿旧快照把它已经写进去的金额静默盖掉并返回 200（审查报告 P1-13）。
            // 锁到事务结束 = 本项目既有的裁定：「FOR UPDATE 让并发下无需 version」
            // （见 jobs/update-schedule-status.js 的同一处理方式）。
            // ORDER BY id 保证多个批次以同一顺序加锁，避免互相死锁。
            + ' WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
        [[...new Set(norm.map(u => u.sessionId))]]
    );
    const byId = new Map((cur.rows || []).map(r => [Number(r.id), r]));

    const hasAuditTable = await SchemaHelper.hasTable('session_fee_audit_logs');
    const writes = new Map();
    const feeAudits = [];
    const statusAudits = [];
    let changed = 0;
    let submitted = 0;

    for (const u of norm) {
        const session = byId.get(u.sessionId);
        if (!session) continue;
        const teachers = writes.get(u.sessionId) || session.teachers || [];
        const pair = locateTeacherPair({ teachers }, u.teacherUid);
        if (!pair) continue;

        const scopeMsg = checkScheduleScope(actor, { session, teacher: pair }, u.sessionId);
        if (scopeMsg) throw new Error(scopeMsg);

        let nextPair = { ...pair };

        // 「保存并提交」自动流转：仅对本次填写了费用的那一格
        if (autoSubmitActorType && hasFilledFee(u.tFee, u.oFee)) {
            const target = resolveAutoFeeStatus(autoSubmitActorType, pair.fee_status);
            if (target && validateFeeStatusTransition(autoSubmitActorType, pair.fee_status, target).ok) {
                statusAudits.push({ sessionId: u.sessionId, teacherUid: pair.uid, oldStatus: pair.fee_status, newStatus: target });
                nextPair.fee_status = target;
                submitted++;
            }
        }

        // 本次改的那一格：逐学生就是该学生那份，整趟就是 pair 上的两个金额
        const before = u.studentUid != null
            ? effectiveFeeOf(pair, u.studentUid)
            : { transport_fee: pair.transport_fee ?? null, other_fee: pair.other_fee ?? null };

        // null 安全对比：NULL 与 0 视为不同值（未填 vs 填 0）
        const toNum = (v) => (v === null || v === undefined || v === '' ? null : parseFloat(v));
        const feeChanged = toNum(before.transport_fee) !== u.tFee || toNum(before.other_fee) !== u.oFee;
        if (feeChanged) {
            if (hasAuditTable) {
                feeAudits.push({
                    sessionId: u.sessionId, teacherUid: pair.uid, studentUid: u.studentUid,
                    oldT: before.transport_fee, newT: u.tFee,
                    oldO: before.other_fee, newO: u.oFee
                });
            }
            if (u.studentUid != null) {
                // 整趟一笔 → 逐学生：这一趟的钱改由每人一格，原来的整趟数就此作废。
                // 清空整趟之前先把整趟金额分摊给**还没填格**的学生 ——
                // 否则他们读到 fee_scope='pair' + 金额 NULL，那一份凭空消失。
                nextPair.fees = spreadFeesToStudents(
                    nextPair,
                    (session.students || []).map(s => s.uid),
                    u.studentUid,
                    { transport_fee: u.tFee, other_fee: u.oFee }
                );
                nextPair.transport_fee = null;
                nextPair.other_fee = null;
            } else {
                // 整趟一笔：若该 pair 已有学生格，视图与 effectiveFeeOf 都优先读学生格，
                // 这笔整趟金额就永远看不见 —— 静默无效比报错更糟，明确拒绝。
                const cellKeys = Object.keys(studentFeesOf(nextPair));
                if (cellKeys.length > 0) {
                    throw new AppError({
                        code: 'BAD_REQUEST',
                        statusCode: 400,
                        message: '这一趟已按学生分别填写费用，不能再写「整趟一笔」金额；请按学生逐份填写'
                    });
                }
                nextPair.transport_fee = u.tFee;
                nextPair.other_fee = u.oFee;
            }
            changed++;
        }

        if (feeChanged || nextPair.fee_status !== pair.fee_status) {
            writes.set(u.sessionId, teachers.map(t => (String(t.uid) === String(pair.uid) ? nextPair : t)));
        }
    }

    // 全部跳过：输入有更新但无一命中（session 不存在 / teacher pair 未匹配），抛错让调用方感知
    if (norm.length > 0 && writes.size === 0 && feeAudits.length === 0 && statusAudits.length === 0) {
        throw new Error('未能定位到任何有效的排课记录，请确认 teacher_uid 已正确传递');
    }

    if (writes.size > 0) {
        // 同上：非 admin 操作者写 NULL，避免 updated_by FK 违反 23503
        const updatedBy = courseSessionService.resolveAuditActorId(
            { id: operatorId, actorType: actor && actor.actorType });
        const rows = [...writes.entries()];
        const valueRows = rows.map((_, i) => `($${i * 2 + 2}::int, $${i * 2 + 3}::jsonb)`);
        const params = [updatedBy, ...rows.flatMap(([sid, teachers]) => [sid, JSON.stringify(teachers)])];
        await tx(
            `UPDATE course_sessions cs
                SET teachers = v.teachers, version = cs.version + 1,
                    updated_at = CURRENT_TIMESTAMP, updated_by = $1
               FROM (VALUES ${valueRows.join(', ')}) AS v(id, teachers)
              WHERE cs.id = v.id`,
            params
        );
    }

    if (feeAudits.length > 0) {
        const valueRows = feeAudits.map((_, i) => {
            const b = i * 9;
            return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`;
        });
        await tx(
            `INSERT INTO session_fee_audit_logs
             (session_id, teacher_uid, student_uid, operator_id, operator_role,
              old_transport_fee, new_transport_fee, old_other_fee, new_other_fee)
             VALUES ${valueRows.join(', ')}`,
            feeAudits.flatMap(a => [a.sessionId, a.teacherUid, a.studentUid || null, operatorId, 'teacher_batch', a.oldT, a.newT, a.oldO, a.newO])
        );
    }

    // 状态审计按目标状态分组批量写：resolveAutoFeeStatus 的结果依赖每个 pair 的原状态，
    // 所以不能一把塞进同一个 newStatus；但实际只会有一两个不同的目标状态，
    // 分组后往返次数是「目标状态种数」而不是「pair 数」（每条语句约 250ms）。
    const byTarget = new Map();
    for (const a of statusAudits) {
        if (!byTarget.has(a.newStatus)) byTarget.set(a.newStatus, []);
        byTarget.get(a.newStatus).push({ sessionId: a.sessionId, teacherUid: a.teacherUid, oldStatus: a.oldStatus });
    }
    for (const [newStatus, items] of byTarget) {
        await writeBatchFeeStatusLogs(tx, {
            items, newStatus, operatorId, actorType: autoSubmitActorType, note: '保存并提交'
        });
    }

    return { changed, submitted };
}

module.exports = {
    parseFeeAmount,
    hasFilledFee,
    checkScheduleScope,
    locateTeacherPair,
    effectiveFeeOf,
    withStudentFee,
    buildStudentFeePatchSql,
    buildPairPatchSql,
    updateScheduleFeesInTx,
    transitionFeeStatus,
    batchTransitionFeeStatus,
    batchUpdateScheduleFeesInTx,
    toCanonicalFeeError
};
