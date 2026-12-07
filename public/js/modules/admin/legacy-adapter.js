let statisticsInitialized = false;

// 本文件是经典脚本（无 ESM import）；ESM 版共享实现见 modules/shared/date-format.js。
// 两者契约不同：这里非法日期返回 ''，共享版返回 null —— 不要互相替换。
// 时区口径必须是 Asia/Shanghai，与 teacher/student 端及导出器一致：本函数给管理员端的
// 周/月范围选择器提供默认值，若按浏览器本地时区算，美洲时区打开时「今天」会差一天，
// 默认区间整体错位（实测 UTC 2026-11-01 20:00 → 本地 11-01、北京 11-02）。

// 管理员费用可见性状态已移至 schedule-manager.js（避免重复定义冲突）

// 检查 Chart.js 是否可用。异步入口统一由 ensureChartReady() 等待加载结果，
// 同步渲染入口在组件缺失时明确失败，交给外层区域错误态处理。

// 确保 Chart.js 加载完成并返回可 await 的 promise。
// 背景：6a7c232 把阻塞的 Chart.js <script> 换成按需加载器后，首次进入统计页
// 没有任何调用点触发 loader，各渲染函数的 isChartAvailable() 守卫直接 return，
// 表现为「首屏空白、点查询才有图」——点查询时上一次守卫已顺带把 loader 触发过。
// 此处统一预热 + 渲染前 await：Chart 与 API 请求并行加载，不增加可感知延迟。

// 安全解析 Response JSON（兼容空响应或非 JSON 内容）

// 使用新的API工具类
// 检查API工具类是否已加载
if (typeof window.apiUtils === 'undefined') {
}

// 通用重试工具与操作日志

// 前端排课类型数据存储与管理（内存 + 本地缓存）
// 已迁移至 public/js/schedule-types-store.js，避免此处覆盖全局对象

// 周视图数据由 schedule-manager.js 注册；缺失时显式报错，不能伪装成真实空数据。

// 检查登录状态和时间格式化的函数已经迁移至 public/js/utils/auth.js 和 public/js/utils/format.js
// 根据选项内容动态设置下拉框最小宽度，确保完整显示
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
        const w = probe.offsetWidth + 20; // 预留箭头与内边距空间（缩短）
        if (w > max) max = w;
    });
    probe.remove();
    if (max > 0) {
        const clamped = Math.max(80, Math.min(180, Math.ceil(max)));
        selectEl.style.width = 'auto';
        selectEl.style.minWidth = clamped + 'px';
        selectEl.style.maxWidth = '180px';
        // 高度与滚动处理
        selectEl.style.height = 'auto';
        selectEl.style.minHeight = '30px';
        selectEl.style.maxHeight = '200px';
        selectEl.style.overflow = 'auto';
    }
}

// 页面加载完成后执行
document.addEventListener('DOMContentLoaded', () => {
    if (window.__TEST_MODE__) return; // 测试模式下跳过页面初始化
    // 先校验身份：必须是管理员；否则跳登录页，避免后续 admin 接口 403 误报"权限错误"
    const authed = window.authUtils && window.authUtils.checkAuth
        ? window.authUtils.checkAuth('admin')
        : (window.checkAuth ? window.checkAuth('admin') : true);
    if (!authed) return;
    // setupSidebarToggle(); // 已由 index.js -> ui-helper.js 处理，此处移除以免重复绑定
    if (window.UILayout && window.UILayout.setupNavigation) window.UILayout.setupNavigation();
    else if (window.setupNavigation) window.setupNavigation();
    if (window.i18nUtils && typeof window.i18nUtils.applyChartFont === 'function') {
        window.i18nUtils.applyChartFont();
    }
    if (window.Overview && window.Overview.loadOverviewStats) window.Overview.loadOverviewStats();
    else if (window.Overview?.loadOverviewStats) window.loadOverviewStats();
    loadTodaySchedules();
    setupScheduleTypeListeners();
    // 调整排课筛选下拉框最小宽度，确保选项文字完整显示
    adjustSelectMinWidth(document.getElementById('statusFilter'));
    adjustSelectMinWidth(document.getElementById('typeFilter'));
    adjustSelectMinWidth(document.getElementById('teacherFilter'));
    // 响应式：窗口尺寸变化时重新计算
    window.addEventListener('resize', () => {
        adjustSelectMinWidth(document.getElementById('statusFilter'));
        adjustSelectMinWidth(document.getElementById('typeFilter'));
        adjustSelectMinWidth(document.getElementById('teacherFilter'));
    });
    // 初始化课程类型存储
    if (window.ScheduleTypesStore) {
        window.ScheduleTypesStore.init().then(() => {
            // 初始化完成后，填充筛选下拉框 (如果当前在排课页面)
            populateScheduleTypeFilter();
        });
    }

    // 动态填充排课类型筛选框
    function populateScheduleTypeFilter() {
        const filterSelect = document.getElementById('typeFilter');
        if (!filterSelect || !window.ScheduleTypesStore) return;

        const types = window.ScheduleTypesStore.getAll();
        const currentVal = filterSelect.value;

        // 清空现有选项（保留第一个"全部类型"）
        window.SecurityUtils.safeSetHTML(filterSelect, '<option value="">全部类型</option>');

        types.forEach(t => {
            const opt = document.createElement('option');
            // value使用ID而不是name，后端查询 course_id
            opt.value = t.id;
            opt.textContent = t.description || t.name;
            filterSelect.appendChild(opt);
        });

        if (currentVal) filterSelect.value = currentVal;

        // 调整宽度
        adjustSelectMinWidth(filterSelect);
    }

    // 定时刷新总览统计，确保数据实时更新
    setInterval(() => {
        // 仅在总览 section 可见时刷新，避免干扰其他页面操作
        const overviewSection = document.getElementById('overview');
        if (overviewSection && overviewSection.classList.contains('active')) {
            if (window.loadOverviewStats) window.loadOverviewStats();
            // loadTodaySchedules(); // 禁用今日排课自动刷新
        }
    }, 15000);
});
// 用户列表字段映射（用于动态渲染表头与数据列，隐藏 ID）
const USER_FIELDS = {
    admin: ['username', 'name', 'email', 'permission_level', 'created_at'],
    teacher: ['username', 'name', 'profession', 'contact', 'work_location', 'home_address', 'restriction', 'status', 'created_at'],
    student: ['username', 'name', 'profession', 'contact', 'visit_location', 'home_address', 'status', 'created_at']
};

const FIELD_LABELS = {
    username: '用户名',
    name: '姓名',
    email: '邮箱',
    permission_level: '权限级别',
    created_at: '注册时间',
    profession: '职业类型',
    contact: '联系方式',
    work_location: '工作地点',
    home_address: '家庭地址',
    visit_location: '入户地点',
    restriction: '限制',
    status: '状态'
};

// 用户状态标签与样式映射
function getUserStatusLabel(s) {
    const v = Number(s);
    if (v === 1) return '正常';
    if (v === 0) return '暂停';
    if (v === -1) return '删除';
    return String(s ?? '');
}
function getUserStatusClass(s) {
    const v = Number(s);
    if (v === 1) return 'user-status-active';
    if (v === 0) return 'user-status-paused';
    if (v === -1) return 'user-status-deleted';
    return '';
}

// setupNavigation, showSection, setHeaderTitle have been moved to ui-layout.js

// 加载总览统计数据
// loadOverviewStats and setupAdminOverviewCardClicks have been moved to overview.js

// setupEventListeners 已废弃：监听器全部迁入 user-manager.js / schedule-manager.js / index.js

// 排课筛选（移除顶部日期切周，保留类型与状态）
const typeFilter = document.getElementById('typeFilter');
const statusFilter = document.getElementById('statusFilter');
const teacherFilter = document.getElementById('teacherFilter');
if (typeFilter) typeFilter.addEventListener('change', loadSchedules);
if (statusFilter) statusFilter.addEventListener('change', loadSchedules);
if (teacherFilter) teacherFilter.addEventListener('change', loadSchedules);
// 加载类型筛选选项
loadScheduleFilterOptions();

// 周范围日期控件：初始化为当前周，并支持鼠标调整
const startInput = document.getElementById('startDate');
const endInput = document.getElementById('endDate');
if (startInput && endInput) {
    const today = new Date();
    const week = getWeekDates(today);
    startInput.value = window.toISODate(week[0]);
    endInput.value = window.toISODate(week[week.length - 1]);
    updateWeeklyRangeText(week[0], week[week.length - 1]);
    startInput.addEventListener('change', loadSchedules);
    endInput.addEventListener('change', loadSchedules);
    // 初始化后加载一次周视图
    loadSchedules();
} else {
    // 无日期输入控件时，使用内存存储的周范围并初始化
    const today = new Date();
    const week = getWeekDates(today);
    window.__weeklyRange = { start: window.toISODate(week[0]), end: window.toISODate(week[week.length - 1]) };
    updateWeeklyRangeText(week[0], week[week.length - 1]);
    loadSchedules();
}
// 上一周/下一周按钮的监听已在 schedule-manager.js 统一挂载，这里不再重复绑定。
// 排课管理 - 新建排课按钮（事件委托，按钮随周视图重渲染）
document.addEventListener('click', (e) => {
    const btn = e.target.closest('#addScheduleBtn');
    if (btn) {
        if (typeof showAddScheduleModal === 'function') {
            showAddScheduleModal();
        } else {
        }
    }
});

// 排课管理 - 表单提交
// 排课管理 - 表单提交
// [FIX] 移除重复监听器：表单提交已在 schedule-manager.js 中统一处理
// 原有的 scheduleForm.addEventListener('submit', ...) 逻辑已删除，以避免重复创建排课记录。
// 已在顶部绑定筛选事件

// 统计日期范围
const statsSearchBtn = document.getElementById('statisticsSearchBtn');
if (statsSearchBtn) {
    // 添加防重复点击和加载状态
    let isStatsLoading = false;
    statsSearchBtn.addEventListener('click', async function () {
        if (isStatsLoading) return;

        // 设置按钮为加载状态（统一按钮 spinner：shared/loading-ui.js）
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
            // 恢复按钮状态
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

// 统计模块初始化移至首次访问时（showSection('statistics')）
// 避免在DOM未完全准备好时绑定事件

// 添加导出按钮事件处理程序
// 已删除：快速导出功能的初始化调用

// 初始化统计日期控件（默认当前月份）

// Helper to compute stats from cache

// 返回 YYYY-MM-DD 格式的 start/end

// 统计模块延迟初始化包装器（仅在首次访问统计页面时执行一次）

// 统计页加载态的最短可见时长（ms）。
// 背景：接口常在 100ms 内返回，遮罩一闪而过 + 200ms 淡出，用户感知不到"正在加载"，
// 表现为"进入页面没有任何加载动画"。统一保证动画至少可见这段时间。
const STATS_LOADING_MIN_MS = 450;

// 各视图的加载遮罩挂载点（与下方渲染容器保持一致）

// 把 v_session_pairs 行折叠成「一场课一行」。实现在 StatsLogic（module）；此处
// classic script 取不到时原样返回，不会让统计页挂掉。

// 「按日期汇总」文字摘要：样式与位置完全对齐下方单人卡片（stats-logic.js
// renderPersonInfoCard 的 .person-card-header）—— 一行内「共 N 节」徽标 +
// 色点类型图例（按数量降序）+ 「折算：…」。不再右侧竖排（与单人卡视觉脱节）。
// stacks：buildStacksFromDailyStats / buildStackedByTypePerDay 的输出（type → 每日计数数组）。
// 折算口径与单人卡同源（StatsLogic.accumulateConvertedType：线上等同线下、半次入户 0.5、
// 评审记录 = 1 评审 + 0.5 入户、大评审 等同 评审；大评审已在 stats-plugins 归一为 评审）。

window.renderDailySummaryPanel = renderDailySummaryPanel;

// --- Chart Rendering Implementations ---

// Helper: Convert user stats API data to chart data

// Color helper

// 供 renderScheduleTypeChart 回调可能需要的构建函数 (虽然 renderScheduleTypeChart 内部自己处理了)

// --- Stats logic has been moved to stats-logic.js ---

// 加载类型筛选器选项（按课程类型）
async function loadScheduleFilterOptions() {
    try {
        const typeFilter = document.getElementById('typeFilter');
        if (!typeFilter) return;
        // 先置默认项
        window.SecurityUtils.safeSetHTML(typeFilter, '<option value="">全部类型</option>');
        let types = [];
        // 优先使用缓存
        if (ScheduleTypesStore.getAll().length === 0) {
            // 尝试从本地缓存恢复
            const restored = ScheduleTypesStore.loadFromCache();
            if (!restored) {
                try {
                    // 使用新的API工具类获取课程类型
                    const fetched = await window.apiUtils.get('/schedule/types');
                    if (Array.isArray(fetched)) ScheduleTypesStore.updateData(fetched);
                } catch (error) {

                }
            }
        }
        types = ScheduleTypesStore.getAll();
        types.forEach(t => {
            const opt = document.createElement('option');
            opt.value = t.id;
            opt.textContent = (t.description || t.name || `类型${t.id}`);
            typeFilter.appendChild(opt);
        });
    } catch (error) {

    }
}

// 计算一周日期（周一开始）
function getWeekDates(baseDate) {
    // 优先使用集中管理的日期范围工具
    if (window.DateRangeUtils && typeof window.DateRangeUtils.getWeekDates === 'function') {
        return window.DateRangeUtils.getWeekDates(baseDate);
    }
    // 回退到本地实现
    const d = new Date(baseDate);
    const day = d.getDay(); // 0 = Sunday, 1 = Monday, etc.
    const diffToMon = (day === 0 ? -6 : 1 - day);
    const monday = new Date(d);
    monday.setDate(d.getDate() + diffToMon);
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const nd = new Date(monday);
        nd.setDate(monday.getDate() + i);
        dates.push(nd);
    }
    return dates;
}

// 按起止日期生成日期数组（含端点）

function formatYMD(date) {
    const d = (date instanceof Date) ? date : new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}年${m}月${day}日`;
}

// 计算ISO周次（周一为一周开始）
function getISOWeekNumber(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const day = d.getDay() || 7; // 周日=7
    d.setDate(d.getDate() + 4 - day); // 跳到本周周四
    const yearStart = new Date(d.getFullYear(), 0, 1);
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return weekNo;
}

function updateWeeklyRangeText(start, end) {
    if (window.DateRangeUtils && typeof window.DateRangeUtils.updateRangeText === 'function') {
        window.DateRangeUtils.updateRangeText({ start, end });
        // 不再提前返回，继续更新标题与文本，确保绑定一致
    }
    const txt = document.getElementById('weekRange');
    if (txt) {
        const weekNo = getISOWeekNumber(start);
        txt.textContent = `${formatYMD(start)} - ${formatYMD(end)}（第${weekNo}周）`;
        // 同步更新标题（仅在排课管理页面）
        const activeSection = document.querySelector('.dashboard-section.active');
        if (activeSection && activeSection.id === 'schedule') {
            setHeaderTitle(`排课管理（第${weekNo}周）`);
        }
    }
}

// normalizeScheduleRows, sanitizeTimeString, hhmmToMinutes, minutesToHHMM, computeSlotByStartMin, clusterByOverlap, buildMergedRowText have been moved to schedule-utils.js

// updateScheduleStatus, renderWeeklyLoading, renderWeeklyError have been moved to schedule-utils.js

// 仅显示中文周几列头（周一至周日）

// 周视图自动刷新（仅在“排课管理”页激活时）
if (!window.__weeklyAutoRefreshInit) {
    window.__weeklyAutoRefreshInit = true;
    setInterval(() => {
        const section = document.getElementById('schedule');
        if (section && section.classList.contains('active')) {
            try { loadSchedules(); } catch (_) { }
        }
    }, 15000);
}

// --- Stats logic has been moved to stats-logic.js ---

// 用户管理相关函数

// --- User logic has been moved to user-logic.js ---

// --- Schedule UI logic has been moved to schedule-logic.js ---

// --- Rest of stats logic moved to stats-logic.js ---

// --- showToast moved to ui-layout.js ---

// ============ 导出对话框事件处理 ============
document.addEventListener('DOMContentLoaded', () => {
    // 为"导出数据"按钮添加点击事件
    const exportDialogBtn = document.getElementById('openExportDialogBtn');
    if (exportDialogBtn) {
        exportDialogBtn.addEventListener('click', () => {
            if (window.ExportDialog) {
                const startDate = document.getElementById('startDate')?.value;
                const endDate = document.getElementById('endDate')?.value;
                window.ExportDialog.open({ startDate, endDate });
            } else {
                showToast('导出功能未加载，请刷新页面', 'error');
            }
        });
    }

    // 初始化本地缓存
    setTimeout(() => refreshFullUserCache(), 2000); // 延迟执行以免阻塞主渲染
});
// --- today schedules logic deleted (duplicate of today-logic.js) ---
// --- Teacher availability moved to teacher-availability.js ---
// --- schedule selector moved to schedule-logic.js ---
// --- schedule types moved to schedule-types.js ---

// ==========================================
// MODULARIZATION DELEGATION ADAPTERS
// ==========================================

// User Management Delegation
function showAddUserModal() {
    if (window.UserManager) window.UserManager.showAddUserModal();
}
function showEditUserModal(id, type) {
    if (window.UserManager) window.UserManager.showEditUserModal(type, id);
}
function closeUserFormModal() {
    if (window.UserManager) window.UserManager.closeUserFormModal();
}
async function deleteUser(type, id) {
    if (window.UserManager) return window.UserManager.deleteUser(type, id);
}
async function loadUsers(type, opts) {
    if (window.UserManager) return window.UserManager.loadUsers(type, opts);
}

// Schedule Management Delegation
async function loadSchedules() {
    if (window.ScheduleManager) return window.ScheduleManager.loadSchedules();
}
// 状态挂在教师 pair 上，(sessionId, teacherUid) 才唯一定位一行 —— 第三个参数不能丢
async function updateScheduleStatus(id, teacherUid, status) {
    if (window.ScheduleManager) return window.ScheduleManager.updateScheduleStatus(id, teacherUid, status);
}
async function deleteSchedule(id) {
    if (window.ScheduleManager) return window.ScheduleManager.deleteSchedule(id);
}
async function editSchedule(id) {
    if (window.ScheduleManager) return window.ScheduleManager.editSchedule(id);
}
function openCellEditor(student, date) {
    if (window.ScheduleManager) window.ScheduleManager.openCellEditor(student, date);
}

// ==========================================
// Sidebar Navigation Handler (Ensure Data Load)
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
    const navItems = document.querySelectorAll('.nav-item');
    navItems.forEach(item => {
        item.addEventListener('click', () => {
            const section = item.dataset.section;
            // Handle User Management
            if (section === 'users') {
                if (window.UserManager && window.UserManager.loadUsers) {
                    // Default to 'teacher' tab if not set, or reload current state
                    const state = window.__usersState || { type: 'teacher' };
                    // Force refresh to ensure data is displayed
                    window.UserManager.loadUsers(state.type, { reset: true });
                } else {

                }
            }
            // Handle Course Type Management
            else if (section === 'schedule-types') {
                if (typeof loadScheduleTypes === 'function') {
                    loadScheduleTypes();
                }
            }
        });
    });
});

// =========================================================================
// Admin Dashboard - Legacy Adapter Module
// =========================================================================
// 负责整体数据加载、页面导航和事件绑定

/**
 * ==========================================================================
 * Admin Overview Reward Modal Functions
 * ==========================================================================
 */
// --- Admin reward moved to admin-reward.js ---

