/**
 * ============================================================
 * index.ts - Agent 管理 API 主路由
 * ============================================================
 * 
 * 职责：挂载所有 Agent 相关的子路由
 * 
 * 路由结构：
    - /register          → manageAgent/register.ts
    - /delete            → manageAgent/delete.ts
    - /list              → manageAgent/list.ts
    - /rename            → manageAgent/rename.ts
    - /restart           → manageAgent/restart.ts
    - /init-step         → manageAgent/initStep.ts (GET/POST)
    
    - /tools/add         → tools/add.ts
    - /tools/remove      → tools/remove.ts
    - /tools/list        → tools/list.ts
    
    - /skills/add        → skills/add.ts
    - /skills/remove     → skills/remove.ts
    - /skills/list       → skills/list.ts
    
    - /model/set         → model/set.ts
    - /model/get         → model/get.ts
    
    - /sessions          → session/list.ts
    - /session/messages  → session/messages.ts
    - /session/status    → session/status.ts
    - /session/trace     → session/trace.ts
    
    - /media             → media/get.ts
    
    - /files             → files/list.ts
    - /files/read        → files/read.ts
    - /files/write       → files/write.ts
 * ============================================================
 */

    import { Router } from 'express';
    const router = Router();
    
    // ============================================================
    // Agent 核心管理
    // ============================================================
    import {
      deleteAgent,
      listAgents,
      renameAgent,
      restartAgent,
      initStepGet,
      initStepPost,
      registerAgentStep,
      setAgentAvatar
    } from './manageAgent/index.js';
    
    router.post('/register-step', registerAgentStep);
    router.post('/delete', deleteAgent);
    router.get('/list', listAgents);
    router.post('/rename', renameAgent);
    // ★ 换头像：POST /api/agents/avatar  { jid, theme, id } ★
    //   头像是主题提供的资源，id 与 theme 必须成对存（见 setAvatar.ts 说明）
    router.post('/avatar', setAgentAvatar);
    router.post('/restart', restartAgent);
    router.get('/init-step', initStepGet);
    router.post('/init-step', initStepPost);
    
    // ============================================================
    // 工具管理
    // ============================================================
    import { addTool, removeTool, listTools } from './tools/index.js';
    router.post('/tools/add', addTool);
    router.post('/tools/remove', removeTool);
    router.get('/tools/list', listTools);
    
    // ============================================================
    // 技能管理
    // ============================================================
    import { addSkill, removeSkill, listSkills } from './skills/index.js';
    router.post('/skills/add', addSkill);
    router.post('/skills/remove', removeSkill);
    router.get('/skills/list', listSkills);
    
    // ============================================================
    // 模型管理
    // ============================================================
   // 模型管理
    import { addModel, removeModel, listModels, setModel, getModel } from './model/index.js';
    router.post('/model/add', addModel);
    router.post('/model/remove', removeModel);
    router.get('/model/list', listModels);
    router.post('/model/set', setModel);
    router.get('/model/get', getModel);
    // ============================================================
    // 会话管理
    // ============================================================
    import { listSessions, getSessionMessages, getSessionStatus, getSessionTrace } from './session/index.js';
    router.get('/sessions', listSessions);
    router.get('/session/messages', getSessionMessages);
    router.get('/session/status', getSessionStatus);
    router.get('/session/trace', getSessionTrace);
    
    // ============================================================
    // 媒体文件
    // ============================================================
    import { getMedia } from './media/index.js';
    router.get('/media', getMedia);
    
    // ============================================================
    // 文件管理
    // ============================================================
    import { listFiles, readFile, writeFile } from './files/index.js';
    router.get('/files', listFiles);
    router.get('/files/read', readFile);
    router.post('/files/write', writeFile);
    
    export default router;