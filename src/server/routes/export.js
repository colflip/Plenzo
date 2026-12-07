/**
 * 统一导出路由
 * @description 四端共用的导出 API
 * @module routes/export
 */

const express = require('express');
const router = express.Router();
const { authMiddleware, adminOnly } = require('../middleware/auth');
const { requireCapability } = require('../utils/admin-permissions');
const { strictLimiter } = require('../middleware/rate-limit');
const { validate, exportScheduleValidation } = require('../middleware/validation');
const exportController = require('../controllers/export-controller');

// 统一排课数据导出（四端共用）
// body 必须过校验：exportType 决定走哪条查询分支，过去它直接取自请求体且无人校验。
//
// 门禁用能力码而不是只看角色：'export:advanced' 的定义是 L2+（L3 操作员不可导出）。
// 之前只挂了 adminOnly，而 adminOnly 只看 userType —— L3 操作员也是 admin，
// 于是「L3 不可导出」这条规则实际上从未生效。
router.post('/schedule', authMiddleware, strictLimiter, requireCapability('export:advanced'), validate(exportScheduleValidation), exportController.exportSchedule);

// 信息类导出（仅管理员，且需 export:advanced 能力）
router.post('/info', authMiddleware, adminOnly, strictLimiter, requireCapability('export:advanced'), exportController.exportInfo);

module.exports = router;
