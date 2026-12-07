const logger = require('../utils/logger.js');
/**
 * 学生端控制器
 * @description 处理学生端的个人信息、时间安排、课程管理等操作
 */

const db = require('../db/db');
const { slotToColumn, mapRowToStudentAvailability } = require('../services/availability-service');
const { handleExportError } = require('../middleware/export-error-handler');
const ExportUtils = require('../utils/export-utils');
const SchemaHelper = require('../utils/schema-helper');
const scheduleService = require('../services/schedule-service');
const { pipeline, scheduleQueries } = require('../services/export');
const { successResponse } = require('../utils/response');
const { resolveUserName } = require('../utils/shared-utils');
const { statusToErrorCode } = require('../utils/http-status');
const { AppError, asyncHandler } = require('../middleware/error');


const studentController = {
    /**
     * 获取个人信息
     * @description 返回当前登录学生的基本信息
     */
    async getProfile(req, res, next) {
        try {
            // 动态选择是否返回 status 和 nickname 字段
            let selectCols = 'id, username, name, profession, contact, visit_location, home_address, last_login';
            try {
                const availableCols = await SchemaHelper.getColumns('students', ['status', 'nickname']);
                if (availableCols.has('nickname')) {
                    selectCols += ', nickname';
                }
                if (availableCols.has('status')) {
                    selectCols += ', status';
                }
            } catch (_) { }
            const result = await db.query(
                `SELECT ${selectCols} FROM students WHERE id = $1`,
                [req.user.id]
            );

            if (result.rows.length === 0) {
                throw new AppError({ code: statusToErrorCode(404), statusCode: 404, message: '未找到学生信息' });
            }

            res.json(successResponse(result.rows[0], { requestId: req.requestId }));
        } catch (error) {
            logger.error('获取学生信息错误:', error);
            throw error;
        }
    },

    /**
     * 更新个人信息
     * @description 更新学生的姓名、专业、联系方式等基本信息
     */
    async updateProfile(req, res, next) {
        try {
            const { name, profession, contact, visit_location, home_address, status, nickname } = req.body;

            let sets = ['name = $1', 'profession = $2', 'contact = $3', 'visit_location = $4', 'home_address = $5'];
            let values = [name, profession, contact, visit_location, home_address];
            let vi = 6;
            if (typeof nickname !== 'undefined') {
                sets.push(`nickname = $${vi++}`);
                values.push(nickname || null);
            }
            if (typeof status !== 'undefined') {
                const s = Number(status);
                if (![-1, 0, 1].includes(s)) {
                    throw new AppError({ code: statusToErrorCode(400), statusCode: 400, message: '非法状态值' });
                }
                sets.push(`status = $${vi++}`);
                values.push(s);
            }
            values.push(req.user.id);

            const result = await db.query(
                `UPDATE students
                SET ${sets.join(', ')}
                WHERE id = $${vi}
                RETURNING id, username, name, nickname, profession, contact, visit_location, home_address, status`,
                values
            );

            // UPDATE ... RETURNING 无行返回说明该 id 不存在，不能当作更新成功返回 undefined
            if (!result.rows.length) {
                throw new AppError({ code: statusToErrorCode(404), statusCode: 404, message: '未找到学生信息' });
            }

            try { const { recordAudit } = require('../middleware/audit'); await recordAudit(req, { op: 'update_status', entityType: 'student', entityId: req.user.id, details: { status } }); } catch (_) { }

            res.json(successResponse(result.rows[0], { requestId: req.requestId }));
        } catch (error) {
            logger.error('更新学生信息错误:', error);
            throw error;
        }
    },

    /**
     * 获取时间安排
     * @description 获取指定日期范围内的日常时间安排
     * @param {string} req.query.startDate - 开始日期
     * @param {string} req.query.endDate - 结束日期
     */
    async getAvailability(req, res, next) {
        try {
            const { startDate, endDate } = req.query;
            // 该路由没有 Joi 校验（同组的 POST/DELETE 都有）。缺日期时
            // date BETWEEN NULL AND NULL 恒为 NULL，会静默返回空数组，让人误以为「这期间没安排」。
            if (!startDate || !endDate) {
                throw new AppError({ code: statusToErrorCode(400), statusCode: 400, message: '缺少开始/结束日期' });
            }
            // 返回新的时段字段
            const result = await db.query(
                `SELECT id, date, morning_available, afternoon_available, evening_available
                FROM student_daily_availability
                WHERE student_id = $1
                  AND date BETWEEN $2 AND $3
                ORDER BY date`,
                [req.user.id, startDate, endDate]
            );

            res.json(successResponse(result.rows.map(mapRowToStudentAvailability), { requestId: req.requestId }));
        } catch (error) {
            logger.error('获取时间安排错误:', error);
            throw error;
        }
    },

    /**
     * 高级导出（供直接获取多Sheet Excel文件）
     */
    async advancedExport(req, res) {
        try {
            const studentId = req.user.id;
            const { startDate, endDate } = req.query;
            const out = await pipeline.runRoleScheduleExport({
                startDate,
                endDate,
                userId: studentId,
                userType: 'student',
                studentId,
                exportType: 'student_schedule',
                // req.user 没有 name/username（auth 只注入 id/userType/permissionLevel），
                // 直接读会得到 undefined —— 文件名里没有学生名。解析一次。
                studentName: await resolveUserName(db, 'student', studentId),
                queryRawData: () => scheduleQueries.queryStudentSchedule(startDate, endDate, { student_id: studentId })
            });
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', ExportUtils.buildDownloadDisposition(out.filename, 'schedule-export'));
            res.setHeader('Content-Length', out.buffer.length);
            return res.end(out.buffer);
        } catch (error) {
            return handleExportError(error, req, res);
        }
    },

    // 设置时间安排
    /**
     * 批量设置或更新学生的每日时间安排
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     */
    async setAvailability(req, res, next) {
        try {
            const { availabilityList } = req.body;
            const studentId = req.user.id;

            if (!Array.isArray(availabilityList)) {
                throw new AppError({ code: statusToErrorCode(400), statusCode: 400, message: '无效的数据格式' });
            }

            let updateCount = 0;
            let insertCount = 0;

            await db.runInTransaction(async (client, usePool) => {
                const q = usePool ? db.query : client.query.bind(client);

                // 按日期把同一天的多个时段合并成一行，再用一条多值 UPSERT 写完。
                // 原实现是「每个时段先 UPDATE、rowCount=0 再 INSERT」= 最多 2N 次往返，
                // 远程库每条约 250ms，勾一周三个时段就是 10 秒以上。
                const byDate = new Map();
                for (const item of availabilityList) {
                    const col = slotToColumn(item.timeSlot);
                    if (!col || !item.date) continue;
                    if (!byDate.has(item.date)) byDate.set(item.date, {});
                    byDate.get(item.date)[col] = item.isAvailable === false ? 0 : 1;
                }
                const dates = [...byDate.keys()];
                if (dates.length === 0) return;

                // 读现值：既用来如实返回 updateCount / insertCount，也用来把「本次没提交的时段」
                // 按原值写回 —— 原实现是 `UPDATE SET <单列>`，只动提交的那一列，不能退化成全列覆盖。
                const existing = await q(
                    `SELECT date, morning_available, afternoon_available, evening_available
                       FROM student_daily_availability
                      WHERE student_id = $1 AND date = ANY($2::date[])`,
                    [studentId, dates]
                );
                const asKey = (d) => (d instanceof Date
                    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
                    : String(d).slice(0, 10));
                const current = new Map(((existing && existing.rows) || []).map(r => [asKey(r.date), r]));

                const params = [studentId];
                const tuples = dates.map((date) => {
                    const slots = byDate.get(date);
                    const row = current.get(date) || null;
                    const pick = (col) => (slots[col] !== undefined
                        ? slots[col]
                        : (row ? Number(row[col]) || 0 : 0));
                    params.push(date, pick('morning_available'), pick('afternoon_available'), pick('evening_available'));
                    const n = params.length;
                    if (row) updateCount++; else insertCount++;
                    return `($1, $${n - 3}, $${n - 2}, $${n - 1}, $${n}, '00:00:00', '23:59:00', CURRENT_TIMESTAMP)`;
                });

                // start_time / end_time 是 NOT NULL 且无默认值 —— 原实现的 INSERT 分支漏了这两列，
                // 新日期第一次保存必然 500（只是过去 UPDATE 多半先命中，掩盖了这个洞）。
                // 取值与表内现有行一致（00:00:00 / 23:59:00）。
                await q(
                    `INSERT INTO student_daily_availability
                         (student_id, date, morning_available, afternoon_available, evening_available, start_time, end_time, created_at)
                     VALUES ${tuples.join(', ')}
                     ON CONFLICT (student_id, date) DO UPDATE SET
                         morning_available = EXCLUDED.morning_available,
                         afternoon_available = EXCLUDED.afternoon_available,
                         evening_available = EXCLUDED.evening_available,
                         updated_at = CURRENT_TIMESTAMP`,
                    params
                );
            }, { allowDegraded: true });   // 单条多值 UPSERT 幂等，读现值只用于计数，降级不影响写入语义

            res.json(successResponse({ updateCount, insertCount }, { requestId: req.requestId }));
        } catch (error) {
            logger.error('[setAvailability] 错误:', error);
            throw error;
        }
    },

    /**
     * 删除/清除时间安排
     * @description 将指定时段的可用状态设置为不可用
     * @param {Object} req.body.startDate - 开始日期
     * @param {Object} req.body.endDate - 结束日期
     * @param {Array} req.body.timeSlots - 时段列表
     */
    async deleteAvailability(req, res, next) {
        try {
            const { startDate, endDate, timeSlots, ranges } = req.body;

            // 把要清零的列收集起来，一条 UPDATE 写完（原实现每个时段一条，最多 6 次往返）
            const cols = new Set();
            if (Array.isArray(timeSlots) && timeSlots.length > 0) {
                for (const slot of timeSlots) {
                    const col = slotToColumn(slot);
                    if (col) cols.add(col);
                }
            }
            if (Array.isArray(ranges) && ranges.length > 0) {
                // ranges 仍然兼容，但作为回退：按 start_time 反查时段
                const SLOT_BY_START = { '08:00': 'morning', '13:00': 'afternoon', '18:00': 'evening' };
                for (const r of ranges) {
                    const col = slotToColumn(SLOT_BY_START[r.start_time]);
                    if (col) cols.add(col);
                }
            }
            if (cols.size > 0) {
                // 日期范围必须有：缺了它 SQL 就是 `date BETWEEN NULL AND NULL`，
                // 匹配不到任何行，却照样回报「清掉了 N 个时段」—— 用户以为清干净了，
                // 其实什么都没发生。缺日期直接 400。
                if (!startDate || !endDate) {
                    throw new AppError({
                        code: 'BAD_REQUEST',
                        statusCode: 400,
                        message: '清除时段需要提供开始日期与结束日期'
                    });
                }
                const sets = [...cols].map(c => `${c} = 0`).join(', ');
                const upd = await db.query(
                    `UPDATE student_daily_availability SET ${sets}, updated_at = CURRENT_TIMESTAMP
                      WHERE student_id = $1 AND date BETWEEN $2 AND $3`,
                    [req.user.id, startDate, endDate]
                );
                // 回报**实际更新了多少行**，不是「打算清几列」
                res.json(successResponse({
                    clearedSlots: Number(upd && upd.rowCount ? upd.rowCount : 0),
                    clearedColumns: cols.size
                }, { requestId: req.requestId }));
                return;
            }

            res.json(successResponse({ clearedSlots: 0, clearedColumns: 0 }, { requestId: req.requestId }));
        } catch (error) {
            logger.error('删除时间安排错误:', error);
            throw error;
        }
    },

    /**
     * 获取课程安排
     * @description 获取学生在指定日期范围的课程安排
     * @param {string} req.query.startDate - 开始日期
     * @param {string} req.query.endDate - 结束日期
     * @param {string} req.query.status - 课程状态过滤（可选）
     */
    async getSchedules(req, res) {
        const data = await scheduleService.studentListSchedules(req);
        res.json(successResponse(data, { requestId: req.requestId }));
    },

    /**
     * 获取统计数据 (优化版：直接返回聚合结果)
     * @description 获取学生的课程类型统计和月度课程统计
     * @param {string} req.query.startDate - 开始日期
     * @param {string} req.query.endDate - 结束日期
     */
    async getStatistics(req, res) {
        const data = await scheduleService.studentStatistics(req);
        res.json(successResponse(data, { requestId: req.requestId }));
    },

    /**
     * 获取总览数据
     * @description 获取学生仪表盘总览数据，包括本月课程数、待上课数、已完成课数、今日课程
     */
    async getOverview(req, res) {
        const data = await scheduleService.studentOverview(req);
        res.json(successResponse(data, { requestId: req.requestId }));
    },

    /**
     * 获取数据汇总
     * @description 获取指定日期范围的详细排课记录
     * @param {string} req.query.startDate - 开始日期
     * @param {string} req.query.endDate - 结束日期
     */
    /**
     * 修改密码
     * @description 学生修改登录密码
     * @param {string} req.body.currentPassword - 当前密码
     * @param {string} req.body.newPassword - 新密码
     */
    async changePassword(req, res, next) {
        try {
            const bcrypt = require('bcrypt');
            const { currentPassword, newPassword } = req.body;

            // 验证输入
            if (!currentPassword || !newPassword) {
                throw new AppError({ code: statusToErrorCode(400), statusCode: 400, message: '请提供当前密码和新密码' });
            }

            if (newPassword.length < 6) {
                throw new AppError({ code: statusToErrorCode(400), statusCode: 400, message: '新密码长度不能少于6位' });
            }

            // 获取当前密码哈希
            const result = await db.query(
                'SELECT password_hash FROM students WHERE id = $1',
                [req.user.id]
            );

            if (result.rows.length === 0) {
                throw new AppError({ code: statusToErrorCode(404), statusCode: 404, message: '未找到学生信息' });
            }

            const currentPasswordHash = result.rows[0].password_hash;

            // 验证当前密码
            let isValidPassword = false;
            try {
                isValidPassword = await bcrypt.compare(currentPassword, currentPasswordHash);
            } catch (error) {
                logger.error('密码比较错误:', error);
                throw error; // 保留原始错误，交由全局 errorHandler 按 code 精确映射状态
            }

            if (!isValidPassword) {
                throw new AppError({ code: statusToErrorCode(401), statusCode: 401, message: '当前密码不正确' });
            }

            // 生成新密码哈希
            const salt = await bcrypt.genSalt(10);
            const newPasswordHash = await bcrypt.hash(newPassword, salt);

            // 更新密码
            await db.query(
                'UPDATE students SET password_hash = $1 WHERE id = $2',
                [newPasswordHash, req.user.id]
            );

            // 记录审计
            try {
                const { recordAudit } = require('../middleware/audit');
                await recordAudit(req, {
                    op: 'change_password',
                    entityType: 'student',
                    entityId: req.user.id,
                    details: { success: true }
                });
            } catch (_) {
                // 忽略审计错误
            }

            res.json(successResponse(null, { requestId: req.requestId }));
        } catch (error) {
            logger.error('修改密码错误:', error);
            throw error;
        }
    },

};

// 处理器内部改为 throw 抛错（不再自己调 next），由这里统一包一层：
// Express 4 不会捕获 async 拒绝，不包的话抛出的 AppError 会让请求挂死。
// 包在导出处而不是逐条路由上，避免遗漏任何一条挂载路径。
for (const key of Object.keys(studentController)) {
    if (typeof studentController[key] === 'function') {
        studentController[key] = asyncHandler(studentController[key]);
    }
}

module.exports = studentController;
