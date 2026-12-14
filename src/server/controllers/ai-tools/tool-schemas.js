/**
 * AI 数据工具的工具清单（schema）。
 *
 * 从 ai-controller.js 抽出（D1，2026-12-14）的第一块：这里是纯 JSON-schema 字面量，
 * 决定模型「看得到哪些工具、每个工具的参数怎么填」，不含任何执行逻辑。
 * 执行在 executeDataTool（ai-controller.js），查询实现分散在 ai-tools/query-tools.js。
 *
 * 形状：{ admin: [...tools], teacher: [...], student: [...] } —— 按角色给出可用工具。
 * 控制器里 `DATA_TOOLS[userType] || DATA_TOOLS.teacher` 取用。
 */
'use strict';

const DATA_TOOLS = {
    admin: [
        {
            type: 'function',
            function: {
                name: 'query_overview',
                description: '查询系统总览数据：教师总数、学生总数、本月排课数、待确认数',
                parameters: { type: 'object', properties: {} }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_schedules',
                description: '查询排课列表，支持按教师、学生、日期范围、状态筛选。' +
                    '返回**一场课一行**：teachers[] / students[] 是本场全部参与者，每位带自己的 uid 与课程类型' +
                    '（一位教师一行记录 = 一个 pair，多位教师同上一场课时他们都在同一行的 teachers[] 里）。' +
                    '改课/删课要针对某一位参与者时，用 teachers[].uid / students[].uid 作为 teacherUid / studentUid 传入。',
                parameters: {
                    type: 'object',
                    properties: {
                        teacherId: { type: 'integer', description: '教师ID' },
                        studentId: { type: 'integer', description: '学生ID' },
                        startDate: { type: 'string', description: 'YYYY-MM-DD' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD' },
                        status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled'], description: '排课状态' }
                    }
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_teachers',
                description: '查询教师列表，返回 id, name, profession, status。可通过姓名模糊搜索教师。',
                parameters: {
                    type: 'object',
                    properties: {
                        status: { type: 'integer', enum: [0, 1], description: '0=禁用 1=启用' },
                        name: { type: 'string', description: '教师姓名（模糊匹配）' }
                    }
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_students',
                description: '查询学生列表，返回 id, name, nickname, profession, status。可通过姓名或昵称模糊搜索学生。',
                parameters: {
                    type: 'object',
                    properties: {
                        status: { type: 'integer', enum: [0, 1], description: '0=禁用 1=启用' },
                        name: { type: 'string', description: '学生姓名（模糊匹配）' },
                        nickname: { type: 'string', description: '学生昵称（模糊匹配）' }
                    }
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_schedule_stats',
                description: '统计排课数据：按课程类型、教师、学生维度统计',
                parameters: {
                    type: 'object',
                    properties: {
                        dimension: { type: 'string', enum: ['type', 'teacher', 'student'], description: '统计维度' },
                        startDate: { type: 'string', description: 'YYYY-MM-DD' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD' }
                    },
                    required: ['dimension']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'resolve_datetime',
                description: '【排课第一步·强烈推荐】把自然语言时间描述精确解析为 date/startTime/endTime。' +
                    '例如 "下周四晚上"、"周六下午一点到三点"、"周一晚上19-22"。' +
                    '禁止自行推算日期，一律调用此工具获取精确日期时间，再传给 create_schedule_preview。',
                parameters: {
                    type: 'object',
                    properties: {
                        text: { type: 'string', description: '自然语言时间描述，如 "下周四晚上"、"周六下午一点到三点"' }
                    },
                    required: ['text']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'find_available_slots',
                description: '查找教师和学生在指定日期范围内的可用时段。返回可排课的日期和时间段。',
                parameters: {
                    type: 'object',
                    properties: {
                        teacherId: { type: 'integer', description: '教师ID' },
                        studentId: { type: 'integer', description: '学生ID' },
                        startDate: { type: 'string', description: 'YYYY-MM-DD，开始日期' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD，结束日期' },
                        preferredDays: { type: 'array', items: { type: 'integer' }, description: '偏好星期几，1-7（1=周一）' },
                        duration: { type: 'integer', description: '课程时长（小时），默认2' }
                    },
                    required: ['teacherId', 'studentId', 'startDate', 'endDate']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'create_schedule_preview',
                description: '生成排课预览。**一场课 = 一个 group = 一条记录**：group 的 teachers[] 与 students[] ' +
                    '就是这一场课的教师与学生，各 1..N 位都合法（只有一位也是同一个结构，没有单教师写法）。' +
                    '多位教师共同参加同一节课时必须写进同一个 group 的 teachers[]，绝不能按教师拆成多个 group。' +
                    '返回的预览行带 conflicts[]（与现有排课的时段冲突）与 conflictCount，有冲突要如实告知用户。',
                parameters: {
                    type: 'object',
                    properties: {
                        groups: {
                            type: 'array',
                            description: '批量排课分组，一行输入对应一个 group',
                            items: {
                                type: 'object',
                                properties: {
                                    teachers: {
                                        type: 'array',
                                        minItems: 1,
                                        description: '参加这节课的教师（1..N 位）。每位教师带自己的课程类型，' +
                                            '同一场课里可以不同（例如三位评审 + 一位评审记录），这仍是一场课',
                                        items: {
                                            type: 'object',
                                            properties: {
                                                teacherId: { type: 'integer', description: '教师ID' },
                                                courseType: { type: 'string', description: '这位教师在本场课里的课程类型 name 字段' }
                                            },
                                            required: ['teacherId', 'courseType']
                                        }
                                    },
                                    students: {
                                        type: 'array',
                                        minItems: 1,
                                        description: '本场课的学生（1..N 位）',
                                        items: {
                                            type: 'object',
                                            properties: {
                                                studentId: { type: 'integer', description: '学生ID' },
                                                familyParticipants: { type: 'integer', description: '家长参与人数，默认4' }
                                            },
                                            required: ['studentId']
                                        }
                                    },
                                    location: { type: 'string', description: '上课地点' },
                                    slots: {
                                        type: 'array',
                                        description: '同一 group 的多个时段，每个时段一条记录',
                                        items: {
                                            type: 'object',
                                            properties: {
                                                date: { type: 'string', description: 'YYYY-MM-DD' },
                                                startTime: { type: 'string', description: 'HH:MM:SS' },
                                                endTime: { type: 'string', description: 'HH:MM:SS' },
                                                status: { type: 'string', description: '状态：confirmed/pending' }
                                            },
                                            required: ['date', 'startTime', 'endTime']
                                        }
                                    }
                                },
                                required: ['teachers', 'students', 'slots']
                            }
                        }
                    },
                    required: ['groups']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'preview_schedule_update',
                description: '【第1步】预览排课修改。一场课是一条记录，里面可以有 1..N 位教师与 1..N 位学生：' +
                    '整场改时间/地点用头部字段；改参与者用 teachers / students 名册（整场替换）；' +
                    '只改某一位教师的那一条用 teacherUid 指名，不指名就是本场全部在职教师。',
                parameters: {
                    type: 'object',
                    properties: {
                        scheduleIds: {
                            type: 'array',
                            items: { type: 'integer' },
                            description: '要修改的排课ID列表（可以是一个或多个）'
                        },
                        fields: {
                            type: 'object',
                            description: '要修改的字段（只需提供要修改的字段）',
                            properties: {
                                teacherUid: { type: 'string', description: '教师 pair 的 uid（形如 "t1"）：只改这一位教师；省略=本场全部在职教师' },
                                studentUid: { type: 'string', description: '学生 pair 的 uid（形如 "s1"）：只改这一位学生；省略=本场全部学生' },
                                teachers: {
                                    type: 'array',
                                    description: '整场教师名册（替换语义：带 teacherUid 的沿用并修改，不带的是新增教师，' +
                                        '名册里没有的现有教师将被移出本场）',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            teacherUid: { type: 'string', description: '现有教师 pair 的 uid；新增教师不要带' },
                                            teacherId: { type: 'integer', description: '教师ID' },
                                            courseType: { type: 'string', description: '这位教师在本场课里的课程类型 name 字段' }
                                        },
                                        required: ['teacherId']
                                    }
                                },
                                students: {
                                    type: 'array',
                                    description: '整场学生名册（替换语义，同 teachers）',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            studentUid: { type: 'string', description: '现有学生 pair 的 uid；新增学生不要带' },
                                            studentId: { type: 'integer', description: '学生ID' },
                                            familyParticipants: { type: 'integer', description: '家长参与人数' }
                                        },
                                        required: ['studentId']
                                    }
                                },
                                classDate: { type: 'string', description: '新日期 YYYY-MM-DD（整场生效）' },
                                startTime: { type: 'string', description: '新开始时间 HH:MM:SS（整场生效）' },
                                endTime: { type: 'string', description: '新结束时间 HH:MM:SS（整场生效）' },
                                status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled', 'completed'], description: '新状态（作用于指定的 pair；未指名就是本场全部在职 pair）。不要传 modified_away —— 改内容属性时后端会自动按调整课程处理' },
                                courseType: { type: 'string', description: '新课程类型名称（schedule_types.name，如 visit/half_visit/review/review_record/advisory/advisory_record/trial/group_activity）' },
                                familyParticipants: { type: 'integer', description: '家长参与人数（整场或指名那位学生）' },
                                transportFee: { type: 'number', description: '交通费（这趟课只有一位学生时才能改；多位学生同上一趟课时金额要说得清属于谁，请让用户去费用报销页逐位填写）' },
                                otherFee: { type: 'number', description: '其他费用（同 transportFee：多学生场次不支持）' },
                                location: { type: 'string', description: '新地点（如：新课堂、老课堂等，整场生效）' }
                            }
                        }
                    },
                    required: ['scheduleIds', 'fields']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'preview_schedule_deletion',
                description: '【第1步】预览排课删除：查看要删除的排课详情，生成操作ID供确认。' +
                    '不给 teacherUids/studentUids 就是删除整场课；给了就是把这些教师/学生从本场移出（移出最后一位时整场消失）。',
                parameters: {
                    type: 'object',
                    properties: {
                        scheduleIds: {
                            type: 'array',
                            items: { type: 'integer' },
                            description: '要删除的排课ID列表（可以是一个或多个）'
                        },
                        teacherUids: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '只把这些教师 pair（形如 "t1"）移出本场；省略=删除整场'
                        },
                        studentUids: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '只把这些学生 pair（形如 "s1"）移出本场；省略=删除整场'
                        },
                        reason: { type: 'string', description: '删除原因（可选）' }
                    },
                    required: ['scheduleIds']
                }
            }
        },
    ],
    teacher: [
        {
            type: 'function',
            function: {
                name: 'query_my_overview',
                description: '查询当前教师的总览数据：本周/本月/本年排课数、待处理/已完成/已取消',
                parameters: { type: 'object', properties: {} }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_my_schedules',
                description: '查询当前教师的排课列表',
                parameters: {
                    type: 'object',
                    properties: {
                        startDate: { type: 'string', description: 'YYYY-MM-DD' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD' },
                        status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled'] }
                    }
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_my_students',
                description: '查询与我相关联的学生，返回 id, name, nickname, profession, status。' +
                    '「相关联」= 与我有排课记录的学生，加上班主任绑定的学生。' +
                    '可通过姓名或昵称模糊搜索。查不到全校学生列表，需要全校数据请让管理员查询。',
                parameters: {
                    type: 'object',
                    properties: {
                        status: { type: 'integer', enum: [0, 1], description: '0=禁用 1=启用' },
                        name: { type: 'string', description: '学生姓名（模糊匹配）' },
                        nickname: { type: 'string', description: '学生昵称（模糊匹配）' }
                    }
                }
            }
        }
    ],
    student: [
        {
            type: 'function',
            function: {
                name: 'query_my_overview',
                description: '查询当前学生的总览数据：本周/本月/本年课程数、待确认/已完成/已取消',
                parameters: { type: 'object', properties: {} }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_my_schedules',
                description: '查询当前学生的课程列表，支持按日期范围和状态筛选',
                parameters: {
                    type: 'object',
                    properties: {
                        startDate: { type: 'string', description: 'YYYY-MM-DD' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD' },
                        status: { type: 'string', enum: ['pending', 'confirmed', 'cancelled', 'completed'] }
                    }
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'query_my_statistics',
                description: '查询当前学生的学习统计数据：按课程类型统计、按月统计',
                parameters: {
                    type: 'object',
                    properties: {
                        startDate: { type: 'string', description: 'YYYY-MM-DD，开始日期' },
                        endDate: { type: 'string', description: 'YYYY-MM-DD，结束日期' }
                    }
                }
            }
        }
    ]
};
module.exports = { DATA_TOOLS };
