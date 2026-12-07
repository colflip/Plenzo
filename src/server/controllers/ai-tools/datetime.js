/**
 * AI 助手的时间工具（纯函数，无副作用）。
 *
 * 从 ai-controller.js 抽出来的原因：这些是**确定性日历运算**，与 LLM 调用、
 * 数据库、SSE 都无关，却曾和 1700 行的 executeDataTool 挤在同一个文件里，
 * 让「改一句时间解析」与「改一次工具执行」变成同一件事的风险。
 *
 * 时间基准一律 Asia/Shanghai（排课的业务时区），与 shared-utils 的北京日历一致。
 */

const DEFAULT_PERIODS = {
    上午: { startTime: '09:00:00', endTime: '12:00:00' },
    下午: { startTime: '14:00:00', endTime: '17:00:00' },
    晚上: { startTime: '19:00:00', endTime: '21:30:00' }
};

function getDayOfWeek(dateStr) {
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    // 用 UTC 分量做纯日历运算，避免进程时区（Vercel/Render 默认 UTC）把
    // "上海零点(+08:00)" 算回前一天而使星期整体 -1。
    const [y, m, d] = String(dateStr).split('-').map(Number);
    return days[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function addHours(timeStr, hours) {
    const [h, m, s] = timeStr.split(':').map(Number);
    const totalMinutes = h * 60 + m + hours * 60;
    const newH = Math.floor(totalMinutes / 60);
    const newM = totalMinutes % 60;
    return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}:${String(s || 0).padStart(2, '0')}`;
}

function computeDateContext() {
    const now = new Date();
    // 先取上海时区的“今天”字符串（正确的 YYYY-MM-DD），再基于它做纯日历运算。
    // 关键：不要 new Date(now.toLocaleString(...)) —— 那会把上海钟点数按进程本地时区
    // 二次解析，在 UTC 进程 + 上海晚上(>=16点)时整周日期会 +1 天。
    const todayStr = now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const currentDateTime = now.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    });

    const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const cnDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

    // 用 UTC 锚定当天，纯日历加减不受进程时区影响
    const [y, m, d] = todayStr.split('-').map(Number);
    const base = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = base.getUTCDay(); // 0=周日, 1=周一
    const currentWeekDay = weekDays[dayOfWeek];

    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const thisMonday = new Date(base);
    thisMonday.setUTCDate(base.getUTCDate() + mondayOffset);
    const nextMonday = new Date(thisMonday);
    nextMonday.setUTCDate(thisMonday.getUTCDate() + 7);

    const buildWeek = (monday) => {
        const map = {};
        for (let i = 0; i < 7; i++) {
            const dd = new Date(monday);
            dd.setUTCDate(monday.getUTCDate() + i);
            map[cnDays[i]] = dd.toISOString().slice(0, 10);
        }
        return map;
    };

    const thisWeek = buildWeek(thisMonday);
    const nextWeek = buildWeek(nextMonday);
    const fmt = (m) => Object.entries(m).map(([k, v]) => `${k}=${v}`).join(' | ');

    return {
        todayStr, currentWeekDay, currentDateTime,
        thisWeek, nextWeek,
        thisWeekDateMap: fmt(thisWeek),
        nextWeekDateMap: fmt(nextWeek)
    };
}

function parseClock(raw, period) {
    if (raw === null || raw === undefined) return null;
    let s = String(raw).trim();
    if (!s) return null;

    // 根据时段把 12 小时制的小时数归一到 24 小时制
    const applyPeriod = (h) => {
        if ((period === '下午' || period === '晚上') && h >= 1 && h <= 11) return h + 12;
        return h;
    };

    // 已是 HH:MM 或 HH:MM:SS（视为 24 小时制，不再归一）
    let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (m) {
        const h = Math.min(23, parseInt(m[1], 10));
        return `${String(h).padStart(2, '0')}:${m[2]}:${m[3] || '00'}`;
    }

    const cnNum = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };
    // 中文数字 / 数字 + 可选「点」+ 可选「半」——「点」不再强制（支持区间里的裸数字"一""三"）
    m = s.match(/^([一二两三四五六七八九十]+|\d{1,2})\s*点?(半)?$/);
    if (m) {
        let h = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : cnNum[m[1]];
        if (h === undefined) return null;
        h = applyPeriod(h);
        h = Math.min(23, h);
        const min = m[2] ? '30' : '00';
        return `${String(h).padStart(2, '0')}:${min}:00`;
    }
    return null;
}

function resolveDateTime(text) {
    const ctx = computeDateContext();
    const warnings = [];
    const src = String(text || '').trim();

    // 1) 解析星期 + 本周/下周
    const dayMap = { 一: '周一', 二: '周二', 三: '周三', 四: '周四', 五: '周五', 六: '周六', 日: '周日', 天: '周日' };
    let targetWeek = ctx.thisWeek;
    let weekLabel = '本周';
    if (/下\s*周|下\s*个?\s*星期|下\s*礼拜/.test(src)) { targetWeek = ctx.nextWeek; weekLabel = '下周'; }
    else if (/本\s*周|这\s*周|这\s*个?\s*星期|本\s*礼拜/.test(src)) { targetWeek = ctx.thisWeek; weekLabel = '本周'; }

    let date = null;
    let dayCn = null;
    const dm = src.match(/(周|星期|礼拜)\s*([一二三四五六日天])/);
    if (dm) {
        dayCn = dayMap[dm[2]];
        date = targetWeek[dayCn] || null;
    } else if (/今天|今日/.test(src)) {
        date = ctx.todayStr; dayCn = ctx.currentWeekDay;
    } else if (/明天|明日/.test(src)) {
        // 今天 + 1
        const d = new Date(ctx.todayStr + 'T00:00:00+08:00');
        d.setDate(d.getDate() + 1);
        date = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        dayCn = getDayOfWeek(date);
    }
    if (!date) warnings.push('未能识别具体日期，请提供"周几"或"本周/下周"');

    // 2) 解析时段 + 具体时间
    let period = null;
    if (/晚上|晚间|夜里/.test(src)) period = '晚上';
    else if (/下午|午后/.test(src)) period = '下午';
    else if (/上午|早上|早晨/.test(src)) period = '上午';

    let startTime = null, endTime = null;
    // 显式区间："19-22" / "15-18点" / "一点到三点" / "一点-三点" / "14:30-15:30"
    // 传入 period 做 12→24 小时归一（"下午一点到三点"→13:00-15:00），24 小时制表述不受影响。
    // 分隔符前允许可选「点」，覆盖"一点-三点"/"一点到三点"等混合写法。
    const rangeMatch = src.match(/([0-9一二两三四五六七八九十]{1,3}(?::\d{2})?)\s*点?\s*(?:[-~]|到|至)\s*([0-9一二两三四五六七八九十]{1,3}(?::\d{2})?)\s*点?/);
    if (rangeMatch) {
        startTime = parseClock(rangeMatch[1], period);
        endTime = parseClock(rangeMatch[2], period);
    }
    if ((!startTime || !endTime) && period) {
        const p = DEFAULT_PERIODS[period];
        startTime = startTime || p.startTime;
        endTime = endTime || p.endTime;
    }
    if (!startTime || !endTime) {
        warnings.push('未能识别具体时间，请提供时段（上午/下午/晚上）或起止时间');
    }

    return {
        date,
        dayOfWeek: dayCn,
        weekLabel,
        period,
        startTime,
        endTime,
        matched: !!(date && startTime && endTime),
        warnings
    };
}

function todayStr() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function mondayOfThisWeek() {
    const now = new Date();
    // en-CA 给 YYYY-MM-DD；周一偏移 = (getDay()+6)%7
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    return monday.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function fridayOfThisWeek() {
    const d = new Date(mondayOfThisWeek() + 'T00:00:00+08:00');
    d.setDate(d.getDate() + 4);
    return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function sundayOfThisWeek() {
    const d = new Date(mondayOfThisWeek() + 'T00:00:00+08:00');
    d.setDate(d.getDate() + 6);
    return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

module.exports = {
    getDayOfWeek,
    addHours,
    computeDateContext,
    parseClock,
    resolveDateTime,
    todayStr,
    mondayOfThisWeek,
    fridayOfThisWeek,
    sundayOfThisWeek,
    DEFAULT_PERIODS
};
