/**
 * 统计页编排（ESM）。
 *
 * 从 legacy-adapter.js 迁来：那套「顶层 function → window 全局」的兼容层让统计页
 * 依赖加载顺序（后加载覆盖全局），也让 stats-logic.js 反过来要轮询等 window.StatsLogic
 * 就绪（50ms × 最多 3s）。迁成 ESM 后：
 *   · 本模块直接 import stats-logic.js 的实现，不再需要等 window 挂载；
 *   · window.loadStatistics 仍然挂上，外部调用点（index.js / ui-layout.js）不变。
 *
 * 口径说明：图表渲染全部走 stats-logic.js 的唯一实现，本模块只负责取数与编排。
 */
import {
    convertUserStatsToStackData,
    getLegendColor,
    renderScheduleTypeChart,
    renderTeacherTypeStackedChart,
    renderStudentTypeStackedChart,
    renderTeacherTypePerTeacherCharts,
    renderStudentTypePerStudentCharts,
    setupTeacherChartsFilter,
    getSelectedTeacherForCharts,
    setupStudentChartsFilter,
    getSelectedStudentForCharts
} from './stats-logic.js';

function initializeStatisticsControls() {
    const statsStart = document.getElementById('statsStartDate');
    const statsEnd = document.getElementById('statsEndDate');
    if (!statsStart || !statsEnd) return;

    // 默认上个月 (User Request)
    const now = new Date();
    // Get first day of last month
    const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    // Get last day of last month
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);

    const sDate = toISODate(firstDay);
    const eDate = toISODate(lastDay);

    statsStart.value = sDate;
    statsEnd.value = eDate;

    // --- Date Synchronization Logic ---
    // 三个视图共用总体概览的一组日期控件（statsStartDate/statsEndDate），
    // 教师/学生视图的独立控件已随其 query-section 移除，无需再互相同步。
    const statsGroup = { prefix: 'stats', start: 'statsStartDate', end: 'statsEndDate' };

    let isGlobalSyncing = false;
    function syncDateInputs(sourcePrefix, triggerQuery = true) {
        if (isGlobalSyncing) return;
        isGlobalSyncing = true;

        try {
            const sVal = document.getElementById(statsGroup.start).value;
            const eVal = document.getElementById(statsGroup.end).value;

            // 同步快捷按钮高亮状态
            const container = document.querySelector(`.preset-buttons[data-target="${statsGroup.prefix}"]`);
            if (container && window.DateRangeUtils && window.DateRangeUtils.syncPresetButtons) {
                window.DateRangeUtils.syncPresetButtons(sVal, eVal, container);
            }
        } finally {
            isGlobalSyncing = false;
        }
    }

    const sEl = document.getElementById(statsGroup.start);
    const eEl = document.getElementById(statsGroup.end);
    if (sEl) sEl.addEventListener('change', () => syncDateInputs(statsGroup.prefix));
    if (eEl) eEl.addEventListener('change', () => syncDateInputs(statsGroup.prefix));
    // 绑定统计页面的预设按钮（今日/本周/本月/本季度），并同步到导出对话框
    // 绑定统计页面的预设按钮（今日/本周/本月/上月/本季度）
    try {
        const allPresetBtns = document.querySelectorAll('.preset-btn');
        if (allPresetBtns && allPresetBtns.length > 0) {
            allPresetBtns.forEach(btn => {
                btn.addEventListener('click', async () => {
                    const preset = btn.getAttribute('data-preset') || btn.getAttribute('data-range');
                    if (!window.DateRangeUtils) return;
                    const range = window.DateRangeUtils.computeRange(preset);
                    if (!range) return;

                    // 1. Determine Context (Target)
                    const container = btn.closest('.preset-buttons');
                    const target = container ? (container.getAttribute('data-target') || 'stats') : 'stats';

                    // 2. 设置本地输入框值 (作为同步源)
                    const startId = target === 'stats' ? 'statsStartDate' : `${target}StartDate`;
                    const endId = target === 'stats' ? 'statsEndDate' : `${target}EndDate`;
                    const sS = document.getElementById(startId);
                    const eS = document.getElementById(endId);
                    if (sS) sS.value = range.start;
                    if (eS) eS.value = range.end;

                    // 3. 执行全局同步并触发其他区域查询
                    syncDateInputs(target, true);

                    // 4. 特殊处理：同步导出对话框和执行本地查询
                    if (window.ExportDialog && typeof window.ExportDialog.applyPreset === 'function') {
                        try { window.ExportDialog.applyPreset(preset); } catch (_) { }
                    }

                    // 如果是在概览 Tab 点击，则直接触发一次 loadStatistics
                    if (target === 'stats') {
                        if (typeof loadStatistics === 'function') {
                            try { await loadStatistics(); } catch (err) { }
                        }
                    }
                });
            });
        }
    } catch (e) {

    }

    // 初次进入页面，触发一次同步高亮
    if (window.DateRangeUtils && window.DateRangeUtils.syncPresetButtons) {
        const presetContainer = document.querySelector(`.preset-buttons[data-target="${statsGroup.prefix}"]`);
        if (sEl && eEl && presetContainer) {
            window.DateRangeUtils.syncPresetButtons(sEl.value, eEl.value, presetContainer);
        }
    }
}

function ensureStatisticsInitialized() {
    if (statisticsInitialized) return;
    statisticsInitialized = true;

    // 预热 Chart.js 懒加载：与下方日期初始化、首次 API 请求并行进行。
    // 预热失败只记录；首次 loadStatistics 会 await 同一加载流程并渲染可重试的区域错误态。
    ensureChartReady().catch(function (error) {
        console.error('[statistics] Chart.js 预热失败:', error);
    });

    // 初始化日期控件为当月
    initializeStatisticsControls();

    // 初始化Tab切换
    initializeStatisticsTabs();

}

function initializeStatisticsTabs() {
    // 修改选择器以匹配新的HTML结构
    // 修改选择器以匹配新的HTML结构 - 放宽选择器
    const tabBtns = document.querySelectorAll('.statistics-tabs .tab-btn');
    const overviewEl = document.getElementById('statsOverview');
    const teacherEl = document.getElementById('statsTeacher');
    const studentEl = document.getElementById('statsStudent');
    if (!tabBtns.length || !overviewEl || !teacherEl || !studentEl) return;

    // 把公共查询区域（日期/查询/快捷按钮）移动到目标视图卡片顶部。
    // 三个视图共用同一 DOM 实例：以总体概览的实现为唯一基准，教师/学生视图
    // 不再各自维护一份（避免样式漂移与三组日期互相同步的复杂度）。
    // 三个视图都有整体背景卡片（stats-unified-card），目标即各视图的卡片。
    function moveQuerySection(view) {
        const qs = document.querySelector('.statistics-container .query-section');
        if (!qs) return;
        const targetCard = document.querySelector(`#stats${view.charAt(0).toUpperCase() + view.slice(1)} .stats-unified-card`);
        if (targetCard && qs.parentElement !== targetCard) {
            targetCard.insertBefore(qs, targetCard.firstChild);
        }
        // 「全部教师」选择框位于公共查询栏内，随 query-section 在三视图间移动；
        // 仅教师视图需要它，故按当前视图切换可见性（概览/学生视图隐藏）。
        const tf = document.getElementById('queryTeacherFilter');
        if (tf) tf.style.display = (view === 'teacher') ? '' : 'none';
    }

    const showView = (view) => {
        const currentActive = document.querySelector('.stats-view.active');
        const nextActive = view === 'overview' ? overviewEl : (view === 'teacher' ? teacherEl : studentEl);

        if (currentActive === nextActive) return;

        const fadeIn = (el) => {
            el.style.display = 'block';
            el.style.opacity = '0';
            // 强制重绘
            void el.offsetWidth;
            el.classList.add('active');
            el.style.opacity = '';
            el.style.display = '';
        };

        if (currentActive) {
            currentActive.classList.add('fade-out');
            setTimeout(() => {
                currentActive.classList.remove('active', 'fade-out');
                fadeIn(nextActive);
                moveQuerySection(view);
                loadStatistics();
            }, 300);
        } else {
            fadeIn(nextActive);
            moveQuerySection(view);
            loadStatistics();
        }
    };

    tabBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            tabBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            // 获取 dataset.view，若无则默认为 overview
            const view = btn.dataset.view || 'overview';
            showView(view);
        });
    });

    // 初始化显示（不带动画，避免首屏闪烁）
    if (!document.querySelector('.stats-view.active')) {
        overviewEl.classList.add('active');

        // 修正：同时设置 Overview 按钮为选中状态，确保 getStatisticsActiveView 获取正确视图
        const overviewBtn = document.querySelector('.statistics-tabs .tab-btn[data-view="overview"]');
        if (overviewBtn) overviewBtn.classList.add('active');

        // 修正：增加延迟加载统计数据，等待 DOM 完全渲染和可见可见，防止 Chart.js 渲染在 0x0 容器上
        setTimeout(() => {
            loadStatistics();
        }, 150); // Increased delay for better reliability on slower layouts
    }
}

function getStatisticsActiveView() {
    // Scope search to the statistics section to avoid collision with other tabs (e.g., user management)
    const container = document.getElementById('statistics');
    if (!container) return 'overview';

    // Find active tab button within statistics container
    const activeBtn = container.querySelector('.statistics-tabs .tab-btn.active');
    return activeBtn ? (activeBtn.dataset.view || activeBtn.getAttribute('data-view')) : 'overview';
}

function statsLoadingContainer(view, wrapper) {
    if (!wrapper) return null;
    if (view === 'overview') return wrapper.querySelector('.charts-section');
    if (view === 'teacher') return wrapper.querySelector('.teacher-charts-container');
    if (view === 'student') return wrapper.querySelector('.student-charts-container');
    return null;
}

async function loadStatistics() {
    // 获取反馈元素
    const statsFeedback = document.getElementById('statisticsFeedback');
    const activeView = getStatisticsActiveView();
    const activeWrapper = document.getElementById('stats' + activeView.charAt(0).toUpperCase() + activeView.slice(1));

    // 进入即显示加载动画：不等 StatsLogic、不等接口返回。
    // StatsLogic 由 type="module" 的 stats-logic.js 挂载，最坏情况需要等待 3s 才就绪，
    // 若把动画放到请求之后，这段空窗期页面毫无反馈。
    const showStatsLoading = () => {
        if (activeWrapper) activeWrapper.classList.add('stats-loading');
        const box = statsLoadingContainer(activeView, activeWrapper);
        if (box && window.UIHelper) {
            window.UIHelper.showTableLoading(box, '正在加载统计数据...', undefined, { minVisibleMs: STATS_LOADING_MIN_MS });
        }
        if (statsFeedback) {
            statsFeedback.textContent = '正在加载统计数据...';
            statsFeedback.className = 'feedback info';
            statsFeedback.style.display = 'block';
        }
    };
    const hideStatsLoading = () => {
        if (activeWrapper) activeWrapper.classList.remove('stats-loading');
        const box = statsLoadingContainer(activeView, activeWrapper);
        if (box && window.UIHelper) window.UIHelper.hideTableLoading(box);
        if (statsFeedback) statsFeedback.style.display = 'none';
    };

    showStatsLoading();

    // stats-logic.js 以 type="module" 加载，执行晚于 defer 脚本

    try {
        const statsStartEl = document.getElementById('statsStartDate');
        const statsEndEl = document.getElementById('statsEndDate');
        let startDate = statsStartEl && statsStartEl.value;
        let endDate = statsEndEl && statsEndEl.value;

        // 默认本月
        if (!startDate || !endDate) {
            const now = new Date();
            // Get first day of current month
            const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
            // Get last day of current month
            const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
            startDate = toISODate(firstDay);
            endDate = toISODate(lastDay);

            // Sync to elements immediately
            if (statsStartEl) statsStartEl.value = startDate;
            if (statsEndEl) statsEndEl.value = endDate;
        }

        // 加载态已在进入函数时统一显示（showStatsLoading），此处仅同步日期控件状态

        // 概览视图：饼图 + 教师/学生堆叠横向柱
        if (activeView === 'overview') {
            try {
                // 使用统一的加载动画工具（幂等：遮罩已存在时不重复创建）
                if (activeWrapper && window.UIHelper) {
                    const chartsSection = activeWrapper.querySelector('.charts-section');
                    if (chartsSection) {
                        window.UIHelper.showTableLoading(chartsSection, '正在加载统计数据...', undefined, { minVisibleMs: STATS_LOADING_MIN_MS });
                    }
                }

                // Reset animations for overview charts
                const chartContainers = document.querySelectorAll('#statsOverview .charts-section .chart-container');
                chartContainers.forEach(el => {
                    el.classList.remove('chart-anim-active');
                    el.classList.add('chart-anim-enter');
                });

                // Parallel execution for faster loading
                let scheduleStats = null;
                let teacherStack = null;
                let studentStack = null;

                try {
                    const p1 = window.apiUtils.get('/admin/statistics/schedules', { startDate, endDate });
                    const p2 = window.apiUtils.get('/admin/statistics/users', { startDate, endDate });

                    // 2. Await all
                    const [statsData, userStatsData] = await Promise.all([p1, p2]);

                    // 检查数据有效性 - 如果加载失败,显示错误提示而非假数据
                    if (!statsData || !userStatsData) {
                        hideStatsLoading();

                        // 统一错误态：接口失败（区分于下方「暂无数据」的空态）
                        const chartsSection = activeWrapper?.querySelector('.charts-section');
                        renderUnifiedError(chartsSection, {
                            title: '数据加载失败',
                            detail: '请检查网络连接后重试',
                            onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
                        });
                        return;
                    }

                    // 3. 转换数据格式 - 鲁棒性处理：支持数组或对象包装格式
                    let scheduleDist = [];
                    if (Array.isArray(statsData)) {
                        scheduleDist = statsData;
                    } else if (statsData && Array.isArray(statsData.scheduleTypeDistribution)) {
                        scheduleDist = statsData.scheduleTypeDistribution;
                    }

                    // 检查关键数据是否存在
                    if (!scheduleDist || scheduleDist.length === 0) {
                        hideStatsLoading();

                        // 「暂无数据」是空态而非错误：不使用错误样式，避免误导用户重试
                        const chartsSection = activeWrapper?.querySelector('.charts-section');
                        if (chartsSection) {
                            chartsSection.replaceChildren();
                            const emptyNote = document.createElement('div');
                            emptyNote.className = 'empty-state-note';
                            emptyNote.textContent = '当前统计周期内暂无排课数据';
                            chartsSection.appendChild(emptyNote);
                        }
                        return;
                    }

                    const tStack = (userStatsData && Array.isArray(userStatsData.teacherStats))
                        ? window.StatsLogic.convertUserStatsToStackData(userStatsData.teacherStats, Infinity)
                        : { labels: [], datasets: [] };
                    const sStack = (userStatsData && Array.isArray(userStatsData.studentStats))
                        ? window.StatsLogic.convertUserStatsToStackData(userStatsData.studentStats, Infinity)
                        : { labels: [], datasets: [] };

                    // 4. Render - 延迟一小段时间确保 DOM 稳定（特别是 Canvas 尺寸）
                    setTimeout(async () => {
                        try {
                            // Chart.js 懒加载就绪后再渲染，避免首屏守卫静默跳过
                            await ensureChartReady();
                            window.StatsLogic.renderScheduleTypeChart(scheduleDist);
                            // 两个汇总图按较多人数对齐：人数少的一方补空沉底
                            const summarySlots = (window.StatsLogic && window.StatsLogic.computeSummarySlotTarget)
                                ? window.StatsLogic.computeSummarySlotTarget(tStack, sStack)
                                : Math.max((tStack.labels || []).length, (sStack.labels || []).length);
                            window.StatsLogic.renderTeacherTypeStackedChart(tStack, summarySlots);
                            window.StatsLogic.renderStudentTypeStackedChart(sStack, summarySlots);

                            // 嵌套 rAF 确保浏览器完成绘制
                            requestAnimationFrame(() => {
                                requestAnimationFrame(() => {
                                    const activeContainers = document.querySelectorAll('#statsOverview .charts-section .chart-container');
                                    activeContainers.forEach(el => {
                                        el.classList.remove('chart-anim-enter');
                                        el.classList.add('chart-anim-active');
                                    });
                                });
                            });
                            hideStatsLoading();
                        } catch (chartError) {
                            hideStatsLoading();
                            const chartsSection = activeWrapper?.querySelector('.charts-section');
                            renderUnifiedError(chartsSection, {
                                error: chartError,
                                title: '统计图表加载失败',
                                detail: '请点击重试重新加载统计图表',
                                onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
                            });
                        }
                    }, 50);

                } catch (generalError) {
                    hideStatsLoading();

                    // 统一错误态 + 重试入口
                    const chartsSection = activeWrapper?.querySelector('.charts-section');
                    renderUnifiedError(chartsSection, {
                        error: generalError,
                        detail: '发生未知错误，请稍后重试',
                        onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
                    });
                }

                return;
            } catch (overviewError) {

                // Fallthrough to global catch if needed, or handle locally
                throw overviewError;
            }
        }

        // 教师/学生统计视图：时间轴折线 + 每日类型堆叠柱
        // 优化：先显示加载动画，再加载数据

        if (activeView === 'teacher') {
            const chartGrid = document.getElementById('teacherChartsContainer');
            if (chartGrid) chartGrid.innerHTML = ''; // 清理旧内容，重置高度

            const teacherContainer = document.querySelector('.teacher-charts-container');
            if (teacherContainer && window.UIHelper) {
                window.UIHelper.showTableLoading(teacherContainer, '正在加载统计数据...', undefined, { minVisibleMs: STATS_LOADING_MIN_MS });

                // Reset animations
                const chartContainers = teacherContainer.querySelectorAll('.chart-container');
                chartContainers.forEach(el => {
                    el.classList.remove('chart-anim-active');
                    el.classList.add('chart-anim-enter');
                });
            }
        }

        if (activeView === 'student') {
            const chartGrid = document.getElementById('studentChartsContainer');
            if (chartGrid) chartGrid.innerHTML = ''; // 清理旧内容，重置高度

            const studentContainer = document.querySelector('.student-charts-container');
            if (studentContainer && window.UIHelper) {
                window.UIHelper.showTableLoading(studentContainer, '正在加载统计数据...', undefined, { minVisibleMs: STATS_LOADING_MIN_MS });

                // Reset animations
                const chartContainers = studentContainer.querySelectorAll('.chart-container');
                chartContainers.forEach(el => {
                    el.classList.remove('chart-anim-active');
                    el.classList.add('chart-anim-enter');
                });
            }
        }

        // 开始加载数据
        let rawSchedules = [];
        try {

            const resp = await window.apiUtils.get('/admin/schedules/grid', { start_date: startDate, end_date: endDate });
            if (!Array.isArray(resp)) {
                throw new Error('排课统计响应格式无效');
            }

            rawSchedules = resp.map(r => {
                const rawDate = r.date ?? r.class_date ?? r['class-date'] ?? r.arr_date;
                let dateISO = '';
                if (rawDate) {
                    const d = new Date(rawDate);
                    dateISO = Number.isNaN(d.getTime()) ? (typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '') : toISODate(d);
                }
                const typeId = r.course_id ?? r.type_id ?? r.schedule_type_id;
                let typeText = r.schedule_type_cn || r.schedule_types || r.schedule_type || '';
                try {
                    if (typeId != null && window.ScheduleTypesStore && window.ScheduleTypesStore.getById) {
                        const info = window.ScheduleTypesStore.getById(typeId);
                        if (info && !r.schedule_type_cn) typeText = info.description || info.name || typeText;
                    }
                } catch (_) { }

                return {
                    ...r,
                    date: dateISO,
                    schedule_types: typeText,
                    schedule_type_cn: r.schedule_type_cn,
                    teacher_name: r.teacher_name || r.teacherName || '未分配',
                    student_name: r.student_name || '未指定'
                };
            });
        } catch (apiError) {
            const target = activeView === 'teacher'
                ? document.querySelector('.teacher-charts-container')
                : document.querySelector('.student-charts-container');
            if (target && window.UIHelper) {
                window.UIHelper.hideTableLoading(target);
            }
            if (activeWrapper) activeWrapper.classList.remove('stats-loading');
            renderUnifiedError(target, {
                error: apiError,
                title: '统计数据加载失败',
                detail: '请点击重试重新加载排课统计',
                onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
            });
            return;
        }

        const dayLabels = (window.StatsPlugins && typeof window.StatsPlugins.buildDayLabels === 'function')
            ? window.StatsPlugins.buildDayLabels(startDate, endDate)
            : buildDatesRange(startDate, endDate).map(d => toISODate(d));

        // 教师/学生视图渲染前同样确保 Chart.js 就绪（懒加载场景的首屏时序问题）
        await ensureChartReady();

        // 每日汇总改用统计口径的权威数据源（每日 × 类型，session 去重、无师生 JOIN 过滤），
        // grid 数据源会缺"已删除师生参与"的课程导致图例类型不全；接口失败降级回 grid 聚合。
        let dailyTypeStacks = null;
        try {
            const dailyStats = await window.apiUtils.get('/admin/statistics/daily-schedules', { startDate, endDate });
            if (Array.isArray(dailyStats) && window.StatsPlugins && typeof window.StatsPlugins.buildStacksFromDailyStats === 'function') {
                dailyTypeStacks = window.StatsPlugins.buildStacksFromDailyStats(dailyStats, dayLabels);
            }
        } catch (dailyStatsError) {
            console.warn('[statistics] 每日统计接口失败，回退 grid 聚合:', dailyStatsError);
        }

        if (activeView === 'teacher') {
            try {
                if (window.StatsPlugins) {
                    // 兜底聚合也要按 session 去重，才与 /admin/statistics/daily-schedules 口径一致
                    const typeStacks = dailyTypeStacks || window.StatsPlugins.buildStackedByTypePerDay(dedupeSessions(rawSchedules), dayLabels);
                    window.StatsPlugins.renderStackedBarChart('teacherDailyTypeStackChart', dayLabels, typeStacks, { theme: 'accessible', interactionMode: 'index', showTotalLine: true });
                    // 文字摘要（与下方单人卡片同构）：共 N 节 / 色点类型 / 折算
                    renderDailySummaryPanel('teacher', typeStacks);
                }
                // 新增：教师下拉筛选 + 每位教师类型曲线图
                try {
                    window.StatsLogic.setupTeacherChartsFilter(rawSchedules, dayLabels);
                    const selected = window.StatsLogic.getSelectedTeacherForCharts();
                    window.StatsLogic.renderTeacherTypePerTeacherCharts(rawSchedules, dayLabels, selected);
                } catch (filterError) {
                    // 不再静默吞错：个人图渲染失败会表现为"只剩按日期汇总"，必须可见
                    console.error('[statistics] 教师个人图表渲染失败:', filterError);
                    const grid = document.getElementById('teacherChartsContainer');
                    if (grid && !grid.querySelector('.person-stat-card')) {
                        renderUnifiedError(grid, {
                            title: '个人图表渲染失败',
                            detail: '请刷新页面后重试',
                            onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
                        });
                    }
                }
            } finally {
                const teacherContainer = document.querySelector('.teacher-charts-container');
                if (teacherContainer && window.UIHelper) {
                    window.UIHelper.hideTableLoading(teacherContainer);
                }
                if (activeWrapper) activeWrapper.classList.remove('stats-loading');
                // 隐藏反馈
                if (statsFeedback) {
                    statsFeedback.style.display = 'none';
                }

                // Trigger animation
                if (teacherContainer) {
                    setTimeout(() => {
                        const chartContainers = teacherContainer.querySelectorAll('.chart-container');
                        chartContainers.forEach(el => {
                            el.classList.add('chart-anim-active');
                        });
                    }, 50);
                }
            }
            return;
        }

        if (activeView === 'student') {
            try {
                if (window.StatsPlugins) {
                    // 兜底聚合同样按 session 去重：学生统计口径是「参与了几节课」
                    const typeStacks = dailyTypeStacks || window.StatsPlugins.buildStackedByTypePerDay(dedupeSessions(rawSchedules), dayLabels);
                    window.StatsPlugins.renderStackedBarChart('studentDailyTypeStackChart', dayLabels, typeStacks, { theme: 'accessible', interactionMode: 'index', showTotalLine: true });
                    // 文字摘要（与下方单人卡片同构）：共 N 节 / 色点类型 / 折算
                    renderDailySummaryPanel('student', typeStacks);
                }
                // 新增：学生下拉筛选 + 每位学生类型曲线图
                try {
                    window.StatsLogic.setupStudentChartsFilter(rawSchedules, dayLabels);
                    const selectedStu = window.StatsLogic.getSelectedStudentForCharts();
                    window.StatsLogic.renderStudentTypePerStudentCharts(rawSchedules, dayLabels, selectedStu);
                } catch (filterError) {
                    // 不再静默吞错：个人图渲染失败会表现为"只剩按日期汇总"，必须可见
                    console.error('[statistics] 学生个人图表渲染失败:', filterError);
                    const grid = document.getElementById('studentChartsContainer');
                    if (grid && !grid.querySelector('.error-state')) {
                        renderUnifiedError(grid, { title: '个人图表渲染失败', detail: '请刷新页面后重试', onRetry: () => window.loadStatistics && window.loadStatistics() });
                    }
                }
            } finally {
                const studentContainerEl = document.querySelector('.student-charts-container');
                if (studentContainerEl && window.UIHelper) {
                    window.UIHelper.hideTableLoading(studentContainerEl);
                }

                // 确保同步移除外层容器的加载类
                if (activeWrapper) activeWrapper.classList.remove('stats-loading');

                // 隐藏反馈
                if (statsFeedback) {
                    statsFeedback.style.display = 'none';
                }

                // Trigger animation
                if (studentContainerEl) {
                    setTimeout(() => {
                        const chartContainers = studentContainerEl.querySelectorAll('.chart-container');
                        chartContainers.forEach(el => {
                            el.classList.add('chart-anim-active');
                        });
                    }, 50);
                }
            }
            return;
        }

        // Fallback for unexpected activeView value
        if (statsFeedback) statsFeedback.style.display = 'none';

    } catch (error) {
        // activeView / activeWrapper 已在函数顶部计算，此处复用（视图在加载期间不会变化）
        if (activeWrapper) {
            activeWrapper.classList.remove('stats-loading');

            // 全局兜底：隐藏所有可能的加载遮罩
            if (window.UIHelper) {
                const containers = [
                    activeWrapper.querySelector('.charts-section'),
                    activeWrapper.querySelector('.teacher-charts-container'),
                    activeWrapper.querySelector('.student-charts-container')
                ];
                containers.forEach(c => {
                    if (c) window.UIHelper.hideTableLoading(c);
                });
            }
        }

        // 显示错误反馈
        if (statsFeedback) {
            statsFeedback.textContent = error?.code === 'AUTH_EXPIRED'
                ? '认证已过期，请重新登录'
                : '统计数据加载失败，请稍后重试';
            statsFeedback.className = 'feedback error';
            statsFeedback.style.display = 'block';
        }

        const errorContainer = statsLoadingContainer(activeView, activeWrapper);
        renderUnifiedError(errorContainer, {
            error,
            title: '统计图表加载失败',
            detail: '请点击重试重新加载统计图表',
            onRetry: () => { if (typeof window.loadStatistics === 'function') window.loadStatistics(); }
        });
    }
}

function renderDailySummaryPanel(view, stacks) {
    const panel = document.getElementById(`${view}DailySummaryPanel`);
    if (!panel) return;

    const stackArr = Array.isArray(stacks) ? stacks : [];
    const typeTotals = new Map();
    let total = 0;
    stackArr.forEach(s => {
        const label = (s && s.label) || '未分类';
        const sum = (s.data || []).reduce((a, v) => a + (Number(v) || 0), 0);
        if (sum <= 0) return;
        typeTotals.set(label, (typeTotals.get(label) || 0) + sum);
        total += sum;
    });

    const SL = (window.StatsLogic && typeof window.StatsLogic.accumulateConvertedType === 'function')
        ? window.StatsLogic
        : null;

    // 折算一律走唯一实现：优先复用已加载的 StatsLogic，退化时直接用 TypeConversion。
    // 不再在此处自维护别名表（曾因只折算评审、漏掉入户/集体活动/咨询而出错）。
    const converter = SL || (typeof window !== 'undefined' ? window.TypeConversion : null);

    let convertedText = '';
    if (converter) {
        const totals = converter.createConvertedTotals();
        typeTotals.forEach((count, label) => converter.accumulateConvertedType(totals, label, count));
        convertedText = converter.formatConvertedText(totals);
    }

    // DOM 构建（textContent）而非 innerHTML：类型名来自业务数据，避免注入面
    panel.textContent = '';

    const getColor = (label) => {
        try {
            if (typeof window.getLegendColor === 'function') return window.getLegendColor(label);
        } catch (_) { }
        return '#94A3B8';
    };

    // 数字滚动：优先用共享的 makeCountSpan（包成 .count-num 供 animateCountUp 滚动），
    // 降级时退回普通文本节点（不带动画）。
    const makeCount = (to) => (SL && typeof SL.makeCountSpan === 'function')
        ? SL.makeCountSpan(to)
        : (() => { const s = document.createElement('span'); s.textContent = String(to); return s; })();

    // 1) 共 N 节（与单人卡 .person-total-badge 同款，数字滚动）
    const badge = document.createElement('span');
    badge.className = 'person-total-badge';
    badge.appendChild(document.createTextNode('共 '));
    badge.appendChild(makeCount(total));
    badge.appendChild(document.createTextNode(' 节'));
    panel.appendChild(badge);

    // 2) 色点类型图例（与单人卡 .person-type-legend，计数滚动）
    const legend = document.createElement('span');
    legend.className = 'person-type-legend';
    Array.from(typeTotals.entries())
        .sort((a, b) => b[1] - a[1])
        .forEach(([label, count]) => {
            const item = document.createElement('span');
            item.className = 'person-legend-item';
            const dot = document.createElement('i');
            dot.className = 'person-legend-dot';
            dot.style.backgroundColor = getColor(label);
            item.appendChild(dot);
            item.appendChild(document.createTextNode(`${label} `));
            item.appendChild(makeCount(count));
            legend.appendChild(item);
        });
    panel.appendChild(legend);

    // 3) 折算（与单人卡 .person-converted，数值滚动）
    if (convertedText) {
        const conv = document.createElement('span');
        conv.className = 'person-converted';
        conv.appendChild(document.createTextNode('折算：'));
        // convertedText 形如 "入户 79 · 评审 25 · 集体活动 2"，按分隔拆出「类型 数值」
        convertedText.split(' · ').forEach((part, i) => {
            if (i > 0) conv.appendChild(document.createTextNode(' · '));
            const sp = part.split(' ');
            const label = sp.slice(0, -1).join(' ');
            const val = sp[sp.length - 1];
            conv.appendChild(document.createTextNode(label + ' '));
            conv.appendChild(makeCount(Number(val)));
        });
        panel.appendChild(conv);
    }

    // 4) 触发数字滚动（与单人卡一致）；减弱动画时 animateCountUp 内部瞬显
    if (SL && typeof SL.animateCountUp === 'function') SL.animateCountUp(panel);
}

function renderUnifiedError(container, { title, detail, error, onRetry } = {}) {
    if (!container) return;
    if (window.ErrorUI && typeof window.ErrorUI.renderErrorState === 'function') {
        window.ErrorUI.renderErrorState(container, { title, detail, error, onRetry });
    } else {
        container.textContent = (title || '数据加载失败') + (detail ? `，${detail}` : '，请重试');
    }
}

function dedupeSessions(rows) {
    const fn = window.StatsLogic && window.StatsLogic.dedupeRowsBySession;
    return typeof fn === 'function' ? fn(rows) : rows;
}

function buildDatesRange(startDate, endDate) {
    const s = new Date(startDate);
    const e = new Date(endDate);
    s.setHours(0, 0, 0, 0);
    e.setHours(0, 0, 0, 0);
    const days = [];
    for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
        days.push(new Date(d));
    }
    return days.length ? days : [new Date()];
}

function ensureChartReady() {
    if (typeof window.Chart !== 'undefined') return Promise.resolve();
    if (typeof window.loadChart !== 'function') return Promise.reject(chartLoadError());
    if (!window.__chartReadyPromise) {
        window.__chartReadyPromise = window.loadChart().catch(function (error) {
            window.__chartReadyPromise = null;
            throw error;
        });
    }
    return window.__chartReadyPromise.then(function () {
        if (typeof window.Chart === 'undefined') throw chartLoadError();
    });
}

function toISODate(date) {
    if (!date) return '';
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    // en-CA 的短日期格式恰好是 YYYY-MM-DD
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(d);
}

function chartLoadError() {
    return new Error('图表组件加载失败');
}

function isChartAvailable() {
    if (typeof window.Chart !== 'undefined') return true;
    if (typeof window.loadChart === 'function') {
        window.loadChart().catch(function (error) {
            console.error('[statistics] Chart.js 加载失败:', error);
        });
    }
    return false;
}

function getLegendColor(label) {
    if (window.ColorUtils && window.ColorUtils.getLegendColor) {
        return window.ColorUtils.getLegendColor(label);
    }
    const map = {
        '入户': '#4e73df', // Blue
        '试教': '#1cc88a', // Green
        '评审': '#36b9cc', // Cyan
        '咨询': '#f6c23e', // Yellow
        '线上辅导': '#e74a3b', // Red
        'Default': '#858796'
    };
    return map[label] || map['Default'];
}

function convertUserStatsToStackData(statsList, limit = 5) {
    if (!Array.isArray(statsList) || statsList.length === 0) {
        return { labels: [], datasets: [] };
    }

    // Filter out 0 value records
    const filteredStats = statsList.filter(item => {
        if (!item.types || typeof item.types !== 'object') return false;
        const total = Object.values(item.types).reduce((acc, count) => acc + (Number(count) || 0), 0);
        return total > 0;
    });

    // 按ID升序排列
    const sorted = filteredStats.sort((a, b) => Number(a.id || a.user_id || 0) - Number(b.id || b.user_id || 0)).slice(0, limit);

    const labels = sorted.map(item => item.name);

    // 收集所有类型
    const allTypes = new Set();
    sorted.forEach(person => {
        if (person.types && typeof person.types === 'object') {
            Object.keys(person.types).forEach(type => allTypes.add(type));
        }
    });

    // 按出现频率排序类型
    const typeCounts = {};
    sorted.forEach(person => {
        if (person.types && typeof person.types === 'object') {
            Object.entries(person.types).forEach(([type, count]) => {
                typeCounts[type] = (typeCounts[type] || 0) + count;
            });
        }
    });
    const sortedTypes = Array.from(allTypes).sort((a, b) => (typeCounts[b] || 0) - (typeCounts[a] || 0));

    const datasets = sortedTypes.map(type => ({
        label: type,
        data: sorted.map(item => {
            return (item.types && item.types[type]) || 0;
        }),
        backgroundColor: getLegendColor(type)
    }));

    return { labels, datasets };
}

// 外部调用点（index.js / ui-layout.js）走 window，保持原契约不变
window.loadStatistics = loadStatistics;
window.ensureStatisticsInitialized = ensureStatisticsInitialized;
// toISODate 原本是 legacy-adapter 的全局（stats-plugins 等处按 window.toISODate 读它），
// 随本模块一起迁到这里，契约不变。
window.toISODate = toISODate;

export {
    loadStatistics,
    ensureStatisticsInitialized,
    initializeStatisticsControls,
    initializeStatisticsTabs,
    getStatisticsActiveView
};
