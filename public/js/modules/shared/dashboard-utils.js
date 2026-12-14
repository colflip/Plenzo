/**
 * teacher / student 仪表盘共用的 DOM 小工具。
 *
 * C1（2026-12-14）：这两个函数在 teacher/utils.js 与 student/utils.js 里**逐字相同**，
 * 且不依赖各自差异化的日期格式化实现（只碰 DOM），是角色模块对里唯一能安全收敛的一对。
 * 其余同名函数（toISODate / formatDateDisplay / createElement …）在两端行为不同
 * （12-05 审计已核实），刻意不合并 —— 强行合并会改变其中一端的行为。
 *
 * 两端 utils.js 继续 re-export 这两个名字，现有调用点无需改动。
 */

/** 取 DOM 元素：传选择器或元素本身，取不到就抛（本地化错误，便于定位）。 */
export function assertElement(selectorOrElement) {
    if (typeof selectorOrElement === 'string') {
        const el = document.querySelector(selectorOrElement);
        if (!el) throw new Error(`Element not found: ${selectorOrElement}`);
        return el;
    }
    if (!(selectorOrElement instanceof Element)) {
        throw new Error('Expected a DOM element');
    }
    return selectorOrElement;
}

/** 行内反馈：写入文本并切换 success/error/info 类。 */
export function showInlineFeedback(el, message, status) {
    const element = assertElement(el);
    element.textContent = message || '';
    element.classList.remove('success', 'error', 'info');
    if (status) {
        element.classList.add(status);
    }
}
