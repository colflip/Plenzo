/**
 * 数据转换器
 * 负责数据标准化、类型归一化、格式转换等辅助功能
 */

// 进程内复用同一个 ICU 格式化器（见 formatTimestamp 的说明）
let TIMESTAMP_FORMATTER = null;

const { NON_COUNTABLE_STATUSES } = require('./export-constants');
// 类型别名与折算的唯一实现（与浏览页统计、教师酬劳、图片导出共用）
const TypeConversion = require('../../domain/type-conversion');
const { LIFECYCLE_MAP } = require('../../utils/shared-utils');

/**
 * 「不可计数」的写法全集：这一层拿到的 status 可能是生命周期位本身，也可能是已经翻译过的
 * 中文标签，或旧表遗留的 '0'。清单仍由 NON_COUNTABLE_STATUSES（= shared-utils 的
 * INACTIVE_LIFECYCLES）派生，标签由 LIFECYCLE_MAP 派生，不再手写第三份字面量。
 */
const NON_COUNTABLE_TOKENS = ['0', ...NON_COUNTABLE_STATUSES,
    ...NON_COUNTABLE_STATUSES.map(s => LIFECYCLE_MAP[s]).filter(Boolean)];

class DataTransformer {
    /**
     * 标准化类型键：任意写法（中文 description / 英文 slug / 线上变体）→ 规范类型键
     * 委托给唯一实现，避免本文件再维护一份别名表。
     * @param {string} typeKey - 原始类型键
     * @returns {string|null} trial | visit | half_visit | review | review_record | group | consult | consult_record；未识别返回 null
     */
    static normalizeTypeKey(typeKey) {
        const key = TypeConversion.normalizeTypeKey(typeKey);
        if (key) return key;
        // 兼容旧调用方：未识别时回退为原来的「小写原值」形态（不返回 null）
        return String(typeKey || '').toLowerCase().trim();
    }

    /**
     * 判断是否为可统计的课程（排除已取消、已调整）
     *
     * 课程统计口径（业务裁定）：已取消 / 已调整代表这场课已经不存在了，不进任何计数。
     * 费用口径**相反**，别跟着这里改 —— 课取消了但一趟路可能已经产生，费用要能报销，
     * 所以 schedule-calendar-core.js 的 calculateFees 刻意不过滤生命周期。
     * @param {Object} row - 课程记录
     * @returns {boolean} 是否可统计
     */
    static isCountableSchedule(row) {
        const status = String(row?.status ?? row?.['状态'] ?? '').toLowerCase();
        return !NON_COUNTABLE_TOKENS.includes(status);
    }

    /**
     * 格式化费用值
     * @param {*} val - 费用值
     * @returns {string} 格式化后的费用字符串
     */
    static formatFee(val) {
        if (val === null || val === undefined || val === '' || val === 0 || val === '0') {
            return '/';
        }
        const num = parseFloat(val);
        if (isNaN(num) || num === 0) return '/';
        return String(Math.round(num * 100) / 100);
    }

    /**
     * 格式化日期为 YYYY-MM-DD
     * @param {*} date - 日期对象或字符串
     * @returns {string} 格式化后的日期字符串
     */
    static formatLocaleDate(date) {
        if (!date) return '';
        const d = new Date(date);
        if (isNaN(d.getTime())) return String(date);
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    /**
     * 格式化时间戳为本地时间字符串
     * @param {*} val - 时间戳
     * @returns {string} 格式化后的时间字符串
     *
     * 用模块级缓存的 Intl.DateTimeFormat，而不是每行调一次 `toLocaleString` ——
     * 后者每次都会重新构造 ICU 格式化器。实测 20000 行导出（每行 3 次调用）
     * 这一项就吃掉约 1000ms，是整条导出管线最热的单项。
     * 输出与 `toLocaleString('zh-CN', { hour12: false })` 逐字符一致。
     */
    static formatTimestamp(val) {
        if (!val) return '';
        const date = new Date(val);
        if (isNaN(date.getTime())) return String(val);
        if (!TIMESTAMP_FORMATTER) {
            TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
                year: 'numeric', month: 'numeric', day: 'numeric',
                hour: '2-digit', minute: '2-digit', second: '2-digit',
                hour12: false
            });
        }
        return TIMESTAMP_FORMATTER.format(date);
    }

    /**
     * 清理文件名中的特殊字符
     * @param {string} name - 原始名称
     * @returns {string} 清理后的名称
     */
    static sanitizeFilename(name) {
        if (!name) return '未知';
        return String(name)
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')  // 移除文件系统非法字符
            .replace(/\s+/g, '_')                     // 空格转下划线
            .replace(/\.+/g, '_')                     // 连续点号转下划线
            .slice(0, 50);                            // 限制长度
    }

    /**
     * 生成时间戳 (YYYYMMDDHHMMSS)
     * @returns {string} 时间戳字符串
     */
    static generateTimestamp() {
        const now = new Date();
        // 转换为东八区时间
        const utc8Time = new Date(now.getTime() + 8 * 60 * 60 * 1000);
        const year = utc8Time.getUTCFullYear();
        const month = String(utc8Time.getUTCMonth() + 1).padStart(2, '0');
        const day = String(utc8Time.getUTCDate()).padStart(2, '0');
        const hours = String(utc8Time.getUTCHours()).padStart(2, '0');
        const minutes = String(utc8Time.getUTCMinutes()).padStart(2, '0');
        const seconds = String(utc8Time.getUTCSeconds()).padStart(2, '0');
        return `${year}${month}${day}${hours}${minutes}${seconds}`;
    }

    /**
     * 按日期分组数据
     * @param {Array} rawData - 原始数据
     * @returns {Map} 按日期分组的Map
     */
    static groupDataByDate(rawData) {
        const grouped = new Map();

        rawData.forEach(row => {
            const dateStr = DataTransformer.formatLocaleDate(
                row.date || row.class_date || row.arr_date
            );
            if (!dateStr) return;

            if (!grouped.has(dateStr)) {
                grouped.set(dateStr, []);
            }
            grouped.get(dateStr).push(row);
        });

        return grouped;
    }

    /**
     * 按时间段分组（同一时间段的课程合并）
     * @param {Array} schedules - 课程列表
     * @returns {Array} 分组后的时间段数组
     */
    static groupByTimeSlot(schedules) {
        const slotMap = new Map();

        schedules.forEach(schedule => {
            const startTime = String(schedule.start_time || '').substring(0, 5);
            const endTime = String(schedule.end_time || '').substring(0, 5);
            const key = `${startTime}-${endTime}`;

            if (!slotMap.has(key)) {
                slotMap.set(key, { timeSlot: key, schedules: [] });
            }
            slotMap.get(key).schedules.push(schedule);
        });

        const groups = Array.from(slotMap.values());

        // 按时间段从早到晚排序
        groups.sort((a, b) => {
            const parseSlot = (slot) => {
                const [start] = slot.split('-');
                const [h, m] = start.split(':').map(Number);
                return h * 60 + m;
            };
            return parseSlot(a.timeSlot) - parseSlot(b.timeSlot);
        });

        return groups;
    }
}

module.exports = DataTransformer;
