/**
 * 数据导出对话框模块
 * 提供统一的导出配置界面，支持多种导出类型和文件格式
 *
 * 导出类型：
 * 1. teacher_info    - 老师信息数据（管理员）
 * 2. student_info    - 学生信息数据（管理员）
 * 3. schedule_data   - 排课数据合并导出（管理员，6 张工作表）
 * 4. teacher_schedule - 教师自身授课记录（教师端）
 * 5. teacher_homeroom - 班主任学生上课记录（教师端）
 * 6. student_schedule - 学生排课记录（学生端）
 *
 * 导出格式：Excel
 */

window.ExportDialog = (function () {
    // ============ 内部助手函数 ============
    /**
     * 获取当前用户信息（兼容 window.currentUser 和 localStorage）
     */
    function getCurrentUser() {
        if (window.currentUser && window.currentUser.userType) return window.currentUser;

        try {
            const userType = localStorage.getItem('userType');
            if (userType) return { userType };

            const userData = localStorage.getItem('userData');
            if (userData) {
                const user = JSON.parse(userData);
                if (user && typeof user === 'object') {
                    user.userType = user.userType || 'admin';
                    return user;
                }
            }
        } catch (e) { }

        return { userType: 'admin' };
    }

    // ============ 常量定义 ============
    const EXPORT_TYPES = {
        TEACHER_INFO: 'teacher_info',           // 老师信息数据
        STUDENT_INFO: 'student_info',           // 学生信息数据
        TEACHER_SCHEDULE: 'teacher_schedule',   // 教师自身授课记录
        TEACHER_HOMEROOM: 'teacher_homeroom',   // 班主任学生排课记录
        STUDENT_SCHEDULE: 'student_schedule',   // 学生排课记录
        SCHEDULE_DATA: 'schedule_data'          // 排课数据（教师+学生合并，6 工作表）
    };

    const EXPORT_FORMATS = {
        EXCEL: 'excel',
        CSV: 'csv'
    };

    const EXPORT_TYPE_CONFIG = {
        [EXPORT_TYPES.TEACHER_INFO]: {
            label: '老师信息数据',
            description: '导出所有老师的基本信息及相关统计数据',
            requiresDateRange: false,
            icon: 'person'
        },
        [EXPORT_TYPES.STUDENT_INFO]: {
            label: '学生信息数据',
            description: '导出所有学生的基本信息及相关统计数据',
            requiresDateRange: false,
            icon: 'people'
        },
        [EXPORT_TYPES.SCHEDULE_DATA]: {
            label: '排课数据',
            description: '导出指定时间范围内的排课数据（含教师、学生授课汇总与统计，共 6 张工作表）',
            requiresDateRange: true,
            icon: 'event_note'
        },
        // 以下仅供教师端 / 学生端使用（各自走专属路由），管理端已合并为 SCHEDULE_DATA
        [EXPORT_TYPES.TEACHER_SCHEDULE]: {
            label: '我的授课记录',
            description: '导出教师本人的排课数据（含汇总与统计）',
            requiresDateRange: true,
            icon: 'event_note'
        },
        [EXPORT_TYPES.TEACHER_HOMEROOM]: {
            label: '学生上课记录',
            description: '导出班主任绑定学生的排课数据（含汇总与统计）',
            requiresDateRange: true,
            icon: 'family_restroom'
        },
        [EXPORT_TYPES.STUDENT_SCHEDULE]: {
            label: '排课数据',
            description: '导出指定时间范围内的排课数据（含汇总与统计）',
            requiresDateRange: true,
            icon: 'calendar_month'
        }
    };

    // ============ 状态管理 ============
    const state = {
        isOpen: false,
        selectedType: null,
        selectedFormat: EXPORT_FORMATS.EXCEL,
        startDate: null,
        endDate: null,
        exportContext: null,
        presetType: null,       // 调用方指定的默认导出类型（open({ type })）
        allowedTypes: null,     // 调用方锁定的可选类型（open({ allowedTypes })，null = 不锁定）
        studentListScope: null, // 学生下拉当前已加载的范围，切换导出类型时用于判断是否需要重新拉取
        isExporting: false
    };

    // 学生下拉的请求序号：选择导出类型与默认日期回填会先后触发两次加载，
    // 用序号保证只有最后一次请求的结果被渲染（否则无日期的全量名单可能覆盖按日期收敛的名单）
    let studentListRequestSeq = 0;

    // ============ DOM 引用 ============
    let dialogElement = null;
    let modalOverlay = null;

    // ============ 类型标准化工具 ============
    /**
     * 标准化类型名称（英文key）
     * 将线上类型统一为基础类型：
     * - review_online → review
     * - visit_online → visit
     * - consultation_online → consultation
     * - review_record_online → review_record
     * - consultation_record_online → consultation_record
     * @param {string} typeKey - 类型英文标识 (如 review, review_online, visit, visit_online)
     * @returns {string} 标准化后的类型英文标识
     */
    // 直接依赖唯一实现 window.TypeConversion（type-conversion.js 先于本文件加载）。
    // 原来经 ExportManager.normalizeTypeKey 转一手，会让本文件被迫依赖整个
    // export-manager.js（约 40KB），而它只是给 student 端提供一个类型键归一。
    const normalizeTypeKey = (window.TypeConversion && window.TypeConversion.normalizeTypeKey)
        ? (k) => window.TypeConversion.normalizeTypeKey(k) || String(k || '').toLowerCase().trim()
        : ((typeKey) => String(typeKey || '').toLowerCase().trim());

    /**
     * 标准化类型中文描述
     * 将（线上）评审/（线上）入户/（线上）咨询统一为基础类型
     * @param {string} typeDesc - 类型中文描述 (如 评审, （线上）评审, 入户, （线上）入户)
     * @returns {string} 标准化后的中文描述
     */
    const normalizeTypeDesc = (typeDesc) => {
        let desc = String(typeDesc || '').trim();
        // （线上）评审 / 线上评审 → 评审
        if (desc === '（线上）评审' || desc === '(线上)评审' || desc === '线上评审') return '评审';
        // （线上）入户 / 线上入户 → 入户
        if (desc === '（线上）入户' || desc === '(线上)入户' || desc === '线上入户') return '入户';
        // （线上）咨询 / 线上咨询 → 咨询
        if (desc === '（线上）咨询' || desc === '(线上)咨询' || desc === '线上咨询') return '咨询';
        // （线上）评审记录 / 线上评审记录 → 评审记录
        if (desc === '（线上）评审记录' || desc === '(线上)评审记录' || desc === '线上评审记录') return '评审记录';
        // （线上）咨询记录 / 线上咨询记录 → 咨询记录
        if (desc === '（线上）咨询记录' || desc === '(线上)咨询记录' || desc === '线上咨询记录') return '咨询记录';
        return desc;
    };

    // V1 createDialogHTML 已移除，统一使用文件末尾的 V2 版本

    /**
     * 初始化对话框样式
     */
    // V1 injectStyles 已移除，统一使用文件末尾的 V2 版本



    /**
     * 关闭对话框
     * @param {boolean} force - 是否强制关闭（用于导出完成后）
     */
    function close(force = false) {
        // 如果正在导出且未强制关闭，则阻止关闭
        if (state.isExporting && !force) {
            return;
        }

        if (modalOverlay) modalOverlay.style.display = 'none';
        if (dialogElement) dialogElement.style.display = 'none';
        document.body.style.overflow = '';
        state.isOpen = false;
        state.isExporting = false;
        resetState();
    }

    /**
     * 初始化对话框
     */
    function init() {
        // 防止重复创建：先移除已存在的 DOM
        const existing = document.getElementById('exportDialogOverlay');
        if (existing) {
            existing.remove();
            dialogElement = null; // 重置引用
        }

        if (dialogElement) return; // double check

        // 注入样式
        injectStyles();

        // 创建 HTML
        const html = createDialogHTML();
        const tempDiv = document.createElement('div');
        window.SecurityUtils.safeSetHTML(tempDiv, html);
        const element = tempDiv.firstElementChild;
        document.body.appendChild(element);

        modalOverlay = document.getElementById('exportDialogOverlay');
        dialogElement = document.getElementById('exportDialog');

        // 绑定事件
        bindEvents();
    }

    /**
     * 绑定事件处理
     */
    function bindEvents() {
        // 关闭按钮 (Header & Footer)
        document.querySelectorAll('.export-dialog-close, #exportDialogCancelBtn').forEach(btn => {
            btn.addEventListener('click', close);
        });

        // 侧边栏类型选择
        document.querySelectorAll('.export-type-item').forEach(item => {
            item.addEventListener('click', () => {
                const typeId = item.getAttribute('data-type');
                selectExportType(typeId);
            });
        });

        // 快速日期选择
        document.querySelectorAll('.export-preset-btn').forEach(btn => {
            btn.addEventListener('click', function () {
                const preset = this.getAttribute('data-preset');
                setQuickSelectDate(preset);
            });
        });

        // 日期输入变化
        const startInput = document.getElementById('exportStartDate');
        const endInput = document.getElementById('exportEndDate');
        if (startInput) startInput.addEventListener('change', () => { validateForm(); refreshStudentListByDate(); });
        if (endInput) endInput.addEventListener('change', () => { validateForm(); refreshStudentListByDate(); });

        // 导出按钮
        const exportBtn = document.getElementById('exportBtn');
        if (exportBtn) {
            exportBtn.addEventListener('click', performExport);
        }

        // 点击背景关闭
        modalOverlay.addEventListener('click', (e) => {
            if (e.target === modalOverlay) {
                close();
            }
        });

        // 复制按钮事件 (已移除)
    }

    /**
     * 选择导出类型
     */
    function selectExportType(typeId) {
        // 防御性检查
        const config = EXPORT_TYPE_CONFIG[typeId];
        if (!config) {
            return;
        }
        // 调用方锁定类型后，非白名单类型不可选（入口隔离：统计管理 / 班主任管理）
        if (state.allowedTypes && !state.allowedTypes.includes(typeId)) {
            return;
        }

        state.selectedType = typeId;

        // 学生下拉的可选范围随导出类型变化（班主任 = 绑定学生，教师 = 自己授课过的学生），
        // 切换类型时必须重新拉取，否则会沿用上一个类型的名单。
        if (state.studentListScope && state.studentListScope !== studentScopeOf(typeId)) {
            state.studentsLoaded = false;
        }

        // 1. 更新侧边栏状态
        document.querySelectorAll('.export-type-item').forEach(item => {
            const isActive = item.getAttribute('data-type') === typeId;
            item.classList.toggle('active', isActive);
        });

        // 2. 更新头部信息
        const titleEl = document.getElementById('exportMainTitle');
        const descEl = document.getElementById('exportMainDesc');
        if (titleEl) titleEl.textContent = config.label;
        if (descEl) descEl.textContent = config.description;

        // 3. 显示配置容器
        const configContainer = document.getElementById('exportConfigContainer');
        if (configContainer) configContainer.style.display = 'block';

        // 4. 显示/隐藏日期范围
        const dateSection = document.getElementById('dateRangeSection');
        if (dateSection) {
            dateSection.style.display = config.requiresDateRange ? 'block' : 'none';
        }

        // 5. 显示/隐藏筛选区域（老师授课记录时显示学生+教师筛选）
        const filterSection = document.getElementById('exportFilterSection');
        const studentFilter = document.getElementById('exportStudentFilter');
        const teacherFilter = document.getElementById('exportTeacherFilter');
        const userType = getCurrentUser().userType || 'admin';
        const showFilters = (typeId === EXPORT_TYPES.TEACHER_SCHEDULE || typeId === EXPORT_TYPES.TEACHER_HOMEROOM || typeId === EXPORT_TYPES.STUDENT_SCHEDULE || typeId === EXPORT_TYPES.SCHEDULE_DATA);
        // 教师筛选：本人授课记录固定导出本人，教师端筛别人没有意义；
        // 学生端同样只能看自己的课。只有管理员与班主任（按授课教师二次筛选）需要。
        const showTeacherFilter = showFilters && (userType === 'admin' || typeId === EXPORT_TYPES.TEACHER_HOMEROOM);

        // 显示筛选区域容器
        if (filterSection) {
            filterSection.style.display = showFilters ? 'block' : 'none';
        }

        // 显示学生筛选
        if (studentFilter) {
            studentFilter.style.display = showFilters ? 'block' : 'none';
            if (showFilters && !state.studentsLoaded) {
                loadStudentList();
            }
        }

        // 显示教师筛选
        if (teacherFilter) {
            teacherFilter.style.display = showTeacherFilter ? 'block' : 'none';
            if (showTeacherFilter && !state.teachersLoaded) {
                loadTeacherList();
            }
        }

        // 如果需要日期范围且未设置，默认选中本月
        if (config.requiresDateRange && (!state.startDate || !state.endDate)) {
            setQuickSelectDate('last-month');
        } else {
            validateForm();
        }
    }

    /**
     * 应用日期预设
     */
    function setQuickSelectDate(preset) {
        const today = new Date();
        const year = today.getFullYear();
        let start, end;

        // 辅助格式化
        const formatDate = (d) => {
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        };

        const getWeekRange = (date, offset = 0) => {
            const currentDay = date.getDay(); // 0-6 (Sun-Sat)
            const diffToMon = currentDay === 0 ? 6 : currentDay - 1;
            const mon = new Date(date);
            mon.setDate(date.getDate() - diffToMon + (offset * 7));
            const sun = new Date(mon);
            sun.setDate(mon.getDate() + 6);
            return [mon, sun];
        };

        switch (preset) {
            case 'week': {
                // 本周
                const [mon, sun] = getWeekRange(today, 0);
                start = formatDate(mon);
                end = formatDate(sun);
                break;
            }
            case 'last-week': {
                // 上周
                const [mon, sun] = getWeekRange(today, -1);
                start = formatDate(mon);
                end = formatDate(sun);
                break;
            }
            case 'month': {
                // 本月
                const firstDay = new Date(year, today.getMonth(), 1);
                const lastDay = new Date(year, today.getMonth() + 1, 0);
                start = formatDate(firstDay);
                end = formatDate(lastDay);
                break;
            }
            case 'last-month': {
                // 上月
                const firstDay = new Date(year, today.getMonth() - 1, 1);
                const lastDay = new Date(year, today.getMonth(), 0);
                start = formatDate(firstDay);
                end = formatDate(lastDay);
                break;
            }
            case 'quarter': {
                // 本季度
                const currMonth = today.getMonth();
                const startMonth = Math.floor(currMonth / 3) * 3;
                const firstDay = new Date(year, startMonth, 1);
                const lastDay = new Date(year, startMonth + 3, 0);
                start = formatDate(firstDay);
                end = formatDate(lastDay);
                break;
            }
            case 'last-quarter': {
                // 上季度
                const currMonth = today.getMonth();
                const startMonth = Math.floor(currMonth / 3) * 3 - 3; // Move back 3 months
                const firstDay = new Date(year, startMonth, 1);
                // end date is last day of the quarter (startMonth + 3)
                // Note: new Date(year, month, 0) gives last day of previous month, so we want startMonth + 3
                const lastDay = new Date(year, startMonth + 3, 0);
                start = formatDate(firstDay);
                end = formatDate(lastDay);
                break;
            }
            default:
                break;
        }

        const sInput = document.getElementById('exportStartDate');
        const eInput = document.getElementById('exportEndDate');
        if (sInput && start) sInput.value = start;
        if (eInput && end) eInput.value = end;

        // 更新按钮状态
        document.querySelectorAll('.export-preset-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-preset') === preset);
        });

        validateForm();
        refreshStudentListByDate();
    }

    /**
     * 判断某导出类型下学生下拉应使用的取数范围
     * @param {string} typeId - 导出类型
     * @returns {'homeroom'|'teaching'} homeroom = 班主任绑定学生；teaching = 本人授课过的学生
     */
    function studentScopeOf(typeId) {
        return typeId === EXPORT_TYPES.TEACHER_HOMEROOM ? 'homeroom' : 'teaching';
    }

    /**
     * 日期变化后刷新学生列表（仅教师端）
     */
    function refreshStudentListByDate() {
        const currentUser = getCurrentUser();
        if (currentUser.userType !== 'teacher') return;
        // 重置加载标记，下次打开筛选区或手动触发时重新加载
        state.studentsLoaded = false;
        loadStudentList();
    }

    /**
     * 加载学生列表
     */
    async function loadStudentList() {
        const studentSelect = document.getElementById('exportStudentSelect');
        if (!studentSelect) return;

        // 优先检查本地缓存
        let cachedData = null;
        try {
            const raw = localStorage.getItem('cached_students_full');
            if (raw) cachedData = JSON.parse(raw);
        } catch (e) {
        }

        const renderList = (list) => {
            let html = '';
            // 需求：如果只有一个学生关联，则不显示全部学生。
            if (list.length > 1) {
                html += '<option value="">全部学生</option>';
            }

            // Sort by name for better UX
            list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
            list.forEach(s => {
                const name = s.name || s.username || '未知';
                const safeName = String(name).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
                html += `<option value="${s.id}">${safeName}</option>`;
            });
            window.SecurityUtils.safeSetHTML(studentSelect, html);
        };

        // 需求：如果是教师/班主任，应实时获取其关联的学生列表，而不应使用管理员缓存的全体学生
        const currentUser = getCurrentUser();
        const userType = currentUser.userType || 'admin';

        if (userType === 'admin' && cachedData && Array.isArray(cachedData) && cachedData.length > 0) {
            // 管理员可以使用全体学生缓存
            renderList(cachedData);
            studentSelect.disabled = false;
            state.studentsLoaded = true;
            state.studentListScope = studentScopeOf(state.selectedType);
        } else {
            // 班主任或无缓存时，显示 Loading 并从接口获取
            window.SecurityUtils.safeSetHTML(studentSelect, '<option value="">加载中...</option>');
            studentSelect.disabled = true;
        }

        // 无论有无缓存，如果当前尚未标记为 'fresh' (或者我们决定每次打开都静默刷新)，都可以尝试 Fetch。
        // 但为了避免 UI 跳变和 "加载不出" 的问题，如果有了缓存，我们在本次会话中就不必频繁 Fetch，除非显式触发刷新。
        // 根据用户描述："用户进入系统读取的时候...保存到本地缓存"，我们可以在 Dialog Init 或者 Admin Init 加载一次。
        // 这里作为 fallback：如果没有缓存，或者缓存数据为空，强制 Fetch。如果有缓存，我们可以信任缓存（由 Admin 模块负责更新）。

        // 对于班主任，必须强制 Fetch 以获取最新的关联学生映射
        if (userType === 'teacher' || !cachedData || cachedData.length === 0) {
            const seq = ++studentListRequestSeq;
            try {
                const scope = studentScopeOf(state.selectedType);
                let apiPath = userType === 'teacher' ? '/teacher/associated-students' : '/admin/users/student';

                // 教师端：传入日期参数以查询有排课记录的学生
                if (userType === 'teacher') {
                    const params = [];
                    const sInput = document.getElementById('exportStartDate');
                    const eInput = document.getElementById('exportEndDate');
                    if (sInput?.value && eInput?.value) {
                        params.push(`startDate=${sInput.value}`, `endDate=${eInput.value}`);
                    }
                    // 班主任导出：名单取其绑定学生（不限授课教师），否则会漏掉别的老师给该学生排的课
                    if (scope === 'homeroom') {
                        params.push('scope=homeroom');
                    }
                    if (params.length) apiPath += `?${params.join('&')}`;
                }

                const response = await window.apiUtils.get(apiPath);
                if (seq !== studentListRequestSeq) return; // 已有更新的请求发出，丢弃本次结果
                if (!Array.isArray(response)) {
                    throw new Error('学生列表响应格式无效');
                }
                const students = response;

                // 仅管理员的全体学生结果可入缓存；教师端名单是按角色/范围收敛的，不能污染共享缓存
                if (userType === 'admin') {
                    localStorage.setItem('cached_students_full', JSON.stringify(students));
                }

                // 渲染
                renderList(students);
                studentSelect.disabled = false;
                state.studentsLoaded = true;
                state.studentListScope = scope;
            } catch (e) {
                // 如果没有缓存且加载失败
                if (seq === studentListRequestSeq && !cachedData) {
                    window.SecurityUtils.safeSetHTML(studentSelect, '<option value="">加载失败</option>');
                    studentSelect.disabled = false;
                }
            }
        }
    }

    /**
     * 加载教师列表
     */
    async function loadTeacherList() {
        const teacherSelect = document.getElementById('exportTeacherSelect');
        if (!teacherSelect) return;

        // 优先检查本地缓存
        let cachedData = null;
        try {
            const raw = localStorage.getItem('cached_teachers_full');
            if (raw) cachedData = JSON.parse(raw);
        } catch (e) {
        }

        const renderList = (list) => {
            let html = '<option value="">全部教师</option>';
            const activeTeachers = list.filter(t => Number(t.status) !== -1);
            activeTeachers.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
            activeTeachers.forEach(t => {
                const name = t.name || t.username || '未知';
                const safeName = String(name).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
                html += `<option value="${t.id}">${safeName}</option>`;
            });
            window.SecurityUtils.safeSetHTML(teacherSelect, html);
        };

        if (cachedData && Array.isArray(cachedData) && cachedData.length > 0) {
            renderList(cachedData);
            teacherSelect.disabled = false;
            state.teachersLoaded = true;
        } else {
            window.SecurityUtils.safeSetHTML(teacherSelect, '<option value="">加载中...</option>');
            teacherSelect.disabled = true;
        }

        if (!cachedData || cachedData.length === 0) {
            try {
                const currentUser = getCurrentUser();
                const userType = currentUser.userType || 'admin';
                const apiPath = userType === 'teacher' ? '/teacher/all-teachers' : '/admin/users/teacher';

                const teachers = await window.apiUtils.get(apiPath);
                if (!Array.isArray(teachers)) {
                    throw new Error('教师列表响应格式无效');
                }

                // 更新缓存
                localStorage.setItem('cached_teachers_full', JSON.stringify(teachers));

                renderList(teachers);
                teacherSelect.disabled = false;
                state.teachersLoaded = true;
            } catch (e) {
                if (!cachedData) {
                    window.SecurityUtils.safeSetHTML(teacherSelect, '<option value="">加载失败</option>');
                    teacherSelect.disabled = false;
                }
            }
        }
    }


    /**
     * 验证表单并更新按钮状态
     */
    function validateForm() {
        const exportBtn = document.getElementById('exportBtn');
        const msgSpan = document.getElementById('exportDateValidationMsg');
        if (!state.selectedType) {
            if (exportBtn) exportBtn.disabled = true;
            return;
        }

        const config = EXPORT_TYPE_CONFIG[state.selectedType];
        let isValid = true;
        let message = '';

        if (config.requiresDateRange) {
            const sVal = document.getElementById('exportStartDate')?.value;
            const eVal = document.getElementById('exportEndDate')?.value;

            if (!sVal || !eVal) {
                isValid = false;
            } else {
                const sDate = new Date(sVal);
                const eDate = new Date(eVal);

                if (sDate > eDate) {
                    isValid = false;
                    message = '开始日期不能晚于结束日期';
                } else if ((eDate - sDate) / (1000 * 3600 * 24) > 365) {
                    isValid = false;
                    message = '时间跨度不能超过一年';
                }

                if (isValid) {
                    state.startDate = sDate;
                    state.endDate = eDate;
                }
            }
        }

        if (msgSpan) {
            msgSpan.textContent = message;
            msgSpan.style.display = message ? 'block' : 'none';
            msgSpan.className = 'validation-msg error'; // Ensure style
        }

        if (exportBtn) exportBtn.disabled = !isValid;

        // 复制按钮状态更新 (已移除)
    }

    // performCopy 已被移除

    /**
     * 执行导出
     */
    async function performExport() {


        if (state.isExporting) {
            return;
        }
        state.isExporting = true;

        // 显式显示加载遮罩层
        const overlay = document.getElementById('exportLoadingOverlay');
        if (overlay) overlay.style.display = 'flex';

        const typeConfig = EXPORT_TYPE_CONFIG[state.selectedType];
        const format = state.selectedFormat;

        if (!typeConfig) {
            state.isExporting = false;
            return;
        }

        try {
            // 立即更新按钮状态
            const exportBtn = document.getElementById('exportBtn');
            const originalBtnText = exportBtn ? exportBtn.innerHTML : '导出 Excel';
            if (exportBtn) {
                exportBtn.disabled = true;
                window.SecurityUtils.safeSetHTML(exportBtn, '<i class="fas fa-spinner fa-spin"></i> 导出 Excel···');
            }

            // 更新 UI
            updateProgress(5, '验证参数...');
            // 减少模拟过渡动画时间，提升响应感
            await new Promise(r => setTimeout(r, 300));

            // 确保类型数据已加载
            if (window.ScheduleTypesStore) {
                await window.ScheduleTypesStore.init();
            }

            updateProgress(20, '正在加载数据...');
            await new Promise(r => setTimeout(r, 300));

            // 调用统一导出 API
            const currentUser = getCurrentUser();
            const userType = currentUser.userType || 'admin';
            const isInfoType = (state.selectedType === 'teacher_info' || state.selectedType === 'student_info');

            const endpoint = isInfoType ? '/export/info' : '/export/schedule';
            let requestBody;

            if (isInfoType) {
                requestBody = {
                    type: state.selectedType,
                    format
                };
            } else {
                requestBody = {
                    startDate: undefined,
                    endDate: undefined,
                    exportType: state.selectedType === 'schedule_data' ? 'teacher_schedule' : state.selectedType
                };

                const studentSelect = document.getElementById('exportStudentSelect');
                if (studentSelect && studentSelect.value) {
                    requestBody.studentId = studentSelect.value;
                }

                const teacherSelect = document.getElementById('exportTeacherSelect');
                if (teacherSelect && teacherSelect.value) {
                    requestBody.teacherId = teacherSelect.value;
                    state.teacherName = teacherSelect.options[teacherSelect.selectedIndex].text;
                } else {
                    state.teacherName = '全部老师';
                }

                if (typeConfig.requiresDateRange) {
                    if (!state.startDate || !state.endDate) {
                        throw new Error('需要有效的导出日期范围');
                    }
                    const formatDateLocal = (d) => {
                        const year = d.getFullYear();
                        const month = String(d.getMonth() + 1).padStart(2, '0');
                        const day = String(d.getDate()).padStart(2, '0');
                        return `${year}-${month}-${day}`;
                    };
                    requestBody.startDate = formatDateLocal(state.startDate);
                    requestBody.endDate = formatDateLocal(state.endDate);
                }
            }

            const download = await window.apiUtils.requestDownload(endpoint, {
                method: 'POST',
                body: requestBody,
                suppressErrorToast: true
            });

            updateProgress(60, '正在生成文件...');
            const blob = download.blob;
            const filename = download.filename || `数据导出_${Date.now()}.xlsx`;

            // 下载文件
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.URL.revokeObjectURL(url);

            updateProgress(100, `文件生成完成，正在下载...`);
            state.isExporting = false;
            setTimeout(() => {
                showToast(`导出成功`, 'success');
                setTimeout(() => close(true), 400);
            }, 300);




        } catch (error) {
            console.error('Export error:', error);
            updateProgress(0, '导出失败');

            // 显示错误提示并提供重试按钮
            const progressMsg = document.getElementById('exportProgressMsg');
            if (progressMsg) {
                const errorMsg = error.message === '没有可导出的数据' ? '所选范围内无数据' : (error.message || '未知错误');
                // 使用 textContent 防止 XSS
                const wrapper = document.createElement('div');
                const span = document.createElement('span');
                span.style.color = '#ef4444';
                span.textContent = `导出失败: ${errorMsg}`;
                const retryBtn = document.createElement('button');
                retryBtn.textContent = '重试';
                retryBtn.style.cssText = 'margin-left: 12px; padding: 4px 12px; background: #10b981; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: var(--fs-300);';
                retryBtn.onclick = () => window.ExportDialog.retryExport();
                wrapper.appendChild(span);
                wrapper.appendChild(retryBtn);
                progressMsg.innerHTML = '';
                progressMsg.appendChild(wrapper);
            }
            showToast(`导出失败: ${error.message}`, 'error');

            state.isExporting = false;
            // 恢复按钮状态
            const exportBtn = document.getElementById('exportBtn');
            if (exportBtn) {
                exportBtn.disabled = false;
                const btnHtml = '<span class="material-icons-round">download</span> 导出 Excel';
                window.SecurityUtils.safeSetHTML(exportBtn, btnHtml);
            }
        }
    }


    /**
     * 重试导出
     */
    function retryExport() {
        state.isExporting = false;
        performExport();
    }

    /**
     * 更新导出进度
     */
    function updateProgress(percent, message) {
        const fill = document.getElementById('exportProgressFill');
        const percentSpan = document.getElementById('exportProgressPercent');
        const msgSpan = document.getElementById('exportProgressMsg');

        if (fill) fill.style.width = percent + '%';
        if (percentSpan) percentSpan.textContent = percent + '%';
        if (msgSpan) msgSpan.textContent = message;
    }



    /**
     * 显示提示信息（委托到统一 Toast 组件，带安全防护）
     */
    function showToast(message, type = 'info') {
        if (window.Toast && typeof window.Toast.show === 'function') {
            window.Toast.show(message, { type });
        } else {
            setTimeout(() => {
                if (window.Toast) window.Toast.show(message, { type });
            }, 200);
        }
    }

    /**
     * 重置状态
     * @param {Object} options - 初始化选项 { startDate, endDate, type, allowedTypes, exportContext }
     */
    function resetState(options = {}) {
        state.selectedType = null;
        state.selectedFormat = EXPORT_FORMATS.EXCEL;
        state.isExporting = false;
        state.studentsLoaded = false;
        state.teachersLoaded = false;
        state.studentListScope = null;

        // 使用传入的日期或默认为空
        state.startDate = options.startDate || null;
        state.endDate = options.endDate || null;
        state.exportContext = options.exportContext || null;
        // 调用方指定的默认导出类型（仅接受已注册类型，避免脏值影响选择器）
        state.presetType = (options.type && EXPORT_TYPE_CONFIG[options.type]) ? options.type : null;
        // 调用方锁定的可选类型：过滤掉未注册的类型；为空则视为不锁定
        const allowedTypes = Array.isArray(options.allowedTypes)
            ? options.allowedTypes.filter(typeId => EXPORT_TYPE_CONFIG[typeId])
            : null;
        state.allowedTypes = allowedTypes && allowedTypes.length ? allowedTypes : null;

        // 如果 DOM 已存在，立即更新日期输入框
        const startInput = document.getElementById('exportStartDate');
        const endInput = document.getElementById('exportEndDate');
        if (startInput) startInput.value = state.startDate || '';
        if (endInput) endInput.value = state.endDate || '';

        // 重置进度和 Loading 状态
        const progressFill = document.getElementById('exportProgressFill');
        if (progressFill) progressFill.style.width = '0%';

        const progressMsg = document.getElementById('exportProgressMsg');
        if (progressMsg) {
            progressMsg.textContent = '准备就绪';
            progressMsg.style.color = '#64748b';
            // remove any error html
            window.SecurityUtils.safeSetHTML(progressMsg, '准备就绪');
        }

        const overlay = document.getElementById('exportLoadingOverlay');
        if (overlay) overlay.style.display = 'none';
    }

    /**
     * 按调用方锁定的类型过滤侧边栏
     * @description 锁定后只保留白名单内的类型；只剩一项时隐藏整条侧栏，
     *              对话框标题/描述仍由 selectExportType 渲染，用户无法再切换类型。
     */
    function applyTypeLock() {
        const container = document.getElementById('exportDialog');
        const items = Array.from(document.querySelectorAll('.export-type-item'));
        if (!container || items.length === 0) return;

        const allowed = state.allowedTypes;
        let visibleCount = 0;
        items.forEach(item => {
            const visible = !allowed || allowed.includes(item.getAttribute('data-type'));
            item.style.display = visible ? '' : 'none';
            if (visible) visibleCount++;
        });

        // 白名单与该角色的可见类型没有交集：退化为不锁定，避免出现空白对话框
        if (allowed && visibleCount === 0) {
            state.allowedTypes = null;
            items.forEach(item => { item.style.display = ''; });
            visibleCount = items.length;
        }

        container.classList.toggle('is-locked', visibleCount === 1);
    }

    /**
     * 显示对话框
     * @param {Object} options - 配置项 { startDate, endDate, type, allowedTypes, exportContext }
     *                           type：调用方希望默认选中的导出类型（如班主任页面传 teacher_homeroom），
     *                           缺省时按角色回退到各端默认类型
     *                           allowedTypes：锁定该入口可选的类型（入口隔离用；缺省不限制）
     */
    function show(options) {
        init();
        // 确保 DOM 初始化后再重置状态，并传入选项
        resetState(options);
        // 侧栏可见项必须跟随本次 open 的锁定范围（DOM 会复用/重建，不能只在 createDialogHTML 里过滤）
        applyTypeLock();

        const currentUser = getCurrentUser();
        const roleDefaultType = currentUser.userType === 'teacher'
            ? EXPORT_TYPES.TEACHER_SCHEDULE      // 教师默认自身授课记录
            : currentUser.userType === 'student'
                ? EXPORT_TYPES.STUDENT_SCHEDULE  // 学生默认排课数据
                : EXPORT_TYPES.SCHEDULE_DATA;    // 管理员默认排课数据

        setTimeout(() => {
            // 锁定时只能是被允许的类型；否则优先使用调用方指定的类型，不可见时回退角色默认类型
            const allowed = state.allowedTypes;
            const preferredType = allowed
                ? (allowed.includes(state.presetType) ? state.presetType : allowed[0])
                : state.presetType;
            const el = (preferredType && document.querySelector(`.export-type-item[data-type="${preferredType}"]`))
                || document.querySelector(`.export-type-item[data-type="${roleDefaultType}"]`)
                || document.querySelector('.export-type-item');
            if (el) el.click();
        }, 50);

        if (dialogElement) dialogElement.style.display = 'flex';
        if (modalOverlay) modalOverlay.style.display = 'flex';
        document.body.style.overflow = 'hidden';
        state.isOpen = true;
    }

    /**
     * 初始化对话框 HTML 结构 - Split View Layout
     */
    function createDialogHTML() {
        // 根据角色过滤导出类型
        const currentUser = getCurrentUser();
        const userType = currentUser.userType || 'admin';

        let filteredTypes = Object.entries(EXPORT_TYPE_CONFIG);
        if (userType === 'teacher') {
            // 教师可见：自身授课记录 + 班主任学生入户记录
            filteredTypes = filteredTypes.filter(([id]) =>
                id === EXPORT_TYPES.TEACHER_SCHEDULE || id === EXPORT_TYPES.TEACHER_HOMEROOM);
        } else if (userType === 'student') {
            filteredTypes = filteredTypes.filter(([id]) => id === EXPORT_TYPES.STUDENT_SCHEDULE);
        } else {
            // 管理端：信息类导出 + 合并后的排课数据；隐藏供教师/学生路由用的 schedule 别名项
            filteredTypes = filteredTypes.filter(([id]) =>
                id !== EXPORT_TYPES.TEACHER_SCHEDULE && id !== EXPORT_TYPES.TEACHER_HOMEROOM && id !== EXPORT_TYPES.STUDENT_SCHEDULE);
        }

        const html = `
            <div id="exportDialogOverlay" class="export-dialog-overlay" style="display: none;">
                <div id="exportDialog" class="export-dialog-container">
                    
                    <!-- 侧边栏：类型选择 -->
                    <div class="export-sidebar">
                        <div class="export-sidebar-header">
                            <h3>导出类型</h3>
                        </div>
                        <div class="export-type-list">
                            ${filteredTypes.map(([typeId, config]) => `
                                <div class="export-type-item" data-type="${typeId}">
                                    <span class="material-icons-round export-type-icon">${config.icon}</span>
                                    <div class="export-type-text">
                                        <span class="export-type-label">${config.label}</span>
                                    </div>
                                    <span class="material-icons-round check-icon">check</span>
                                </div>
                            `).join('')}
                        </div>
                    </div>

                    <!-- 主内容区：配置与操作 -->
                    <div class="export-main">
                        <div class="export-header">
                            <div class="export-title-group">
                                <h2 id="exportMainTitle">请选择导出类型</h2>
                                <p id="exportMainDesc">选择左侧类型以配置导出选项</p>
                            </div>
                            <button class="export-dialog-close" aria-label="关闭">
                                <span class="material-icons-round">close</span>
                            </button>
                        </div>

                        <div class="export-body">
                            <!-- 配置表单容器 -->
                            <div id="exportConfigContainer" class="export-config-container" style="display:none;">
                                
                                <!-- 日期范围 -->
                                <div class="config-section" id="dateRangeSection">
                                    <label class="section-label">时间范围</label>
                                    <div class="date-input-group">
                                        <div class="input-wrapper">
                                            <label>开始日期</label>
                                            <input type="date" id="exportStartDate">
                                        </div>
                                        <div class="input-wrapper">
                                            <label>结束日期</label>
                                            <input type="date" id="exportEndDate">
                                        </div>
                                    </div>
                                    
                                    <!-- 快速选择胶囊按钮 -->
                                    <div class="quick-select-group">
                                        <button type="button" class="export-preset-btn" data-preset="week">本周</button>
                                        <button type="button" class="export-preset-btn" data-preset="month">本月</button>
                                        <button type="button" class="export-preset-btn" data-preset="quarter">本季度</button>
                                        <button type="button" class="export-preset-btn" data-preset="last-week">上周</button>
                                        <button type="button" class="export-preset-btn active" data-preset="last-month">上月</button>
                                        <button type="button" class="export-preset-btn" data-preset="last-quarter">上季度</button>
                                    </div>
                                    <div class="validation-msg" id="exportDateValidationMsg" style="display:none"></div>
                                </div>

                                <!-- 学生/教师筛选 (并列布局) -->
                                <div class="config-section filter-row" id="exportFilterSection" style="display: none;">
                                    <label class="section-label">筛选条件</label>
                                    <div class="filter-select-group" style="display: flex; gap: 16px;">
                                        <!-- 学生筛选 -->
                                        <div class="filter-item" id="exportStudentFilter" style="flex: 1; display: none;">
                                            <label class="filter-label" style="font-size: var(--fs-300); color: #64748b; margin-bottom: 6px; display: block;">筛选学生</label>
                                            <select id="exportStudentSelect" class="student-select" style="width: 100%;">
                                                <option value="">全部学生</option>
                                                <option value="loading" disabled>加载中...</option>
                                            </select>
                                        </div>
                                        <!-- 教师筛选 -->
                                        <div class="filter-item" id="exportTeacherFilter" style="flex: 1; display: none;">
                                            <label class="filter-label" style="font-size: var(--fs-300); color: #64748b; margin-bottom: 6px; display: block;">筛选教师</label>
                                            <select id="exportTeacherSelect" class="teacher-select" style="width: 100%;">
                                                <option value="">全部教师</option>
                                                <option value="loading" disabled>加载中...</option>
                                            </select>
                                        </div>
                                    </div>
                                    <p class="section-hint">选择特定人员以导出相关记录</p>
                                </div>

                            </div>
                            
                            <!-- 导出进度遮罩 (覆盖在主内容区) -->
                            <div id="exportLoadingOverlay" class="export-loading-overlay" style="display: none;">
                                <div class="loading-content">
                                    <div class="spinner-box">
                                        <div class="export-spinner"></div>
                                    </div>
                                    <h3>正在导出...</h3>
                                    <p id="exportProgressMsg">准备数据中</p>
                                    <div class="progress-bar-bg">
                                        <div id="exportProgressFill" class="progress-bar-fill" style="width: 0%"></div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- 底部操作栏 -->
                        <div class="export-footer">
                            <button id="exportDialogCancelBtn" class="btn-cancel">取消</button>

                            <button id="exportBtn" class="btn-export" disabled>
                                <span class="material-icons-round">download</span>
                                导出 Excel
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        return html;
    }

    /**
     * 初始化对话框样式 - Split View Clean UI
     */
    function injectStyles() {
        const existingStyle = document.getElementById('exportDialogStyles');
        if (existingStyle) existingStyle.remove();

        const style = document.createElement('style');
        style.id = 'exportDialogStyles';
        style.textContent = `
            /* ========== 布局容器 ========== */
            .export-dialog-overlay {
                position: fixed; top: 0; left: 0; width: 100%; height: 100%;
                background: rgba(15, 23, 42, 0.5);
                backdrop-filter: blur(var(--overlay-blur, 4px));
                -webkit-backdrop-filter: blur(var(--overlay-blur, 4px));
                z-index: 100001;
                display: flex; align-items: center; justify-content: center;
                animation: fadeIn 0.2s ease;
            }

            .export-dialog-container {
                background: #fff;
                width: min(800px, 94vw);
                height: min(520px, 86dvh);
                border-radius: 16px;
                box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
                display: flex;
                overflow: hidden;
                animation: scaleIn 0.3s cubic-bezier(0.16, 1, 0.3, 1);
                font-family: 'Inter', system-ui, sans-serif;
            }

            /* 窄屏：侧栏折叠为顶部横向 tab，避免 260px 侧栏挤掉主内容 */
            @media (max-width: 768px) {
                .export-dialog-container {
                    flex-direction: column;
                    width: calc(100vw - 24px);
                    height: min(520px, 86dvh);
                }
                .export-sidebar {
                    width: 100%;
                    flex-direction: row;
                    align-items: center;
                    overflow-x: auto;
                    padding: 10px 12px;
                    border-right: none;
                    border-bottom: 1px solid #e2e8f0;
                }
                .export-sidebar-header h3 { margin: 0 12px 0 0; white-space: nowrap; }
                .export-type-list {
                    flex-direction: row;
                    flex-wrap: nowrap;
                }
                .export-type-item { padding: 8px 12px; white-space: nowrap; flex-shrink: 0; }
                .export-type-item .export-type-label { font-size: 14px; }
                .export-body { padding: 12px; }
                .export-footer { padding: 12px; flex-wrap: wrap; gap: 8px; }
            }

            /* 入口锁定单一导出类型时，隐藏类型侧栏，主内容区占满 */
            .export-dialog-container.is-locked .export-sidebar {
                display: none;
            }

            /* ========== 左侧侧边栏 ========== */
            .export-sidebar {
                width: 260px;
                background: #f8fafc;
                border-right: 1px solid #e2e8f0;
                display: flex;
                flex-direction: column;
                padding: 24px 16px;
                flex-shrink: 0;
            }

            .export-sidebar-header h3 {
                margin: 0 0 16px 8px;
                font-size: var(--fs-300);
                font-weight: 700;
                text-transform: uppercase;
                color: #94a3b8;
                letter-spacing: 0.05em;
            }

            .export-type-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            .export-type-item {
                display: flex;
                align-items: center;
                gap: 12px;
                padding: 12px 16px;
                border-radius: 8px;
                cursor: pointer;
                transition: all 0.2s ease;
                color: #475569;
                border: 1px solid transparent;
            }

            .export-type-item:hover {
                background: #fff;
                color: #1e293b;
                box-shadow: 0 1px 3px rgba(0,0,0,0.05);
            }

            .export-type-item.active {
                background: #fff;
                color: #059669;
                box-shadow: 0 1px 3px rgba(0,0,0,0.08), 0 4px 6px -1px rgba(0,0,0,0.02);
                border-color: #e2e8f0;
            }

            .export-type-item .export-type-icon { font-size: 20px; }
            .export-type-item .check-icon {
                font-size: 16px;
                margin-left: auto;
                opacity: 0;
                transform: scale(0.5);
                transition: all 0.2s;
            }
            .export-type-item.active .check-icon { opacity: 1; transform: scale(1); }

            .export-type-label { font-size: 16px; font-weight: 500; }

            /* ========== 右侧主内容区 ========== */
            .export-main {
                flex: 1;
                display: flex;
                flex-direction: column;
                background: #fff;
                position: relative;
            }

            .export-header {
                padding: 16px 24px;
                border-bottom: 1px solid #f1f5f9;
                display: flex;
                justify-content: space-between;
                align-items: flex-start;
            }

            .export-title-group h2 {
                margin: 0 0 2px 0;
                font-size: var(--fs-500);
                font-weight: 600;
                color: #0f172a;
            }

            .export-title-group p {
                margin: 0;
                font-size: var(--fs-300);
                color: #64748b;
            }

            .export-dialog-close {
                background: transparent; border: none; cursor: pointer;
                color: #94a3b8; padding: 4px; border-radius: 6px;
                transition: all 0.2s;
            }
            .export-dialog-close:hover { background: #f1f5f9; color: #475569; }

            .export-body {
                flex: 1;
                padding: 16px 24px;
                overflow-y: auto;
                position: relative;
            }

            /* ========== 配置表单 ========== */
            .config-section { margin-bottom: 14px; }

            .section-label {
                display: block;
                font-size: var(--fs-400);
                font-weight: 600;
                color: #334155;
                margin-bottom: 8px;
            }

            .date-input-group {
                display: flex;
                gap: 12px;
                margin-bottom: 10px;
            }

            .input-wrapper { flex: 1; }
            .input-wrapper label {
                display: block;
                font-size: var(--fs-300);
                color: #64748b;
                margin-bottom: 4px;
            }

            .input-wrapper input, .student-select, .teacher-select {
                width: 100%;
                padding: 7px 10px;
                font-size: var(--fs-300);
                border: 1px solid #cbd5e1;
                border-radius: 6px;
                color: #1e293b;
                background: #f8fafc;
                transition: all 0.2s;
                box-sizing: border-box;
            }

            .input-wrapper input:focus, .student-select:focus, .teacher-select:focus {
                background: #fff;
                border-color: #10b981;
                outline: none;
                box-shadow: 0 0 0 3px #d1fae5;
            }

            /* 快速选择 */
            .quick-select-group {
                display: flex;
                gap: 6px;
            }

            .export-preset-btn {
                padding: 4px 12px;
                font-size: var(--fs-300);
                border: 1px solid #e2e8f0;
                background: #fff;
                color: #475569;
                border-radius: 16px;
                cursor: pointer;
                transition: all 0.2s;
            }

            .export-preset-btn:hover { border-color: #cbd5e1; color: #1e293b; }
            .export-preset-btn.active {
                background: #ecfdf5;
                border-color: #10b981;
                color: #059669;
                font-weight: 500;
            }

            .section-hint {
                font-size: var(--fs-300);
                color: #94a3b8;
                margin: 4px 0 0 0;
            }

            /* 筛选项紧凑间距 */
            .filter-row .filter-label { margin-bottom: 4px !important; font-size: var(--fs-300) !important; }
            .filter-select-group { gap: 12px !important; }

            /* ========== 底部操作栏 ========== */
            .export-footer {
                padding: 12px 24px;
                border-top: 1px solid #f1f5f9;
                display: flex;
                justify-content: flex-end;
                gap: 10px;
                background: #fff;
            }

            .btn-cancel {
                padding: 7px 16px;
                border: 1px solid #e2e8f0;
                background: #fff;
                color: #64748b;
                border-radius: 6px;
                font-size: var(--fs-300);
                font-weight: 500;
                cursor: pointer;
                transition: all 0.2s;
            }
            .btn-cancel:hover { background: #f8fafc; color: #334155; border-color: #cbd5e1; }

            .btn-export {
                padding: 7px 18px;
                background: #059669;
                color: white;
                border: none;
                border-radius: 6px;
                font-size: var(--fs-300);
                font-weight: 500;
                cursor: pointer;
                display: flex;
                align-items: center;
                gap: 6px;
                transition: all 0.2s;
                box-shadow: 0 4px 6px -1px rgba(16, 185, 129, 0.3);
            }
            .btn-export:hover:not(:disabled) {
                background: #047857;
                transform: translateY(-1px);
                box-shadow: 0 6px 8px -1px rgba(16, 185, 129, 0.4);
            }
            .btn-export:disabled {
                background: #94a3b8;
                cursor: not-allowed;
                box-shadow: none;
                transform: none;
            }

            /* ========== Loading Overlay ========== */
            .export-loading-overlay {
                position: absolute;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(255,255,255,0.9);
                backdrop-filter: blur(2px);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 50;
                border-radius: 0 0 16px 0;
            }

            .loading-content { text-align: center; }
            .spinner-box { margin-bottom: 16px; }

            /* 统一加载视觉：尺寸/配色取自 global.css 的 --loading-* 令牌 */
            .export-spinner {
                width: var(--loading-spinner-size, 32px);
                height: var(--loading-spinner-size, 32px);
                border: var(--loading-spinner-border, 3px) solid var(--loading-track-color, rgba(46, 204, 113, 0.1));
                border-top-color: var(--loading-accent-color, #2ECC71);
                border-radius: 50%;
                animation: spin 1s linear infinite;
                margin: 0 auto;
            }

            .loading-content h3 {
                margin: 0 0 6px 0;
                color: #1e293b;
                font-size: var(--fs-300);
            }

            .loading-content p {
                margin: 0 0 12px 0;
                color: #64748b;
                font-size: var(--fs-300);
            }

            .progress-bar-bg {
                width: 200px;
                height: 5px;
                background: #f1f5f9;
                border-radius: 3px;
                overflow: hidden;
                margin: 0 auto;
            }

            .progress-bar-fill {
                height: 100%;
                background: #10b981;
                border-radius: 3px;
                transition: width 0.3s ease;
            }

            @keyframes spin { to { transform: rotate(360deg); } }
            @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes scaleIn { from { opacity: 0; transform: scale(0.95); } to { opacity: 1; transform: scale(1); } }
        `;
        document.head.appendChild(style);
    }

    /**
     * 公共 API
     */
    return {
        open: show,
        close,
        init,
        retryExport,
        isOpen: () => state.isOpen,
        /**
         * 应用日期预设，同步导出对话框的日期范围
         * @param {string} preset - 预设标识 (week, last-week, month, last-month, quarter, last-quarter)
         */
        applyPreset: (preset) => {
            try { init(); } catch (_) { }
            if (state.isOpen && preset) {
                setQuickSelectDate(preset);
            }
        }
    };

})(); // End IIFE

