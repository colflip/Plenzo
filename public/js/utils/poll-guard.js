/**
 * 轮询节流守卫：避免后台标签页持续打接口、避免慢请求与下一次 tick 叠发。
 *
 * 背景：admin 端有两个 15s setInterval（总览统计 / 排课周视图），原先既不检查
 * document.hidden，也没有 in-flight 去重 —— 浏览器切到后台仍每 15 秒发请求，
 * 网络慢时上一轮未回、下一轮又发，请求在服务端排队，远程库每语句还要 ~250ms。
 *
 * 这是纯函数集合，便于单测；实际 setInterval 的接线在 legacy-adapter.js。
 */

/** 文档是否隐藏（vm/测试环境没有 document 时按「可见」处理，保持原行为） */
function isHidden(doc) {
    const d = doc === undefined ? (typeof document !== 'undefined' ? document : null) : doc;
    return !!(d && d.hidden === true);
}

/**
 * 创建一个「不可重入」的轮询任务：上一轮进行中时跳过本次 tick。
 * @param {() => (Promise<any>|any)} task
 * @returns {{ run: () => Promise<any>, isRunning: () => boolean }}
 */
function createGuardedPoller(task) {
    let running = false;
    async function run() {
        if (running) return { skipped: 'in-flight' };
        if (isHidden()) return { skipped: 'hidden' };
        running = true;
        try {
            await task();
            return { ran: true };
        } catch (err) {
            return { ran: true, error: err };
        } finally {
            running = false;
        }
    }
    return { run, isRunning: () => running };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { isHidden, createGuardedPoller };
} else if (typeof window !== 'undefined') {
    window.PollGuard = { isHidden, createGuardedPoller };
}
