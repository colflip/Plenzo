/**
 * find_available_slots 工具实现（从 ai-controller 抽出，D1 2026-12-14）。
 *
 * 纯读：查指定师生在 [startDate, endDate] 内的已有排课，按工作时间段找出不冲突的整段。
 * 与写路径分开：这里没有副作用，口径变更不会牵连预览/确认逻辑。
 * 入口仍是 ai-controller 的 executeDataTool('find_available_slots', args, req)，
 * 这里只接收 { userType } 与 args。
 */
'use strict';

const { AppError } = require('../../middleware/error');
const db = require('../../db/db');
const courseSessionService = require('../../services/course-session-service');
const { toDateKey } = require('../../utils/shared-utils');
const { addHours } = require('./datetime');

async function findAvailableSlots(args, { userType } = {}) {
        if (userType !== 'admin') throw new AppError({ code: 'FORBIDDEN', message: '仅管理员可查找时段' });

        const { teacherId, studentId, startDate, endDate, preferredDays, duration = 2 } = args;

        // 三条都只依赖入参，一起发（已有排课的查询原来排在两个校验之后，白等一次往返）
        const [teacher, student, existingSchedules] = await Promise.all([
            db.query('SELECT id, name FROM teachers WHERE id=$1 AND status=1', [teacherId]),
            db.query('SELECT id, name FROM students WHERE id=$1 AND status=1', [studentId]),
            db.query(
                `SELECT class_date, start_time, end_time
                 FROM v_session_pairs
                 WHERE (teacher_id=$1 OR student_id=$2)
                 AND class_date BETWEEN $3 AND $4
                 AND ${courseSessionService.sqlActivePair(null)}
                 ORDER BY class_date, start_time`,
                [teacherId, studentId, startDate, endDate]
            )
        ]);

        if (teacher.rows.length === 0) throw new AppError({ code: 'RESOURCE_NOT_FOUND', message: `教师 ID ${teacherId} 不存在或已禁用` });
        if (student.rows.length === 0) throw new AppError({ code: 'RESOURCE_NOT_FOUND', message: `学生 ID ${studentId} 不存在或已禁用` });

        // 生成日期范围
        // 两端都按本地日历日构造与比较（ISO 日期字符串天然有序）。以前用 new Date('2026-10-11')
        // 会被当成 UTC 零点，在 +08:00 上与本地 getDay()/toISOString() 混用，星期和日期各错位一次。
        const dayCursor = new Date(`${startDate}T00:00:00`);
        const availableSlots = [];

        // 工作时间段定义（可配置）
        const workingHours = [
            { start: '09:00:00', end: '12:00:00' },
            { start: '14:00:00', end: '18:00:00' },
            { start: '19:00:00', end: '22:00:00' }
        ];

        for (let d = dayCursor; toDateKey(d) <= String(endDate).slice(0, 10); d.setDate(d.getDate() + 1)) {
            const dateStr = toDateKey(d);
            const dayOfWeek = d.getDay() === 0 ? 7 : d.getDay(); // 转换为 1-7

            // 如果指定了偏好星期，跳过非偏好日期
            if (preferredDays && preferredDays.length > 0 && !preferredDays.includes(dayOfWeek)) {
                continue;
            }

            // 该日期的已有排课
            const daySchedules = existingSchedules.rows.filter(s =>
                toDateKey(s.class_date) === dateStr
            );

            // 检查每个工作时间段
            for (const period of workingHours) {
                const slotStart = period.start;
                const slotEnd = addHours(period.start, duration);

                // 检查时长是否超出工作时段
                if (slotEnd > period.end) continue;

                // 检查是否与已有排课冲突
                const hasConflict = daySchedules.some(sch => {
                    return !(slotEnd <= sch.start_time || slotStart >= sch.end_time);
                });

                if (!hasConflict) {
                    availableSlots.push({
                        date: dateStr,
                        startTime: slotStart,
                        endTime: slotEnd,
                        dayOfWeek: dayOfWeek
                    });
                }
            }
        }

        return {
            type: 'data_table',
            title: '可用时段',
            data: {
                teacher: teacher.rows[0].name,
                student: student.rows[0].name,
                totalSlots: availableSlots.length,
                slots: availableSlots.slice(0, 20)  // 最多返回20个
            }
        };

}

module.exports = { findAvailableSlots };
