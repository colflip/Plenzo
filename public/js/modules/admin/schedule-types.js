/**
 * 管理端课程类型管理
 * @description 加载 / 渲染课程类型表、新增与编辑弹窗、删除确认；每次写操作后同步
 *              ScheduleTypesStore 并广播 scheduleType:changed，供其他模块刷新缓存。
 */

import { showTableLoading, hideTableLoading } from './ui-helper.js';
import { renderTableErrorRow } from '../shared/error-ui.js';
import { escapeHtml } from '../../utils/html-escape.js';

function syncScheduleTypesStore(types, detail = {}) {
    const store = window.ScheduleTypesStore;
    if (store) {
        store.updateData(types);
        store.saveToCache();
    }
    window.eventBus?.emit(window.EVENTS?.SCHEDULE_TYPE_CHANGED || 'scheduleType:changed', {
        ...detail,
        types: Array.isArray(types) ? [...types] : []
    });
}

// Schedule Types Logic


// ==========================================
// 课程类型管理功能
// ==========================================

// 加载课程类型列表
export async function loadScheduleTypes() {
    const tbody = document.getElementById('scheduleTypesTableBody');
    const tableContainer = document.querySelector('#schedule-types-view .table-container');
    if (!tbody || !tableContainer) return;

    // 1. 先渲染表头（HTML中已有静态表头，此步骤确保DOM已准备好）
    const thead = tableContainer.querySelector('table thead');
    if (thead) {
        // 强制触发重绘，确保表头DOM已渲染
        void thead.offsetHeight;
    }

    // 2. 显示加载动画
    showTableLoading(tableContainer, '正在加载课程类型数据...');

    try {
        const result = await window.apiUtils.get('/admin/schedule-types');
        if (!Array.isArray(result)) {
            throw new Error('课程类型响应格式无效');
        }
        const types = result;
        syncScheduleTypesStore(types, { action: 'refresh' });
        renderScheduleTypesTable(types);
    } catch (error) {

        // 统一错误态（shared/error-ui.js）
        renderTableErrorRow(tbody, {
            colspan: 3,
            error,
            title: '课程类型加载失败',
            detail: null,
            onRetry: () => loadScheduleTypes(),
            retryText: '重试'
        });
    } finally {
        // 隐藏加载动画
        hideTableLoading(tableContainer);
    }
}


// 渲染课程类型表格
export function renderScheduleTypesTable(types) {
    const tbody = document.getElementById('scheduleTypesTableBody');
    if (!tbody) return;

    window.SecurityUtils.safeSetHTML(tbody, '');

    if (types.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="text-align:center; padding: 20px; color: #666;">暂无数据</td></tr>';
        return;
    }

    types.forEach(type => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${escapeHtml(type.name)}</td>
            <td>${escapeHtml(type.description || '-')}</td>
            <td>
                <button class="edit-type-btn" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name)}" data-description="${escapeHtml(type.description || '')}" title="编辑" style="background:none;border:none;color:#2ECC71;cursor:pointer;margin-right:8px;">
                    <span class="material-icons-round" style="font-size:18px;">edit</span>
                </button>
                <button class="delete-type-btn" data-id="${type.id}" title="删除" style="background:none;border:none;color:#ef4444;cursor:pointer;">
                    <span class="material-icons-round" style="font-size:18px;">delete</span>
                </button>
            </td>
        `;
        tbody.appendChild(tr);
    });

    // 绑定行内按钮事件
    tbody.querySelectorAll('.edit-type-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const { id, name, description } = btn.dataset;
            openScheduleTypeModal('edit', { id, name, description });
        });
    });

    tbody.querySelectorAll('.delete-type-btn').forEach(btn => {
        btn.addEventListener('click', () => handleDeleteScheduleType(btn.dataset.id));
    });
}

// 打开课程类型表单模态
export function openScheduleTypeModal(mode, data = {}) {
    const container = document.getElementById('scheduleTypeFormContainer');
    const form = document.getElementById('scheduleTypeForm');
    const title = document.getElementById('scheduleTypeFormTitle');
    const overlay = document.getElementById('modalOverlay') || createModalOverlay();

    if (!container || !form) return;

    form.dataset.mode = mode;
    form.dataset.id = data.id || '';

    document.getElementById('scheduleTypeName').value = data.name || '';
    document.getElementById('scheduleTypeDescription').value = data.description || '';

    title.textContent = mode === 'add' ? '添加课程类型' : '编辑课程类型';

    container.style.display = 'block';
    overlay.style.display = 'block';
}

// 关闭课程类型表单模态
export function closeScheduleTypeFormModal() {
    const container = document.getElementById('scheduleTypeFormContainer');
    const overlay = document.getElementById('modalOverlay');
    if (container) container.style.display = 'none';
    if (overlay) overlay.style.display = 'none';
}

// 处理删除课程类型
export async function handleDeleteScheduleType(id) {
    if (!await Modal.confirm('确定要删除这个课程类型吗？如果已被现有排课引用，将无法删除。', { title: '删除课程类型', confirmText: '删除', confirmStyle: 'danger' })) {
        return;
    }

    try {
        await window.apiUtils.delete(`/admin/schedule-types/${id}`);
        await loadScheduleTypes();
        if (window.apiUtils) window.apiUtils.showSuccessToast('删除成功');
    } catch (error) {

        if (window.apiUtils) window.apiUtils.showToast(error.message || '删除失败', 'error');
    }
}

// 设置课程类型相关的事件监听器
export function setupScheduleTypeListeners() {
    // 添加类型按钮
    const addBtn = document.getElementById('addScheduleTypeBtn');
    if (addBtn) {
        addBtn.addEventListener('click', () => {
            openScheduleTypeModal('add');
        });
    }

    const closeBtn = document.getElementById('closeScheduleTypeFormBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeScheduleTypeFormModal);
    const cancelBtn = document.getElementById('cancelScheduleTypeFormBtn');
    if (cancelBtn) cancelBtn.addEventListener('click', closeScheduleTypeFormModal);

    const overlay = document.getElementById('modalOverlay');
    if (overlay) {
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeScheduleTypeFormModal();
        });
    }

    // 表单提交
    const form = document.getElementById('scheduleTypeForm');
    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const mode = form.dataset.mode;
            const id = form.dataset.id;
            const name = document.getElementById('scheduleTypeName').value.trim();
            const description = document.getElementById('scheduleTypeDescription').value.trim();

            if (!name) {
                window.Toast.warning('类型名称不能为空');
                return;
            }

            const submitBtn = document.getElementById('scheduleTypeFormSubmit');
            const originalText = submitBtn.textContent;
            submitBtn.disabled = true;
            submitBtn.textContent = '保存中...';

            try {
                if (mode === 'add') {
                    await window.apiUtils.post('/admin/schedule-types', { name, description });
                } else {
                    await window.apiUtils.put(`/admin/schedule-types/${id}`, { name, description });
                }
                // The list response is authoritative and refreshes both the table and shared cache.
                await loadScheduleTypes();
                closeScheduleTypeFormModal();
                if (window.apiUtils) {
                    window.apiUtils.showSuccessToast(mode === 'add' ? '添加成功' : '更新成功');
                }
            } catch (error) {

                if (window.apiUtils) {
                    // 处理后端返回的错误信息(如名称重复)
                    const msg = error.message || '保存失败';
                    window.apiUtils.showToast(msg, 'error');
                } else {
                    window.Toast.error('保存失败');
                }
            } finally {
                submitBtn.disabled = false;
                submitBtn.textContent = originalText;
            }
        });
    }
}

// 辅助函数：如果 overlay 不存在则创建
export function createModalOverlay() {
    let overlay = document.getElementById('modalOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'modalOverlay';
        overlay.className = 'modal-overlay';
        document.body.appendChild(overlay);
        overlay.addEventListener('click', () => {
            // 关闭所有已打开的模态框
            closeScheduleTypeFormModal();
            // 同时收起可能打开的用户表单。必须走 window：本文件是 ESM，未 import 的
            // 裸名在 typeof 下恒为 'undefined'，旧写法这个分支从未真正执行过。
            if (typeof window.closeUserFormModal === 'function') window.closeUserFormModal();
        });
    }
    return overlay;
}

// Global exposure
window.loadScheduleTypes = loadScheduleTypes;
window.openScheduleTypeModal = openScheduleTypeModal;
window.closeScheduleTypeFormModal = closeScheduleTypeFormModal;
window.handleDeleteScheduleType = handleDeleteScheduleType;
window.setupScheduleTypeListeners = setupScheduleTypeListeners;

