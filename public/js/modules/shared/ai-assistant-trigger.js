/**
 * AI 助手的悬浮触发器（轻量，首屏加载）。
 *
 * 为什么单独一个模块：面板本体（ai-assistant-redesign.js）约 91KB，含全部对话、
 * 历史、模型选择逻辑。此前三端 entry 静态 import 它，于是每次进页面都要下载解析
 * 这 91KB —— 而面板只在用户点开悬浮按钮后才需要。
 *
 * 现在本模块只负责「把按钮画出来 + 拖拽 + 位置持久化」，点击时才
 * await import('./ai-assistant-redesign.js') 拉面板代码。
 *
 * 两侧通过 DOM 约定协作（不共享模块作用域）：
 *  - 触发按钮 id = ai-assistant-trigger；
 *  - 面板模块打开时从该 id 取回按钮元素，用于「面板打开时隐藏按钮 / 关闭时恢复」。
 */

const ASSISTANT_NAME = 'AI-assistant';

const LOGO_PATHS = (() => {
    // 与 assistant-ui 官网 logo 一致：两个「只描边、内部留空」的圆角对话气泡。
    // 左上大气泡的尾巴朝左下，右下小气泡的尾巴朝右下；两者轻微重叠但不合并轮廓。
    // 关键：每条 path 显式 fill="none"，保证小尺寸下也不会糊成实心块。
    const bubbleBack = '<path d="M7 3h4.5A2.5 2.5 0 0 1 14 5.5v5A2.5 2.5 0 0 1 11.5 13H7.5L4.5 15.5V5.5A2.5 2.5 0 0 1 7 3Z" '
        + 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/>';
    const bubbleFront = '<path d="M11.5 9H18a2.5 2.5 0 0 1 2.5 2.5v7.5l-2.5-2.5h-6.5A2.5 2.5 0 0 1 9 14v-2.5A2.5 2.5 0 0 1 11.5 9Z" '
        + 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/>';
    // 星芒：右上角，实心（星形填充才看得清）
    const sparkle = '<path d="M17.6 0.6l0.55 1.75a1 1 0 0 0 0.7 0.7l1.75 0.55-1.75 0.55a1 1 0 0 0-0.7 0.7L17.6 6.6l-0.55-1.75a1 1 0 0 0-0.7-0.7L14.6 3.6l1.75-0.55a1 1 0 0 0 0.7-0.7L17.6 0.6z" fill="currentColor"/>';
    return bubbleBack + bubbleFront + sparkle;
})();
const LOGO_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${LOGO_PATHS}</svg>`;

const AI_FLOAT_POS_KEY = 'ai-float-btn-pos';
const DRAG_THRESHOLD = 5;

const TRIGGER_ID = 'ai-assistant-trigger';

/** 面板模块（懒加载）—— 首次点开时才会 import */
let panelModule = null;
let loading = false;

/**
 * 懒加载面板模块并打开。
 * 加载期间按钮显示 loading 态，避免重复点击引发并发 import。
 */
async function loadPanel() {
    if (panelModule) return panelModule;
    if (loading) return null;
    loading = true;
    try {
        panelModule = await import('./ai-assistant-redesign.js');
        return panelModule;
    } catch (err) {
        console.error('[ai] 面板模块加载失败', err);
        return null;
    } finally {
        loading = false;
    }
}

/**
 * 从 localStorage 恢复拖拽后的位置；无记录或已越界则保持默认（right/bottom）位置
 */
function restoreFloatBtnPos(btn) {
    let saved = null;
    try {
        saved = JSON.parse(localStorage.getItem(AI_FLOAT_POS_KEY) || 'null');
    } catch (_) { saved = null; }
    if (!saved || typeof saved.left !== 'number' || typeof saved.top !== 'number') return;

    const margin = 8;
    const left = Math.min(Math.max(saved.left, margin), window.innerWidth - btn.offsetWidth - margin);
    const top = Math.min(Math.max(saved.top, margin), window.innerHeight - btn.offsetHeight - margin);
    btn.style.left = `${left}px`;
    btn.style.top = `${top}px`;
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
}

/**
 * AI 悬浮图标的鼠标拖拽
 *
 * - 按下左键开始拖拽，移动时把图标位置改为 left/top（右上角锚定），
 *   松开手后持久化位置（localStorage 的 AI_FLOAT_POS_KEY）。
 * - 只在「纯点击」（按下到松开位移 < 5px）时触发打开面板，拖拽不误触。
 * - 位置限制在视口内（留 8px 边距），保证图标永远可见可点。
 */
function setupFloatBtnDrag(btn) {
    let startX = 0, startY = 0, moved = false, dragging = false, pointerId = null;

    // Pointer Events 统一鼠标与触屏：touch-action:none 已在 CSS 声明
    btn.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return; // 仅左键
        e.preventDefault(); // 防止拖拽选中文案/图片，也阻止触屏的合成 click 滚动
        const pos = btn.getBoundingClientRect();
        startX = e.clientX - pos.left;
        startY = e.clientY - pos.top;
        moved = false;
        dragging = true;
        pointerId = e.pointerId;
        btn.classList.add('dragging');
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.addEventListener('pointercancel', onUp);
    });

    function onMove(e) {
        if (!dragging || e.pointerId !== pointerId) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) {
            // 尚未超过阈值，还属于「点击」
            return;
        }
        if (!moved) {
            moved = true; // 超过阈值 → 进入拖拽模式，点击不再触发打开
            try { btn.setPointerCapture(pointerId); } catch (_) { /* 忽略 */ }
        }

        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const margin = 8;
        let left = e.clientX - startX;
        let top = e.clientY - startY;
        left = Math.min(Math.max(left, margin), vw - btn.offsetWidth - margin);
        top = Math.min(Math.max(top, margin), vh - btn.offsetHeight - margin);
        btn.style.left = `${left}px`;
        btn.style.top = `${top}px`;
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
    }

    function onUp(e) {
        if (!dragging || e.pointerId !== pointerId) return;
        dragging = false;
        pointerId = null;
        btn.classList.remove('dragging');
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onUp);
        if (moved) {
            // 拖拽结束：持久化位置；同时阻止这次 pointerdown 之后的 click 打开面板
            e.preventDefault();
            e.stopPropagation();
            const rect = btn.getBoundingClientRect();
            try {
                localStorage.setItem(AI_FLOAT_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
            } catch (_) { /* 存储不可用则忽略 */ }
        }
    }
}

/**
 * 初始化：创建右下角悬浮按钮。
 * 面板本体此时**不加载** —— 只有用户点按钮时才动态 import。
 */
export function init(opts = {}) {
    const role = opts.role || 'admin';
    if (document.getElementById(TRIGGER_ID)) return;

    const btn = document.createElement('button');
    btn.id = TRIGGER_ID;
    btn.className = 'ai-float-btn';
    btn.title = ASSISTANT_NAME;
    btn.innerHTML = LOGO_SVG;
    btn.addEventListener('click', async () => {
        const mod = await loadPanel();
        if (!mod) return;
        if (typeof mod.open === 'function') mod.open(role);
    });

    document.body.appendChild(btn);

    // 恢复上次拖拽后的位置（右上角锚定值）
    restoreFloatBtnPos(btn);

    // 图标拖拽：按住鼠标左键移动图标（右上角锚定），松开后持久化位置
    setupFloatBtnDrag(btn);

    // 状态点：在线/离线。这个请求很轻（/ai/status），但不必阻塞首屏渲染。
    void (async () => {
        try {
            const resp = await window.apiUtils.get('/ai/status');
            if (!resp || !resp.enabled) btn.classList.add('offline');
        } catch (_) {
            btn.classList.add('offline');
        }
    })();
}

/** 触发按钮 id —— 面板模块靠它找回按钮元素 */
export const TRIGGER_ELEMENT_ID = TRIGGER_ID;
