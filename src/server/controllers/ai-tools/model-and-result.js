/**
 * AI 助手的模型能力判定与结果格式化（纯函数，无副作用）。
 *
 * 从 ai-controller.js 抽出来的原因同 datetime.js：这些是与 LLM 调用无关的
 * 确定性逻辑，抽出去后既能单独测，也不会在改 executeDataTool 时被顺手改坏。
 *
 * strengthFrom* 按「模型目录里声明的能力」分档，不看名字 ——
 * 名字里带 flash 的主力模型（agnes-3.0-flash，声明 524K 上下文）不该被判弱。
 */
let _modelsCache = null;

const fs = require('fs');
const path = require('path');

const STRENGTH_CONTEXT_BANDS = [
    { min: 100000, strength: 'strong' },
    { min: 32768, strength: 'standard' }
];

function strengthFromKnownModel(model) {
    if (model.capabilities && model.capabilities.reasoning) return 'strong';
    const ctx = Number(model.contextLength);
    // contextLength 为 null 的目录条目不参与分档，按「够用」处理
    if (!Number.isFinite(ctx) || ctx <= 0) return 'standard';
    for (const band of STRENGTH_CONTEXT_BANDS) {
        if (ctx >= band.min) return band.strength;
    }
    return 'weak';
}

function strengthFromModelId(modelId) {
    const id = String(modelId || '').toLowerCase();
    return /mini|nano|tiny|1\.5/.test(id) ? 'weak' : 'standard';
}

function resolveModelCapabilities(modelId) {
    const fallback = {
        vision: false,
        tools: true,
        reasoning: false,
        strength: strengthFromModelId(modelId),
        _known: false
    };
    if (!modelId) return fallback;
    try {
        const modelsFilePath = path.join(__dirname, '../../data/ai-models.json');
        const stat = fs.statSync(modelsFilePath);
        if (!_modelsCache || _modelsCache.mtimeMs !== stat.mtimeMs) {
            _modelsCache = { mtimeMs: stat.mtimeMs, models: JSON.parse(fs.readFileSync(modelsFilePath, 'utf8')) };
        }
        for (const models of Object.values(_modelsCache.models)) {
            if (!Array.isArray(models)) continue;
            const m = models.find(x => x.id === modelId);
            if (m && m.capabilities) {
                return {
                    vision: !!m.capabilities.vision,
                    tools: !!m.capabilities.tools,
                    reasoning: !!m.capabilities.reasoning,
                    strength: strengthFromKnownModel(m),
                    _known: true
                };
            }
        }
    } catch (_) { /* 读文件失败则走 fallback */ }
    return fallback;
}

function queryResult(type, title, data, scope, extra = {}) {
    const isEmpty = Array.isArray(data) ? data.length === 0
        : (data && typeof data === 'object' && Object.keys(data).length === 0);
    return {
        type,
        title,
        data,
        scope: scope || {},
        note: extra.note || (isEmpty ? '该查询条件下没有记录' : ''),
        ...extra
    };
}

function describeScope(scope) {
    if (!scope || typeof scope !== 'object') return '';
    const parts = [];
    if (scope.teacherName) parts.push(`教师「${scope.teacherName}」`);
    else if (scope.teacherId != null) parts.push(`教师ID ${scope.teacherId}`);
    if (scope.studentName) parts.push(`学生「${scope.studentName}」`);
    else if (scope.studentId != null) parts.push(`学生ID ${scope.studentId}`);
    if (scope.startDate || scope.endDate) {
        parts.push(`日期区间 ${scope.startDate || '不限'} ~ ${scope.endDate || '不限'}`);
    }
    if (scope.status != null && scope.status !== '') parts.push(`状态 ${scope.status}`);
    if (scope.dimension) parts.push(`统计维度 ${scope.dimension}`);
    if (scope.keyword) parts.push(`关键字「${scope.keyword}」`);
    if (scope.relation) parts.push(scope.relation);
    return parts.join('、');
}

function safeHostOf(baseUrl) {
    try {
        return new URL(baseUrl).host;
    } catch (_) {
        return '(invalid)';
    }
}

function getToolProgressMessage(toolNames) {
    const messages = {
        query_teachers: '正在查询教师信息...',
        query_students: '正在查询学生信息...',
        query_schedules: '正在查询排课记录...',
        query_schedule_stats: '正在查询排课统计...',
        create_schedule_preview: '正在生成排课预览...',
        preview_schedule_update: '正在生成修改预览...',
        preview_schedule_deletion: '正在生成删除预览...',
        confirm_schedule_creation: '正在创建排课...',
        confirm_operation: '正在执行操作...',
    };
    const unique = [...new Set(toolNames)];
    const msgs = unique.map(n => messages[n]).filter(Boolean);
    return msgs.length > 0 ? msgs[0] : '正在处理数据...';
}

module.exports = {
    strengthFromKnownModel,
    strengthFromModelId,
    resolveModelCapabilities,
    queryResult,
    describeScope,
    safeHostOf,
    getToolProgressMessage,
};
