'use strict';
const fs = require('fs');
const path = require('path');

const HOOK_MARKER = 'agent-remote';

function safeUpdateExternalJson(filePath, defaultObj, mutator) {
  let obj = defaultObj;
  const exists = fs.existsSync(filePath);
  if (exists) {
    try {
      obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
      return { ok: false, skippedParseError: true, changed: false };
    }
  }
  const changed = mutator(obj);
  if (!changed) return { ok: true, changed: false };

  if (exists) {
    try { fs.copyFileSync(filePath, `${filePath}.bak`); } catch (_) {}
  } else {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
  return { ok: true, changed: true };
}

const hasMarker = cmd => String(cmd || '').includes(HOOK_MARKER);

function derivePolicyGuardCommand(command) {
  const raw = String(command || '').trim();
  if (/stop-hook\.js(?=["'\s]|$)/.test(raw)) {
    return raw.replace(/stop-hook\.js(?=["'\s]|$)/, 'policy-guard.js');
  }
  return raw;
}

function addCursorHook(filePath, command) {
  const startCmd = `${command} pc-start`;
  const guardBase = derivePolicyGuardCommand(command);
  const beforeShellCmd = `${guardBase} --platform=cursor --event=beforeShellExecution`;
  const afterEditCmd = `${guardBase} --platform=cursor --event=afterFileEdit`;
  return safeUpdateExternalJson(filePath, { version: 1, hooks: {} }, obj => {
    obj.hooks = obj.hooks || {};
    let mutated = false;

    const stopArr = Array.isArray(obj.hooks.stop) ? obj.hooks.stop : [];
    const existingStop = stopArr.find(item => item && hasMarker(item.command));
    if (existingStop) {
      if (existingStop.timeout !== 259200 || existingStop.loop_limit !== 100 || existingStop.command !== command) {
        existingStop.command = command;
        existingStop.timeout = 259200;
        existingStop.loop_limit = 100;
        mutated = true;
      }
    } else {
      stopArr.push({ command, timeout: 259200, loop_limit: 100 });
      obj.hooks.stop = stopArr;
      mutated = true;
    }

    const preArr = Array.isArray(obj.hooks.beforeSubmitPrompt) ? obj.hooks.beforeSubmitPrompt : [];
    const existingPre = preArr.find(item => item && hasMarker(item.command));
    if (existingPre) {
      if (existingPre.timeout !== 5 || existingPre.command !== startCmd) {
        existingPre.command = startCmd;
        existingPre.timeout = 5;
        mutated = true;
      }
    } else {
      preArr.push({ command: startCmd, timeout: 5 });
      obj.hooks.beforeSubmitPrompt = preArr;
      mutated = true;
    }

    const shellArr = Array.isArray(obj.hooks.beforeShellExecution) ? obj.hooks.beforeShellExecution : [];
    const existingShell = shellArr.find(item => item && hasMarker(item.command));
    if (existingShell) {
      if (existingShell.timeout !== 15 || existingShell.command !== beforeShellCmd) {
        existingShell.command = beforeShellCmd;
        existingShell.timeout = 15;
        mutated = true;
      }
    } else {
      shellArr.push({ command: beforeShellCmd, timeout: 15 });
      obj.hooks.beforeShellExecution = shellArr;
      mutated = true;
    }

    const editArr = Array.isArray(obj.hooks.afterFileEdit) ? obj.hooks.afterFileEdit : [];
    const existingEdit = editArr.find(item => item && hasMarker(item.command));
    if (existingEdit) {
      if (existingEdit.timeout !== 10 || existingEdit.command !== afterEditCmd) {
        existingEdit.command = afterEditCmd;
        existingEdit.timeout = 10;
        mutated = true;
      }
    } else {
      editArr.push({ command: afterEditCmd, timeout: 10 });
      obj.hooks.afterFileEdit = editArr;
      mutated = true;
    }

    return mutated;
  });
}

function removeCursorHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    let mutated = false;
    if (Array.isArray(obj.hooks.stop)) {
      const before = obj.hooks.stop.length;
      obj.hooks.stop = obj.hooks.stop.filter(item => !hasMarker(item && item.command));
      if (obj.hooks.stop.length !== before) mutated = true;
    }
    if (Array.isArray(obj.hooks.beforeSubmitPrompt)) {
      const beforePre = obj.hooks.beforeSubmitPrompt.length;
      obj.hooks.beforeSubmitPrompt = obj.hooks.beforeSubmitPrompt.filter(item => !hasMarker(item && item.command));
      if (obj.hooks.beforeSubmitPrompt.length !== beforePre) mutated = true;
      if (obj.hooks.beforeSubmitPrompt.length === 0) delete obj.hooks.beforeSubmitPrompt;
    }
    if (Array.isArray(obj.hooks.beforeShellExecution)) {
      const beforeSh = obj.hooks.beforeShellExecution.length;
      obj.hooks.beforeShellExecution = obj.hooks.beforeShellExecution.filter(item => !hasMarker(item && item.command));
      if (obj.hooks.beforeShellExecution.length !== beforeSh) mutated = true;
      if (obj.hooks.beforeShellExecution.length === 0) delete obj.hooks.beforeShellExecution;
    }
    if (Array.isArray(obj.hooks.afterFileEdit)) {
      const beforeEd = obj.hooks.afterFileEdit.length;
      obj.hooks.afterFileEdit = obj.hooks.afterFileEdit.filter(item => !hasMarker(item && item.command));
      if (obj.hooks.afterFileEdit.length !== beforeEd) mutated = true;
      if (obj.hooks.afterFileEdit.length === 0) delete obj.hooks.afterFileEdit;
    }
    return mutated;
  });
}

function upsertCommandGroup(obj, eventName, targetCmd, targetTimeout, extraGroupProps = null, extraHookProps = null) {
  const groups = Array.isArray(obj.hooks[eventName]) ? obj.hooks[eventName] : [];
  for (const g of groups) {
    const h = Array.isArray(g && g.hooks) ? g.hooks.find(x => hasMarker(x && x.command)) : null;
    if (h) {
      let groupMutated = false;
      if (extraGroupProps && typeof extraGroupProps === 'object') {
        for (const [gk, gv] of Object.entries(extraGroupProps)) {
          if (g[gk] !== gv) {
            g[gk] = gv;
            groupMutated = true;
          }
        }
      }
      if (!groupMutated && h.timeout === targetTimeout && h.command === targetCmd) return false;
      h.command = targetCmd;
      h.timeout = targetTimeout;
      return true;
    }
  }
  const hookObj = Object.assign({ type: 'command', command: targetCmd, timeout: targetTimeout }, extraHookProps || {});
  const groupObj = Object.assign({}, extraGroupProps || {}, { hooks: [hookObj] });
  groups.push(groupObj);
  obj.hooks[eventName] = groups;
  return true;
}

function removeMarkedGroups(obj, eventName, deleteWhenEmpty = false) {
  if (!Array.isArray(obj.hooks[eventName])) return false;
  const before = obj.hooks[eventName].length;
  obj.hooks[eventName] = obj.hooks[eventName].filter(g =>
    !(Array.isArray(g && g.hooks) && g.hooks.some(h => hasMarker(h && h.command)))
  );
  const changed = obj.hooks[eventName].length !== before;
  if (deleteWhenEmpty && obj.hooks[eventName].length === 0) {
    delete obj.hooks[eventName];
  }
  return changed;
}

function addClaudeHook(filePath, command) {
  const startCmd = `${command} pc-start`;
  const guardCmd = `${derivePolicyGuardCommand(command)} --platform=claude`;
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'Stop', command, 259200);
    const c2 = upsertCommandGroup(obj, 'UserPromptSubmit', startCmd, 5);
    const c3 = upsertCommandGroup(obj, 'PreToolUse', guardCmd, 600, { matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash' });
    return c1 || c2 || c3;
  });
}

function removeClaudeHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'Stop', false);
    const r2 = removeMarkedGroups(obj, 'UserPromptSubmit', true);
    const r3 = removeMarkedGroups(obj, 'PreToolUse', true);
    return r1 || r2 || r3;
  });
}

function addCodexHook(filePath, command) {
  const startCmd = `${command} pc-start`;
  const guardCmd = `${derivePolicyGuardCommand(command)} --platform=codex`;
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'Stop', command, 259200);
    const c2 = upsertCommandGroup(obj, 'UserPromptSubmit', startCmd, 5);
    const c3 = upsertCommandGroup(obj, 'PreToolUse', guardCmd, 600, { matcher: 'Bash|apply_patch|Write|Edit' });
    return c1 || c2 || c3;
  });
}

function removeCodexHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'Stop', false);
    const r2 = removeMarkedGroups(obj, 'UserPromptSubmit', true);
    const r3 = removeMarkedGroups(obj, 'PreToolUse', true);
    return r1 || r2 || r3;
  });
}

function ensureCodexFeatureFlag(configTomlPath) {
  const exists = fs.existsSync(configTomlPath);
  if (!exists) {
    fs.mkdirSync(path.dirname(configTomlPath), { recursive: true });
    const tmp = `${configTomlPath}.tmp`;
    fs.writeFileSync(tmp, '[features]\nhooks = true\n', 'utf8');
    fs.renameSync(tmp, configTomlPath);
    return { ok: true, changed: true, needsManualFlag: false };
  }

  const raw = fs.readFileSync(configTomlPath, 'utf8');
  if (/^\s*features\.hooks\s*=\s*true\b/m.test(raw)) {
    return { ok: true, changed: false, needsManualFlag: false };
  }

  const featHeaderRe = /^\s*\[features\]\s*(?:#.*)?$/m;
  const m = featHeaderRe.exec(raw);
  if (!m) {
    try { fs.copyFileSync(configTomlPath, `${configTomlPath}.bak`); } catch (_) {}
    const sep = raw.length === 0 ? '' : (raw.endsWith('\n') ? '\n' : '\n\n');
    const tmp = `${configTomlPath}.tmp`;
    fs.writeFileSync(tmp, `${raw}${sep}[features]\nhooks = true\n`, 'utf8');
    fs.renameSync(tmp, configTomlPath);
    return { ok: true, changed: true, needsManualFlag: false };
  }

  const afterHeader = raw.slice(m.index + m[0].length);
  const nextTable = /^\s*\[[^\]]+\]/m.exec(afterHeader);
  const sectionBody = nextTable ? afterHeader.slice(0, nextTable.index) : afterHeader;
  if (/^\s*hooks\s*=\s*true\b/m.test(sectionBody)) {
    return { ok: true, changed: false, needsManualFlag: false };
  }
  return { ok: true, changed: false, needsManualFlag: true };
}

function addGeminiCliHook(filePath, command) {
  const startCmd = `${command} pc-start`;
  const guardCmd = `${derivePolicyGuardCommand(command)} --platform=gemini-cli`;
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'AfterAgent', command, 259200000, { matcher: '*' }, { name: HOOK_MARKER });
    const c2 = upsertCommandGroup(obj, 'BeforeAgent', startCmd, 5000, { matcher: '*' }, { name: `${HOOK_MARKER}-start` });
    const c3 = upsertCommandGroup(
      obj,
      'BeforeTool',
      guardCmd,
      600000,
      { matcher: 'run_shell_command|write_file|replace|edit_file' },
      { name: `${HOOK_MARKER}-guard` }
    );
    return c1 || c2 || c3;
  });
}

function removeGeminiCliHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'AfterAgent', false);
    const r2 = removeMarkedGroups(obj, 'BeforeAgent', true);
    const r3 = removeMarkedGroups(obj, 'BeforeTool', true);
    return r1 || r2 || r3;
  });
}

function addGrokHook(filePath, command) {
  const stopCmd = `${command} --platform=grok`;
  const startCmd = `${command} pc-start --platform=grok`;
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'Stop', stopCmd, 259200);
    const c2 = upsertCommandGroup(obj, 'UserPromptSubmit', startCmd, 5);
    return c1 || c2;
  });
}

function removeGrokHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  const res = safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'Stop', true);
    const r2 = removeMarkedGroups(obj, 'UserPromptSubmit', true);
    return r1 || r2;
  });
  try {
    if (path.basename(filePath) === 'agent-remote.json' && fs.existsSync(filePath)) {
      const cur = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const hk = cur && cur.hooks && typeof cur.hooks === 'object' ? Object.keys(cur.hooks) : [];
      const topKeys = cur && typeof cur === 'object' ? Object.keys(cur).filter(k => k !== 'hooks') : [];
      if (hk.length === 0 && topKeys.length === 0) fs.unlinkSync(filePath);
    }
  } catch (_) {}
  return res;
}

function addKiroHook(filePath, command) {
  const stopCmd = `${command} --platform=kiro`;
  const startCmd = `${command} pc-start --platform=kiro`;
  return safeUpdateExternalJson(filePath, { version: 'v1', hooks: [] }, obj => {
    let changed = false;
    if (obj.version !== 'v1') {
      obj.version = 'v1';
      changed = true;
    }
    const list = Array.isArray(obj.hooks) ? obj.hooks : [];
    const upsertKiro = (hookName, trigger, cmdStr, timeoutSec) => {
      const found = list.find(item =>
        item &&
        item.trigger === trigger &&
        item.action &&
        hasMarker(item.action.command)
      );
      if (found) {
        if (
          found.name !== hookName ||
          found.enabled !== true ||
          found.timeout !== timeoutSec ||
          found.action.type !== 'command' ||
          found.action.command !== cmdStr
        ) {
          found.name = hookName;
          found.enabled = true;
          found.timeout = timeoutSec;
          found.action = { type: 'command', command: cmdStr };
          changed = true;
        }
      } else {
        list.push({
          name: hookName,
          trigger,
          action: { type: 'command', command: cmdStr },
          enabled: true,
          timeout: timeoutSec
        });
        changed = true;
      }
    };
    upsertKiro(`${HOOK_MARKER}-stop`, 'Stop', stopCmd, 0);
    upsertKiro(`${HOOK_MARKER}-start`, 'UserPromptSubmit', startCmd, 5);
    obj.hooks = list;
    return changed;
  });
}

function removeKiroHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  const res = safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !Array.isArray(obj.hooks)) return false;
    const before = obj.hooks.length;
    obj.hooks = obj.hooks.filter(item => !(item && item.action && hasMarker(item.action.command)));
    return obj.hooks.length !== before;
  });
  try {
    if (path.basename(filePath) === 'agent-remote.json' && fs.existsSync(filePath)) {
      const cur = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = cur && Array.isArray(cur.hooks) ? cur.hooks : null;
      const topKeys = cur && typeof cur === 'object' ? Object.keys(cur).filter(k => k !== 'version' && k !== 'hooks') : [];
      if (list && list.length === 0 && topKeys.length === 0) fs.unlinkSync(filePath);
    }
  } catch (_) {}
  return res;
}

function addKiroAgentEditionHook(filePath, command) {
  const agentStopCmd = `${command} --platform=kiro --event=AgentStop`;
  const preToolCmd = `${derivePolicyGuardCommand(command)} --platform=kiro --event=PreToolUse`;
  const startCmd = `${command} pc-start --platform=kiro`;
  return safeUpdateExternalJson(filePath, { version: 'v1', hooks: [] }, obj => {
    let changed = false;
    if (obj.version !== 'v1') {
      obj.version = 'v1';
      changed = true;
    }
    let list = Array.isArray(obj.hooks) ? obj.hooks : [];
    const beforeLen = list.length;
    list = list.filter(item => !(item && item.trigger === 'Stop' && item.action && hasMarker(item.action.command)));
    if (list.length !== beforeLen) changed = true;

    const upsertEntry = (hookName, trigger, cmdStr, timeoutSec) => {
      const found = list.find(item =>
        item &&
        item.trigger === trigger &&
        item.action &&
        hasMarker(item.action.command)
      );
      if (found) {
        if (
          found.name !== hookName ||
          found.enabled !== true ||
          found.timeout !== timeoutSec ||
          found.action.type !== 'command' ||
          found.action.command !== cmdStr
        ) {
          found.name = hookName;
          found.enabled = true;
          found.timeout = timeoutSec;
          found.action = { type: 'command', command: cmdStr };
          changed = true;
        }
      } else {
        list.push({
          name: hookName,
          trigger,
          action: { type: 'command', command: cmdStr },
          enabled: true,
          timeout: timeoutSec
        });
        changed = true;
      }
    };

    upsertEntry(`${HOOK_MARKER}-agent-stop`, 'AgentStop', agentStopCmd, 0);
    upsertEntry(`${HOOK_MARKER}-pre-tool`, 'PreToolUse', preToolCmd, 0);
    upsertEntry(`${HOOK_MARKER}-start`, 'UserPromptSubmit', startCmd, 5);
    obj.hooks = list;
    return changed;
  });
}

function removeKiroAgentEditionHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  const res = safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !Array.isArray(obj.hooks)) return false;
    const before = obj.hooks.length;
    obj.hooks = obj.hooks.filter(item => !(item && item.action && hasMarker(item.action.command)));
    return obj.hooks.length !== before;
  });
  try {
    if ((path.basename(filePath) === 'prysky-remote.json' || path.basename(filePath) === 'agent-remote.json') && fs.existsSync(filePath)) {
      const cur = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = cur && Array.isArray(cur.hooks) ? cur.hooks : null;
      const topKeys = cur && typeof cur === 'object' ? Object.keys(cur).filter(k => k !== 'version' && k !== 'hooks') : [];
      if (list && list.length === 0 && topKeys.length === 0) fs.unlinkSync(filePath);
    }
  } catch (_) {}
  return res;
}

function getAppDataRoots(homeDir, platformOverride) {
  const plat = platformOverride || process.platform;
  const roots = [];
  if (plat === 'win32') {
    if (process.env.APPDATA && !homeDir) roots.push(process.env.APPDATA);
    roots.push(path.join(homeDir, 'AppData', 'Roaming'));
    if (process.env.LOCALAPPDATA && !homeDir) roots.push(process.env.LOCALAPPDATA);
    roots.push(path.join(homeDir, 'AppData', 'Local'));
  } else if (plat === 'darwin') {
    roots.push(path.join(homeDir, 'Library', 'Application Support'));
  } else {
    if (process.env.XDG_CONFIG_HOME && !homeDir) roots.push(process.env.XDG_CONFIG_HOME);
    roots.push(path.join(homeDir, '.config'));
  }
  return Array.from(new Set(roots));
}

function hasGrokBuildPaths(homeDir, platformOverride) {
  if (!homeDir) return false;
  if (fs.existsSync(path.join(homeDir, '.grok'))) return true;
  for (const root of getAppDataRoots(homeDir, platformOverride)) {
    if (fs.existsSync(path.join(root, 'Grok Build')) || fs.existsSync(path.join(root, 'Grok'))) {
      return true;
    }
  }
  return false;
}

function hasKiroPaths(homeDir, extraGlobalStorageRoot, platformOverride) {
  if (!homeDir) return false;
  if (fs.existsSync(path.join(homeDir, '.kiro'))) return true;
  const kiroExtIds = ['kiro.kiro-for-vscode', 'kiro.kiroagent'];
  if (extraGlobalStorageRoot) {
    for (const id of kiroExtIds) {
      if (fs.existsSync(path.join(extraGlobalStorageRoot, id))) return true;
    }
  }
  const editorDirs = ['Kiro', 'Code', 'Code - Insiders', 'Cursor', 'Grok Build', 'Grok', 'Antigravity', 'VSCodium'];
  for (const root of getAppDataRoots(homeDir, platformOverride)) {
    if (fs.existsSync(path.join(root, 'Kiro'))) return true;
    for (const ed of editorDirs) {
      for (const id of kiroExtIds) {
        if (fs.existsSync(path.join(root, ed, 'User', 'globalStorage', id))) return true;
      }
    }
  }
  return false;
}

module.exports = {
  HOOK_MARKER,
  derivePolicyGuardCommand,
  safeUpdateExternalJson,
  addCursorHook,
  removeCursorHook,
  addClaudeHook,
  removeClaudeHook,
  addCodexHook,
  removeCodexHook,
  ensureCodexFeatureFlag,
  addGeminiCliHook,
  removeGeminiCliHook,
  addGrokHook,
  removeGrokHook,
  addKiroHook,
  removeKiroHook,
  addKiroAgentEditionHook,
  removeKiroAgentEditionHook,
  getAppDataRoots,
  hasGrokBuildPaths,
  hasKiroPaths
};
