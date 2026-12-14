/**
 * 教师端课表
 * @description 按周加载课表、周导航、课程确认 / 状态更新、截图与导出。
 */
import { getScheduleWatermarkText } from '../shared/schedule-helpers.js';
import { showTableLoading, hideTableLoading } from '../shared/loading-ui.js';
import { renderTableErrorRow } from '../shared/error-ui.js';
import {
    appendScheduleWatermark,
    buildCardTeacherArea,
    groupSchedulesBySlot,
    bindWeekNavigation,
    setupWeekViewExportButton,
    updateTeacherScheduleStatus as updateScheduleStatus
} from '../shared/schedule-view-utils.js';
import {
    clearChildren,
    createElement,
    formatTimeRange,
    formatWeekRangeText,
    getWeekDates,
    normalizeDateKey,
    setText,
    showInlineFeedback,
    toISODate,
    startOfWeek
} from './utils.js';
const { escapeHtml, safeSetHTML } = window.SecurityUtils;



// 导入时间槽工具函数
import { getTimeSlotFromStartTime } from './time-slots.js';
import { captureWeekTableToClipboard, captureMobileScheduleView } from '../../components/schedule-view-capture.js';
import { clearMobileScheduleView, renderMobileScheduleView } from '../shared/mobile-schedule-view.js';
import { bindViewModeToggle, getScheduleViewMode, onViewModeChange } from '../shared/schedule-view-mode.js';

let currentWeekStart = null;
let cachedSchedules = [];
let scheduleLoadSeq = 0;

window.teacherShowPlan = false;

const elements = {
    header: () => document.getElementById('weeklyHeader'),
    body: () => document.getElementById('weeklyBody'),
    rangeLabel: () => document.getElementById('weekRange'),
    feedback: () => document.getElementById('scheduleFeedback'),
    prevWeekBtn: () => document.getElementById('prevWeek'),
    nextWeekBtn: () => document.getElementById('nextWeek')
};

export async function initSchedulesSection() {
    currentWeekStart = currentWeekStart || startOfWeek(new Date());
    bindNavigation();
    syncShowPlanButton();
    bindWeekViewExportButton();
    bindViewModeToggle('schedules');
    onViewModeChange(() => renderSchedules(getWeekDates(currentWeekStart), cachedSchedules));
    await loadSchedules(currentWeekStart);
}

function bindWeekViewExportButton() {
    setupWeekViewExportButton({
        buttonId: 'exportTeacherWeekViewBtn',
        onClick: exportWeekView
    });
}

function exportWeekView() {
    if (getScheduleViewMode() === 'mobile') {
        captureMobileScheduleView({ scopeId: 'schedules', label: '本周课表' });
    } else {
        captureWeekTableToClipboard({ label: '本周课表' });
    }
}

window.toggleTeacherShowPlan = async function () {
    window.teacherShowPlan = !window.teacherShowPlan;
    syncShowPlanButton();
    await loadSchedules(currentWeekStart || startOfWeek(new Date()), true);
};

function syncShowPlanButton() {
    const btn = document.getElementById('toggleTeacherShowPlanBtn');
    const text = document.getElementById('teacherShowPlanBtnText');
    if (text) text.textContent = window.teacherShowPlan ? '隐藏全部安排' : '显示全部安排';
    if (btn) {
        const isActive = !!window.teacherShowPlan;
        const color = isActive ? '#ef4444' : '#2ECC71';
        btn.classList.toggle('schedule-toggle-active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
        btn.style.backgroundColor = color;
        btn.style.borderColor = color;
        btn.style.color = '#fff';
    }
}

function bindNavigation() {
    bindWeekNavigation({
        prevBtn: elements.prevWeekBtn(),
        nextBtn: elements.nextWeekBtn(),
        onPrev: () => {
            currentWeekStart.setDate(currentWeekStart.getDate() - 7);
            loadSchedules(currentWeekStart);
        },
        onNext: () => {
            currentWeekStart.setDate(currentWeekStart.getDate() + 7);
            loadSchedules(currentWeekStart);
        }
    });
}

export async function loadSchedules(baseDate, showLoading = true) {
    const requestId = ++scheduleLoadSeq;
    const weekStart = startOfWeek(baseDate);
    currentWeekStart = weekStart;
    const weekDates = getWeekDates(weekStart);
    updateWeekRangeLabel(weekDates);

    // Inject custom styles for single-row view to fix sticky first column issue
    if (!document.getElementById('single-row-fix-style')) {
        const style = document.createElement('style');
        style.id = 'single-row-fix-style';
        style.innerHTML = `
            /* 单行视图：首格不再 sticky。
               表头首格与其它日期表头同为浅灰 #F8F9FA（修复首格白底不一致）；
               表体首格保持透明，与同行其它单元格一致。 */
            #schedules .weekly-schedule-table thead th:first-child {
                width: auto !important;
                position: static !important;
                background-color: #F8F9FA !important;
                border-right: 1px solid #E5E7EB !important;
                z-index: auto !important;
                min-width: 140px; /* Essential for cell width consistency */
            }
            #schedules .weekly-schedule-table tbody td:first-child {
                width: auto !important;
                position: static !important;
                background-color: transparent !important;
                border-right: 1px solid #E5E7EB !important;
                z-index: auto !important;
                min-width: 140px; /* Essential for cell width consistency */
            }
            /* Fix hover effect on first cell */
            #schedules .weekly-schedule-table tbody tr:hover td:first-child {
                background-color: transparent !important;
            }
            /* ALLOW FULL LOCATION TEXT & VARIABLE HEIGHT */
            .schedule-footer .location-text {
                white-space: normal !important;
                overflow: visible !important;
                text-overflow: unset !important;
                height: auto !important;
                max-height: none !important;
                line-height: 1.4;
            }
            .schedule-card-group {
                height: auto !important;
                min-height: 100px; /* Maintain minimum but allow growth */
            }
        `;
        document.head.appendChild(style);
    }

    // 获取表格容器
    const tableContainer = document.querySelector('#schedules .schedule-unified-card');

    // 1. 先渲染表头，以便加载动画能正确探测高度
    renderHeader(weekDates);

    // 2. 显示加载动画
    if (showLoading && tableContainer) {
        showTableLoading(tableContainer, '正在加载课程安排数据...', '#weeklyHeader');
    }

    try {
        const startDate = toISODate(weekDates[0]);
        const endDate = toISODate(weekDates[weekDates.length - 1]);

        const schedules = await window.apiUtils.get('/teacher/schedules', {
            startDate,
            endDate,
            ...(window.teacherShowPlan ? { show_plan: 'true' } : {})
        });

        if (!Array.isArray(schedules)) {
            throw new Error('课程安排响应格式无效');
        }
        cachedSchedules = schedules;
        if (requestId !== scheduleLoadSeq) return;
        renderSchedules(weekDates, cachedSchedules);
        showInlineFeedback(elements.feedback(), '', 'info');
    } catch (error) {
        if (requestId !== scheduleLoadSeq) return;
        renderScheduleErrorState(weekDates, currentWeekStart, error);
        showInlineFeedback(elements.feedback(), '加载课程安排失败，请点击重试', 'error');
    } finally {
        // 3. 加载完成后隐藏动画
        if (requestId === scheduleLoadSeq && showLoading && tableContainer) {
            hideTableLoading(tableContainer);
        }
    }
}

function renderSchedules(weekDates, schedules) {
    const tableContainer = document.querySelector('#schedules .schedule-unified-card');
    if (getScheduleViewMode() === 'mobile' && tableContainer) {
        renderMobileScheduleView(tableContainer, weekDates, schedules || [], {
            scopeId: 'schedules',
            personName: s => s.student_name || '未分配学生',
            editableStatus: true,
            formatTimeRange,
            onStatusChange: (schedule, newStatus) => updateScheduleStatus(schedule.id, newStatus, schedule.teacher_uid),
            onStatusChanged: (err, message) => {
                const fb = document.getElementById('scheduleFeedback');
                if (fb) showInlineFeedback(fb, message, err ? 'error' : 'success');
            },
            emptyText: '暂无排课'
        });
        return;
    }
    if (tableContainer) clearMobileScheduleView(tableContainer);
    renderHeader(weekDates);
    renderBody(weekDates, schedules);
}

function renderHeader(weekDates) {
    const thead = elements.header();
    if (!thead) return;
    clearChildren(thead);

    const row = document.createElement('tr');

    // Remove Student Name Header for Single-Row View

    // Date Headers
    weekDates.forEach(date => {
        const iso = toISODate(date);
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const weekdayNames = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
        const weekday = weekdayNames[date.getDay()];

        const th = createElement('th', 'date-header');
        th.dataset.date = iso;

        const dateLabel = createElement('div', 'date-label');
        dateLabel.textContent = `${month}月${day}日`;

        const dayLabel = createElement('div', 'day-label', { textContent: weekday });
        th.appendChild(dateLabel);
        th.appendChild(dayLabel);
        const metaEl = window.ScheduleDateLabels?.createHeaderMetaElement(date);
        if (metaEl) th.appendChild(metaEl);
        row.appendChild(th);
    });
    thead.appendChild(row);
}

function renderBody(weekDates, schedules) {
    const tbody = elements.body();
    if (!tbody) return;
    clearChildren(tbody);

    if (!schedules || schedules.length === 0) {
        renderFullEmptyState(weekDates);
        return;
    }

    // Single Row Layout
    const row = document.createElement('tr');

    // Iterate Dates directly
    weekDates.forEach(date => {
        const iso = toISODate(date);
        const cell = createElement('td', 'schedule-cell');

        // Filter schedules for this date from the flat list
        const dailySchedules = schedules.filter(s => {
            const sDate = s.date || s.lesson_date || s.start_date || s.schedule_date;
            return normalizeDateKey(sDate) === iso;
        });

        if (dailySchedules.length > 0) {
            dailySchedules.sort((a, b) => (a.start_time || '').localeCompare(b.start_time || ''));

            // Group by Time/Location
            const groups = groupSchedulesBySlot(dailySchedules);
            groups.forEach(group => {
                cell.appendChild(buildScheduleCard(group));
            });
        } else {
            const empty = createElement('div', 'no-schedule-dash', { textContent: '-' });
            cell.appendChild(empty);
        }
        row.appendChild(cell);
    });

    tbody.appendChild(row);
}

function renderFullEmptyState(weekDates) {
    const tbody = elements.body();
    const row = document.createElement('tr');

    weekDates.forEach(() => {
        const cell = createElement('td', 'schedule-cell');
        cell.appendChild(createElement('div', 'no-schedule-dash', { textContent: '-' }));
        row.appendChild(cell);
    });
    tbody.appendChild(row);
}

/**
 * 构建排课卡片 (仿照管理员端样式)
 * @param {Array} group 相同时间/地点的排课记录组
 */
function buildScheduleCard(group) {
    if (!group || !group.length) return document.createElement('div');
    const first = group[0];

    // 1. 时间槽逻辑 (早/中/晚)
    let slot = 'morning';
    const h = parseInt((first.start_time || '00:00').substring(0, 2), 10);
    if (h >= 12) slot = 'afternoon';
    if (h >= 19) slot = 'evening';

    // Force colors to ensure visual match regardless of CSS issues
    const colors = {
        morning: { bg: '#DBEAFE', border: '#93C5FD' },
        afternoon: { bg: '#FEF3C7', border: '#FCD34D' },
        evening: { bg: '#F3E8FF', border: '#D8B4FE' }
    };
    const theme = colors[slot];

    // 检测是否整组取消
    const isAllCancelled = group.every(rec => (rec.status || '').toLowerCase() === 'cancelled');

    const card = createElement('div', `schedule-card-group slot-${slot}${isAllCancelled ? ' status-cancelled' : ''}`);

    appendScheduleWatermark(card, getScheduleWatermarkText(group));
    card.style.backgroundColor = theme.bg;
    card.style.borderColor = theme.border;
    card.style.borderWidth = '1px';
    card.style.borderStyle = 'solid';

    // 内容容器
    const content = createElement('div', 'card-content');

    // 2. 人员区：单人一行「姓名 授课类型 状态」；多人时评审/咨询族、集体活动
    //    内联（类型名在前），其它类型每行一位老师。教师端可逐人快速切状态。
    const listDiv = createElement('div', 'schedule-list');

    const statusMap = { 'pending': '待确认', 'confirmed': '已确认', 'completed': '已完成', 'cancelled': '已取消', 'modified_away': '已调整' };

    const teacherArea = buildCardTeacherArea(group, {
        // 教师端视角：卡片主语是学生（谁在上课）
        personName: (rec) => rec.student_name || '未指定',
        typeLabelOf: (rec) => String(rec.schedule_type_cn || rec.schedule_type || '课程').trim(),
        buildStatusNode: (rec) => {
            const st = (rec.status || 'pending').toLowerCase();

            const statusSelect = createElement('select', `status-select ${st}`);
            statusSelect.dataset.lastStatus = st;

            Object.keys(statusMap).forEach(key => {
                const opt = document.createElement('option');
                opt.value = key;
                opt.textContent = statusMap[key];
                if (key === st) opt.selected = true;
                statusSelect.appendChild(opt);
            });

            // 阻止点击下拉框触发状态面板（保留卡片/名字的原有点击行为）
            statusSelect.addEventListener('click', (e) => e.stopPropagation());

            statusSelect.addEventListener('change', async (e) => {
                e.stopPropagation();
                const newStatus = e.target.value;
                const oldStatus = statusSelect.dataset.lastStatus;

                statusSelect.disabled = true;
                statusSelect.blur();

                try {
                    // 远程优先：先同步数据库，成功后再更新本地UI
                    await updateScheduleStatus(rec.id, newStatus, rec.teacher_uid);
                    statusSelect.className = `status-select ${newStatus}`;
                    statusSelect.dataset.lastStatus = newStatus;
                    showInlineFeedback(elements.feedback(), '状态更新成功', 'success');
                } catch (err) {
                    statusSelect.value = oldStatus;
                    statusSelect.className = `status-select ${oldStatus}`;
                    showInlineFeedback(elements.feedback(), '更新失败', 'error');
                } finally {
                    statusSelect.disabled = false;
                }
            });

            return statusSelect;
        }
    });
    listDiv.appendChild(teacherArea);
    content.appendChild(listDiv);

    // 3. 底部信息
    const footer = createElement('div', 'schedule-footer');

    const timeRange = `${first.start_time ? first.start_time.substring(0, 5) : ''} - ${first.end_time ? first.end_time.substring(0, 5) : ''}`;
    const loc = first.location || '';

    const timeDiv = createElement('div', 'time-text', { textContent: timeRange });
    const locDiv = createElement('div', 'location-text', {
        textContent: loc,
        style: 'flex:1;'
    });
    footer.appendChild(timeDiv);
    footer.appendChild(locDiv);

    // 费用在「费用管理」（fees）页统一管理，此处不再渲染费用按钮（2026-09-07）

    footer.style.display = 'flex';
    footer.style.alignItems = 'center';

    content.appendChild(footer);

    card.appendChild(content);
    return card;
}

/**
 * 更新课程状态 (使用 window.apiUtils 保持一致)
 */
// updateScheduleStatus 由 shared/schedule-view-utils.js 提供（别名导入）

// --------------------------------------------------------------------------
// End of Build Schedule Card
// --------------------------------------------------------------------------


function renderScheduleErrorState(weekDates, weekStart, error) {
    // 错误态一律用桌面表展示（含行内重试）
    renderHeader(weekDates);

    const tbody = elements.body();
    if (!tbody) return;
    // 统一错误态（shared/error-ui.js）替代内联样式的错误行
    renderTableErrorRow(tbody, {
        colspan: 7,
        error,
        title: '课程安排加载失败',
        detail: null,
        onRetry: () => loadSchedules(weekStart, true),
        retryText: '重试'
    });
}

function updateWeekRangeLabel(weekDates) {
    const labelEl = elements.rangeLabel();
    if (!labelEl || weekDates.length === 0) return;
    setText(labelEl, formatWeekRangeText(weekDates[0], weekDates[weekDates.length - 1]));
}

// startOfWeek is imported from ../shared/schedule-helpers.js



// Add global click listener to close dropdowns when clicking outside
document.addEventListener('click', (e) => {
    if (!e.target.closest('.status-dropdown') && !e.target.closest('.chip')) {
        document.querySelectorAll('.status-dropdown').forEach(dropdown => {
            dropdown.style.display = 'none';
        });
    }
});

export function refreshSchedules() {
    return loadSchedules(currentWeekStart);
}

