/**
 * 管理端经典脚本的启动编排（原 legacy-adapter.js 的剩余部分）。
 *
 * 历史：本文件曾是「ESM 模块 → window 全局」的兼容层，最多时 2180 行。经过多轮
 * 迁移，其中的业务实现都已搬进各自模块，这里只剩**启动时必须发生的编排**：
 *   - 身份校验与首屏加载（总览统计 + 今日排课 + 课程类型筛选）；
 *   - 排课筛选 / 周范围控件的初始值与监听；
 *   - 统计查询按钮的加载态；
 *   - 两个 15s 自动刷新定时器（总览 / 周视图）；
 *   - 导出对话框按钮绑定。
 *
 * 本文件里**不再定义任何业务函数**：日期工具走 window.DateRangeUtils，用户操作走
 * window.UserManager，排课操作走 window.ScheduleManager。它们都是先于本文件加载的模块。
 * 日期口径：范围控件的默认「本周」必须按 Asia/Shanghai（DateRangeUtils 已是这个口径），
 * 与 teacher/student 端及导出器一致；按本地时区算会让美洲用户的默认区间整体错一天。
 */

// 下拉框按最宽选项撑开最小宽度（与 ui-helper.js 同一探针手法，但本文件是经典脚本、
// 不能 import，所以就地保留一个最小实现，只服务于下方三处筛选器）。
function adjustSelectMinWidth(selectEl) {
    if (!selectEl || !selectEl.options || selectEl.options.length === 0) return;
    const style = getComputedStyle(selectEl);
    const probe = document.createElement('span');
    probe.style.visibility = 'hidden';
    probe.style.position = 'absolute';
    probe.style.whiteSpace = 'nowrap';
    probe.style.fontSize = style.fontSize;
    probe.style.fontFamily = style.fontFamily;
    document.body.appendChild(probe);
    let max = 0;
    Array.from(selectEl.options).forEach(opt => {
        probe.textContent = opt.text;
        const w = probe.offsetWidth + 20;
        if (w > max) max = w;
    });
    probe.remove();
    if (max > 0) {
        const clamped = Math.max(80, Math.min(180, Math.ceil(max)));
        selectEl.style.width = 'auto';
        selectEl.style.minWidth = clamped + 'px';
        selectEl.style.maxWidth = '180px';
        selectEl.style.height = 'auto';
        selectEl.style.minHeight = '30px';
        selectEl.style.maxHeight = '200px';
        selectEl.style.overflow = 'auto';
    }
}

// 岗位编排：所有业务实现都从 window.* 取（先于本文件加载）。取不到时显式告警，不静默。
function loadSchedules() {
    if (window.ScheduleManager && typeof window.ScheduleManager.loadSchedules === 'function') {
        return window.ScheduleManager.loadSchedules();
    }
    console.warn('[legacy-adapter] window.ScheduleManager 未就绪，跳过本次排课刷新');
}

function loadOverviewStats() {
    if (window.Overview && typeof window.Overview.loadOverviewStats === 'function') {
        return window.Overview.loadOverviewStats();
    }
    if (typeof window.loadOverviewStats === 'function') return window.loadOverviewStats();
}

// 填充课程类型筛选框（value 用 id，后端按 course_id 查）
function populateScheduleTypeFilter() {
    const filterSelect = document.getElementById('typeFilter');
    if (!filterSelect || !window.ScheduleTypesStore) return;
    const types = window.ScheduleTypesStore.getAll();
    const currentVal = filterSelect.value;
    window.SecurityUtils.safeSetHTML(filterSelect, '<option value="">全部类型</option>');
    types.forEach(t => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.description || t.name;
        filterSelect.appendChild(opt);
    });
    if (currentVal) filterSelect.value = currentVal;
    adjustSelectMinWidth(filterSelect);
}

// 加载类型筛选器选项（按课程类型）；优先缓存，缓存空则拉接口。
async function loadScheduleFilterOptions() {
    try {
        const typeFilter = document.getElementById('typeFilter');
        if (!typeFilter) return;
        window.SecurityUtils.safeSetHTML(typeFilter, '<option value="">全部类型</option>');
        let types = [];
        if (window.ScheduleTypesStore.getAll().length === 0) {
            const restored = window.ScheduleTypesStore.loadFromCache();
            if (!restored) {
                try {
                    const fetched = await window.apiUtils.get('/schedule/types');
                    if (Array.isArray(fetched)) window.ScheduleTypesStore.updateData(fetched);
                } catch (error) {
                    console.warn('[legacy-adapter] 拉取课程类型失败:', error && error.message);
                }
            }
        }
        types = window.ScheduleTypesStore.getAll();
        types.forEach(t => {
            const opt = document.createElement('option');
            opt.value = t.id;
            opt.textContent = (t.description || t.name || `类型${t.id}`);
            typeFilter.appendChild(opt);
        });
    } catch (error) {
        console.warn('[legacy-adapter] 初始化类型筛选失败:', error && error.message);
    }
}

// 用 DateRangeUtils 更新周范围文案（缺它就跳过文案，不影响数据加载）
function updateWeeklyRangeText(start, end) {
    if (window.DateRangeUtils && typeof window.DateRangeUtils.updateRangeText === 'function') {
        window.DateRangeUtils.updateRangeText({ start, end });
    }
    const txt = document.getElementById('weekRange');
    if (txt && window.DateRangeUtils && typeof window.DateRangeUtils.formatRangeText === 'function') {
        txt.textContent = window.DateRangeUtils.formatRangeText(start, end);
        const activeSection = document.querySelector('.dashboard-section.active');
        if (activeSection && activeSection.id === 'schedule' && typeof setHeaderTitle === 'function') {
            const weekNo = window.DateRangeUtils.getISOWeekNumber(start);
            setHeaderTitle(`排课管理（第${weekNo}周）`);
        }
    }
}

// 取当前周的 ISO 起止（走 DateRangeUtils，Asia/Shanghai 口径）
function initWeekRange() {
    const week = window.DateRangeUtils.getWeekDates(new Date());
    return { start: window.toISODate(week[0]), end: window.toISODate(week[week.length - 1]) };
}

// ── 首屏编排 ────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    if (window.__TEST_MODE__) return;
    const authed = window.authUtils && window.authUtils.checkAuth
        ? window.authUtils.checkAuth('admin')
        : (window.checkAuth ? window.checkAuth('admin') : true);
    if (!authed) return;
    if (window.UILayout && window.UILayout.setupNavigation) window.UILayout.setupNavigation();
    else if (window.setupNavigation) window.setupNavigation();
    if (window.i18nUtils && typeof window.i18nUtils.applyChartFont === 'function') {
        window.i18nUtils.applyChartFont();
    }
    loadOverviewStats();
    if (typeof window.loadTodaySchedules === 'function') window.loadTodaySchedules();
    else if (typeof loadTodaySchedules === 'function') loadTodaySchedules();
    // 筛选器宽度按选项撑开
    ['statusFilter', 'typeFilter', 'teacherFilter'].forEach(id =>
        adjustSelectMinWidth(document.getElementById(id)));
    window.addEventListener('resize', () =>
        ['statusFilter', 'typeFilter', 'teacherFilter']
            .forEach(id => adjustSelectMinWidth(document.getElementById(id))));
    // 课程类型存储初始化后填充筛选下拉
    if (window.ScheduleTypesStore) {
        window.ScheduleTypesStore.init().then(() => populateScheduleTypeFilter());
    }
    // 总览统计 15s 自动刷新（仅总览 section 可见时）
    setInterval(() => {
        const overviewSection = document.getElementById('overview');
        if (overviewSection && overviewSection.classList.contains('active')) loadOverviewStats();
    }, 15000);
});

// ── 排课筛选与周范围控件（顶层，DOM 就绪即绑定）────────────────────────────
const typeFilter = document.getElementById('typeFilter');
const statusFilter = document.getElementById('statusFilter');
const teacherFilter = document.getElementById('teacherFilter');
if (typeFilter) typeFilter.addEventListener('change', loadSchedules);
if (statusFilter) statusFilter.addEventListener('change', loadSchedules);
if (teacherFilter) teacherFilter.addEventListener('change', loadSchedules);
loadScheduleFilterOptions();

const startInput = document.getElementById('startDate');
const endInput = document.getElementById('endDate');
if (startInput && endInput) {
    const week = initWeekRange();
    startInput.value = week.start;
    endInput.value = week.end;
    updateWeeklyRangeText(week.start, week.end);
    startInput.addEventListener('change', loadSchedules);
    endInput.addEventListener('change', loadSchedules);
    loadSchedules();
} else {
    const week = initWeekRange();
    window.__weeklyRange = { start: week.start, end: week.end };
    updateWeeklyRangeText(week.start, week.end);
    loadSchedules();
}

// 新建排课按钮（事件委托，按钮随周视图重渲染）
document.addEventListener('click', (e) => {
    const btn = e.target.closest('#addScheduleBtn');
    if (btn && typeof showAddScheduleModal === 'function') showAddScheduleModal();
});

// ── 统计查询按钮（防重复点击 + 加载态）─────────────────────────────────────
const statsSearchBtn = document.getElementById('statisticsSearchBtn');
if (statsSearchBtn) {
    let isStatsLoading = false;
    statsSearchBtn.addEventListener('click', async function () {
        if (isStatsLoading) return;
        isStatsLoading = true;
        const useUnified = Boolean(window.LoadingUI?.setButtonLoading);
        const btnText = statsSearchBtn.querySelector('.btn-text');
        const btnLoading = statsSearchBtn.querySelector('.btn-loading');
        if (useUnified) {
            window.LoadingUI.setButtonLoading(statsSearchBtn, true, '加载中...');
        } else {
            if (btnText) btnText.style.display = 'none';
            if (btnLoading) btnLoading.style.display = 'inline';
            statsSearchBtn.disabled = true;
        }
        try {
            await window.loadStatistics();
        } finally {
            isStatsLoading = false;
            if (useUnified) {
                window.LoadingUI.setButtonLoading(statsSearchBtn, false);
            } else {
                if (btnText) btnText.style.display = 'inline';
                if (btnLoading) btnLoading.style.display = 'none';
                statsSearchBtn.disabled = false;
            }
        }
    });
}

// ── 周视图 15s 自动刷新（仅排课 section 激活时）────────────────────────────
if (!window.__weeklyAutoRefreshInit) {
    window.__weeklyAutoRefreshInit = true;
    setInterval(() => {
        const section = document.getElementById('schedule');
        if (section && section.classList.contains('active')) {
            try { loadSchedules(); } catch (_) { /* 用户已离开页面 */ }
        }
    }, 15000);
}

// ── 导出对话框按钮 + 用户缓存预热 ───────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    const exportDialogBtn = document.getElementById('openExportDialogBtn');
    if (exportDialogBtn) {
        exportDialogBtn.addEventListener('click', () => {
            if (window.ExportDialog) {
                const startDate = document.getElementById('startDate')?.value;
                const endDate = document.getElementById('endDate')?.value;
                window.ExportDialog.open({ startDate, endDate });
            } else if (typeof showToast === 'function') {
                showToast('导出功能未加载，请刷新页面', 'error');
            }
        });
    }
    if (typeof window.refreshFullUserCache === 'function') {
        setTimeout(() => window.refreshFullUserCache(), 2000);
    }
});

// ── 侧栏导航：切到用户/课程类型时按需加载 ────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', () => {
            const section = item.dataset.section;
            if (section === 'users' && window.UserManager && window.UserManager.loadUsers) {
                const state = window.__usersState || { type: 'teacher' };
                window.UserManager.loadUsers(state.type, { reset: true });
            } else if (section === 'schedule-types' && typeof loadScheduleTypes === 'function') {
                loadScheduleTypes();
            }
        });
    });
});
