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

function addCursorHook(filePath, command) {
  const startCmd = `${command} pc-start`;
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
    return mutated;
  });
}

function upsertCommandGroup(obj, eventName, targetCmd, targetTimeout, extraGroupProps = null, extraHookProps = null) {
  const groups = Array.isArray(obj.hooks[eventName]) ? obj.hooks[eventName] : [];
  for (const g of groups) {
    const h = Array.isArray(g && g.hooks) ? g.hooks.find(x => hasMarker(x && x.command)) : null;
    if (h) {
      if (h.timeout === targetTimeout && h.command === targetCmd) return false;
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
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'Stop', command, 259200);
    const c2 = upsertCommandGroup(obj, 'UserPromptSubmit', startCmd, 5);
    return c1 || c2;
  });
}

function removeClaudeHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'Stop', false);
    const r2 = removeMarkedGroups(obj, 'UserPromptSubmit', true);
    return r1 || r2;
  });
}

function addCodexHook(filePath, command) {
  return addClaudeHook(filePath, command);
}

function removeCodexHook(filePath) {
  return removeClaudeHook(filePath);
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
  return safeUpdateExternalJson(filePath, {}, obj => {
    obj.hooks = obj.hooks || {};
    const c1 = upsertCommandGroup(obj, 'AfterAgent', command, 259200000, { matcher: '*' }, { name: HOOK_MARKER });
    const c2 = upsertCommandGroup(obj, 'BeforeAgent', startCmd, 5000, { matcher: '*' }, { name: `${HOOK_MARKER}-start` });
    return c1 || c2;
  });
}

function removeGeminiCliHook(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, changed: false };
  return safeUpdateExternalJson(filePath, {}, obj => {
    if (!obj || !obj.hooks) return false;
    const r1 = removeMarkedGroups(obj, 'AfterAgent', false);
    const r2 = removeMarkedGroups(obj, 'BeforeAgent', true);
    return r1 || r2;
  });
}

module.exports = {
  HOOK_MARKER,
  safeUpdateExternalJson,
  addCursorHook,
  removeCursorHook,
  addClaudeHook,
  removeClaudeHook,
  addCodexHook,
  removeCodexHook,
  ensureCodexFeatureFlag,
  addGeminiCliHook,
  removeGeminiCliHook
};
