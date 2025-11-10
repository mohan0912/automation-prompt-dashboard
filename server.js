// server.js — Enterprise-ready server for Automation Prompt Builder
// (enhanced: getter/verification actions, flexible action args parsing, fallback-smart heuristics)

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const winston = require('winston');

const PORT = Number(process.env.PORT || 3000);
const NODE_ENV = process.env.NODE_ENV || 'production';
const PROMPTS_DIR = path.resolve(process.env.PROMPTS_DIR || path.join(__dirname, 'prompts'));
const PROMPT_DOWNLOAD_TOKEN = process.env.PROMPT_DOWNLOAD_TOKEN || '';
const MAX_PROMPTS_LIST = Number(process.env.MAX_PROMPTS_LIST || 200);

fs.mkdirSync(PROMPTS_DIR, { recursive: true });

// --- Logger ---
const logger = winston.createLogger({
  level: NODE_ENV === 'development' ? 'debug' : 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} ${level}: ${message}`)
  ),
  transports: [new winston.transports.Console()]
});

// --- Express + HTTP + WebSocket setup ---
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

// --- Middlewares ---
app.use(helmet());
app.use(compression());
app.use(express.json({ limit: '256kb' }));
app.use(morgan('combined', { stream: { write: (msg) => logger.info(msg.trim()) } }));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 400,
  standardHeaders: true,
  legacyHeaders: false
});
app.use(limiter);

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.json({ ok: true, env: NODE_ENV }));

// -------------------- Utilities --------------------
function pad(n) { return String(n).padStart(2, '0'); }
function formatDateIST(date = new Date()) {
  const opts = {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  };
  const parts = new Intl.DateTimeFormat('en-GB', opts).formatToParts(date);
  const map = {};
  parts.forEach(p => { if (p.type && p.value) map[p.type] = p.value; });
  const Y = map.year || String(date.getFullYear());
  const M = map.month || pad(date.getMonth() + 1);
  const D = map.day || pad(date.getDate());
  const hh = map.hour || pad(date.getHours());
  const mm = map.minute || pad(date.getMinutes());
  const ss = map.second || pad(date.getSeconds());
  return `${Y}-${M}-${D}_${hh}-${mm}-${ss}`;
}
function sanitizeFrameworkName(name) {
  if (!name || typeof name !== 'string') return 'unknown';
  return name.replace(/[^a-zA-Z0-9-_ ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'unknown';
}
function parseMultiPaths(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw.split(/[\r\n,;|]+/).map(s => s.trim()).filter(Boolean);
}
function tryParseJSON(s) {
  if (!s || typeof s !== 'string') return null;
  const trimmed = s.trim();
  try {
    if (/^[\[{]/.test(trimmed)) return JSON.parse(trimmed);
    const normalized = trimmed
      .replace(/(['"])?([a-zA-Z0-9_]+)\1\s*:/g, '"$2":')
      .replace(/:\s*'([^']*)'/g, ': "$1"')
      .replace(/:\s*`([^`]*)`/g, ': "$1"');
    return JSON.parse(normalized);
  } catch (e) {
    return null;
  }
}
function looksLikeInstruction(s) {
  if (!s || typeof s !== 'string') return false;
  const t = s.trim();
  if (!t) return false;
  const words = t.split(/\s+/);
  const tokenLike = /^([a-zA-Z]+)([-,;|].*)?$/;
  if (words.length >= 3 && !tokenLike.test(t)) return true;
  if (/\b(after|when|only|once|then|if|afterwards|before|after page loads|after login)\b/i.test(t)) return true;
  return false;
}
function safeFilename(filename) { return filename.replace(/[^a-zA-Z0-9._-]/g, '_'); }

// -------------------- ACTION PARSING (DEFAULT NONE) --------------------
function parseActionSpec(actionRaw) {
  if (!actionRaw || typeof actionRaw !== 'string' || !actionRaw.trim()) {
    return { type: 'none', actions: [] };
  }
  const v = actionRaw.trim();

  // function-like actions: actionName(arg1,arg2)
  const funcMatch = v.match(/^([a-zA-Z0-9_]+)\s*\((.*)\)$/);
  if (funcMatch) {
    const name = funcMatch[1].trim();
    const argsRaw = funcMatch[2].trim();
    const args = argsRaw ? argsRaw.split(/\s*,\s*/).map(a => a.trim()).filter(Boolean) : [];
    return { type: 'single', actions: [name], actionArgsInline: args };
  }

  if (v.includes('-')) {
    const parts = v.split('-').map(p => p.trim()).filter(Boolean);
    return { type: 'sequence', actions: parts };
  }
  if (/[,;|]/.test(v)) {
    const parts = v.split(/[,;|]+/).map(p => p.trim()).filter(Boolean);
    return { type: 'multiple', actions: parts };
  }
  return { type: 'single', actions: [v] };
}

// Flexible action-args parser: JSON, key=value pairs, or simple literal
function parseActionArgsFlexible(raw) {
  if (!raw || typeof raw !== 'string') return { parsed: null, raw: raw };
  const t = raw.trim();

  // Try JSON first
  const j = tryParseJSON(t);
  if (j !== null) return { parsed: j, raw: t };

  // key=value pairs separated by comma or semicolon: key1=val1,key2=val2
  if (/=/.test(t)) {
    const obj = {};
    t.split(/[,;]+/).map(p => p.trim()).filter(Boolean).forEach(pair => {
      const m = pair.match(/^([^=]+)=(.+)$/);
      if (m) {
        const k = m[1].trim();
        let v = m[2].trim();
        // strip wrapping quotes
        v = v.replace(/^['"]|['"]$/g, '');
        obj[k] = v;
      }
    });
    if (Object.keys(obj).length) return { parsed: obj, raw: t };
  }

  // bare literal like "alice" or text without key: return as value
  const bare = t.replace(/^['"]|['"]$/g, '');
  return { parsed: bare, raw: t };
}

// -------------------- Generic custom-object parser (fallback-smart) --------------------
function tryParseGenericCustomObject(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  // constructor call: var el = new Widget(...);
  const newCtorRe = trimmed.match(/^(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=?\s*new\s+([A-Za-z_$][\w$]*)\s*\(\s*([\s\S]*)\)\s*;?$/i);
  if (newCtorRe) {
    const logicalName = newCtorRe[1];
    const ctorName = newCtorRe[2];
    const ctorArgs = (newCtorRe[3] || '').trim();
    const byMatch = ctorArgs.match(/By\.\s*([A-Za-z0-9_]+)\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
    const cssMatch = ctorArgs.match(/['"]([^'"]+)['"]/);
    return {
      logicalName: logicalName || undefined,
      selectorType: 'customCtor',
      selector: byMatch ? byMatch[2] : (cssMatch ? cssMatch[1] : undefined),
      rawCustomLocator: trimmed,
      elementType: undefined,
      locator: byMatch ? { strategy: `By.${byMatch[1]}`, value: byMatch[2] } : undefined,
      parsedBy: 'fallback-smart',
      note: `constructor:${ctorName}`
    };
  }

  // function call that returns locator: x = Locator.of('...')
  const funcRe = trimmed.match(/^(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=?\s*([A-Za-z_$][\w$]*)\s*\(\s*(['"`][^'"]+['"`])\s*(?:,\s*(['"`][^'"]+['"`]))?/i);
  if (funcRe) {
    const logicalName = funcRe[1];
    const funcName = funcRe[2];
    const firstArg = (funcRe[3] || '').replace(/^['"`]|['"`]$/g, '');
    return {
      logicalName,
      selectorType: 'customFunc',
      selector: firstArg,
      rawCustomLocator: trimmed,
      parsedBy: 'fallback-smart',
      note: `func:${funcName}`
    };
  }

  // object literal / JSON-like block: { locator: { by: 'id', value: 'x' } }
  const objRe = trimmed.match(/\{[\s\S]*\}/);
  if (objRe) {
    const objText = objRe[0];
    try {
      const jsonish = objText.replace(/(['"])?([a-zA-Z0-9_]+)\1\s*:/g, '"$2":').replace(/'/g, '"');
      const parsed = JSON.parse(jsonish);
      if (parsed && parsed.locator && (parsed.locator.by || parsed.locator.value)) {
        return {
          logicalName: undefined,
          selectorType: 'customObjectLiteral',
          selector: parsed.locator.value || undefined,
          rawCustomLocator: trimmed,
          locator: parsed.locator,
          parsedBy: 'fallback-smart',
          parsedObject: parsed
        };
      } else {
        return {
          logicalName: undefined,
          selectorType: 'customObjectLiteral',
          selector: undefined,
          rawCustomLocator: trimmed,
          parsedBy: 'fallback-smart',
          parsedObject: parsed
        };
      }
    } catch (e) {
      // fall through
    }
  }

  // final minimal fallback
  return {
    logicalName: undefined,
    selectorType: 'customRaw',
    selector: undefined,
    rawCustomLocator: trimmed,
    elementType: undefined,
    parsedBy: 'fallback-smart'
  };
}

// -------------------- Smart parsing helpers --------------------
function smartParseCustomLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  function inferElementTypeFromName(nameOrSelector) {
    if (!nameOrSelector) return undefined;
    const s = String(nameOrSelector).toLowerCase();
    if (/\b(btn|button|login|submit)\b/.test(s)) return 'button';
    if (/\b(input|field|textbox|username|password|search|email)\b/.test(s)) return 'textfield';
    if (/\b(check|checkbox|chk)\b/.test(s)) return 'checkbox';
    if (/\b(select|dropdown|option|combo)\b/.test(s)) return 'select';
    if (/\b(radio)\b/.test(s)) return 'radio';
    if (/\b(label|lbl)\b/.test(s)) return 'label';
    if (/\b(img|image|logo)\b/.test(s)) return 'image';
    return 'general';
  }

  function parseTrailing(trailing) {
    let actionSpec = { type: 'none', actions: [] };
    let actionArgsRaw;
    let actionArgs;
    let customInstruction;
    if (!trailing) return { actionSpec, actionArgsRaw, actionArgs, customInstruction };

    // handle function-like action: actionName(arg1,arg2)
    const funcMatch = trailing.match(/^([a-zA-Z0-9_\-]+)\s*\(\s*([^\)]*)\s*\)\s*$/);
    if (funcMatch) {
      const name = funcMatch[1];
      const argsText = funcMatch[2] || '';
      actionSpec = parseActionSpec(name);
      // parse args text as CSV / key=value / json heuristic
      if (argsText.trim()) {
        const parsed = parseActionArgsFlexible(argsText);
        actionArgsRaw = parsed.raw;
        actionArgs = parsed.parsed;
      }
      return { actionSpec, actionArgsRaw, actionArgs, customInstruction };
    }

    // otherwise try split like "action, {json}" or "action key=val"
    const m = trailing.match(/^([^\{,;\n]+)([,\s;]+(.+))?$/s);
    if (m) {
      const actionPart = (m[1] || '').trim();
      const rest = (m[3] || '').trim();
      if (actionPart) {
        // if action looks like a word(s)
        if (/^[a-zA-Z0-9_\-]+$/.test(actionPart) || /[-,|]/.test(actionPart)) {
          actionSpec = parseActionSpec(actionPart);
          if (rest) {
            const parsed = parseActionArgsFlexible(rest);
            actionArgsRaw = parsed.raw;
            actionArgs = parsed.parsed;
          }
        } else {
          // not an action token: treat as instruction
          customInstruction = trailing;
          actionSpec = parseActionSpec('');
        }
      } else {
        if (looksLikeInstruction(trailing)) {
          customInstruction = trailing;
          actionSpec = parseActionSpec('');
        } else {
          actionSpec = parseActionSpec(trailing);
        }
      }
    } else {
      if (looksLikeInstruction(trailing)) {
        customInstruction = trailing;
        actionSpec = parseActionSpec('');
      } else {
        actionSpec = parseActionSpec(trailing);
      }
    }
    return { actionSpec, actionArgsRaw, actionArgs, customInstruction };
  }

  // detect common patterns: element.getAttribute('href'), element.getProperty('value'), .textContent, .innerText, .value
  const getPropRe = trimmed.match(/([A-Za-z_$][\w$]*)\.(getAttribute|getProperty|textContent|innerText|value)\s*\(\s*['"]?([^'"\)]*)['"]?\s*\)?\s*(.*)$/i);
  if (getPropRe) {
    const variable = getPropRe[1];
    const propCall = getPropRe[2];
    const propName = (getPropRe[3] || '').trim() || undefined;
    const trailing = (getPropRe[4] || '').trim();
    const parsedTrailing = parseTrailing(trailing);
    const actionName = (propCall === 'getAttribute' || propCall === 'getProperty') ? 'getProperty' : 'getText';
    const actionSpec = { type: 'single', actions: [actionName] };
    const actionArgs = propName ? { property: propName } : undefined;
    return {
      logicalName: variable,
      selectorType: undefined,
      selector: undefined,
      rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(variable),
      locator: undefined,
      actionSpec,
      actionArgsRaw: parsedTrailing.actionArgsRaw,
      actionArgs: Object.assign({}, actionArgs || {}, parsedTrailing.actionArgs || {}),
      customInstruction: parsedTrailing.customInstruction,
      parsedBy: 'getter-pattern'
    };
  }

  // Java Selenium assignment: var = driver.findElement(By.id("..."))
  const javaDriverRe = trimmed.match(/^([A-Za-z_$][\w$]*)\s*=\s*driver\.findElement\s*\(\s*By\.([A-Za-z0-9_]+)\s*\(\s*["'](.+?)["']\s*\)\s*\)\s*;?(.*)$/i);
  if (javaDriverRe) {
    const logicalName = javaDriverRe[1];
    const strategy = javaDriverRe[2];
    const value = javaDriverRe[3];
    const trailing = (javaDriverRe[4] || '').trim();
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailing);
    return {
      logicalName, selectorType: `By.${strategy}`, selector: value, rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(logicalName), locator: { strategy, value },
      actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'webdriver-assign-java'
    };
  }

  // Playwright locator assignment
  const pwRe = trimmed.match(/^(?:const|let|var)?\s*([A-Za-z_$][\w$]*)?\s*=?\s*page\.locator\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?(.*)$/i);
  if (pwRe) {
    const logicalName = pwRe[1] || undefined;
    const selector = pwRe[2];
    const trailing = (pwRe[3] || '').trim();
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailing);
    return {
      logicalName, selectorType: 'locator', selector, rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(logicalName || selector), locator: { strategy: 'locator', value: selector },
      actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'playwright-locator'
    };
  }

  // Puppeteer
  const pupRe = trimmed.match(/^(?:const|let|var)?\s*([A-Za-z_$][\w$]*)?\s*=?\s*(?:await\s+)?page\.\$(?:eval)?\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?(.*)$/i);
  if (pupRe) {
    const logicalName = pupRe[1] || undefined;
    const selector = pupRe[2];
    const trailing = (pupRe[3] || '').trim();
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailing);
    return {
      logicalName, selectorType: 'css', selector, rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(logicalName || selector), locator: { strategy: 'css', value: selector },
      actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'puppeteer-handle'
    };
  }

  // Cypress
  const cypressRe = trimmed.match(/^(?:const|let|var)?\s*([A-Za-z_$][\w$]*)?\s*=?\s*cy\.get\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?(.*)$/i);
  if (cypressRe) {
    const logicalName = cypressRe[1] || undefined;
    const selector = cypressRe[2];
    const trailing = (cypressRe[3] || '').trim();
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailing);
    return {
      logicalName, selectorType: 'css', selector, rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(logicalName || selector), locator: { strategy: 'css', value: selector },
      actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'cypress-get'
    };
  }

  // automationObject pattern (custom)
  const aoMatch = trimmed.match(/automationObject\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+automationobject\s*\(\s*([^\)]*)\)/i);
  if (aoMatch) {
    const selectorPart = trimmed;
    const logicalName = aoMatch[1];
    const typeMatch = selectorPart.match(/type\.([A-Za-z0-9_]+)/i);
    const elementType = typeMatch ? typeMatch[1].toLowerCase() : undefined;
    const byMatch = selectorPart.match(/By\.\s*([A-Za-z0-9_]+)\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
    const locator = byMatch ? { strategy: byMatch[1], value: byMatch[2] } : undefined;
    const trailingIdx = trimmed.indexOf(');');
    const trailing = trailingIdx !== -1 ? trimmed.slice(trailingIdx + 2).trim() : '';
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailing);
    return {
      logicalName, selectorType: 'customObject', selector: selectorPart, rawCustomLocator: selectorPart,
      elementType, locator, actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'automationobject'
    };
  }

  // By.* fallback
  const byAny = trimmed.match(/By\.\s*([A-Za-z0-9_]+)\s*\(\s*["'](.+?)["']\s*\)/i);
  if (byAny) {
    const strategy = byAny[1];
    const value = byAny[2];
    const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing('');
    return {
      logicalName: undefined, selectorType: `By.${strategy}`, selector: value, rawCustomLocator: trimmed,
      elementType: inferElementTypeFromName(value), locator: { strategy, value },
      actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'by-any'
    };
  }

  // Try generic fallback-smart heuristics
  const generic = tryParseGenericCustomObject(trimmed);
  if (generic) return generic;

  // fallback raw-unparsed
  const trailingSplit = trimmed.split(/\s{2,}|\s*;\s*/);
  const trailingGuess = (trailingSplit.length > 1) ? trailingSplit.slice(1).join(' ').trim() : '';
  const { actionSpec, actionArgsRaw, actionArgs, customInstruction } = parseTrailing(trailingGuess);
  return {
    logicalName: undefined, selectorType: undefined, selector: trimmed, rawCustomLocator: trimmed,
    elementType: undefined, locator: undefined, actionSpec, actionArgsRaw, actionArgs, customInstruction, parsedBy: 'raw-unparsed'
  };
}

// -------------------- parse-preview endpoint --------------------
app.post('/api/parse-preview', (req, res) => {
  try {
    const body = req.body || {};
    const framework = (body.framework || 'Playwright').toString();
    const elementsRaw = (body.elementsRaw || '').toString();
    if (elementsRaw.length > 50_000) return res.status(413).json({ ok: false, error: 'elementsRaw too large' });

    const lines = elementsRaw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

    const parsedArr = lines.map((line) => {
      const parts = line.split(/[,;|\t]+/).map(p => p.trim()).filter(Boolean);
      let parsed = null;

      if (parts.length >= 4) {
        const [name, selectorType, selector, elementType, actionRaw, actionArgsRaw] = parts;
        let customInstruction;
        let parsedActionSpec;
        if (!actionRaw || actionRaw.trim() === '') parsedActionSpec = parseActionSpec('');
        else if (looksLikeInstruction(actionRaw)) { parsedActionSpec = parseActionSpec(''); customInstruction = actionRaw.trim(); }
        else parsedActionSpec = parseActionSpec(actionRaw || '');

        // parse actionArgs flexibly
        const parsedArgs = parseActionArgsFlexible(actionArgsRaw || '');
        let parsedActionArgs = parsedArgs.parsed;
        const actionArgsRawFinal = parsedArgs.raw;

        // contextual default for select -> selectByValue when empty
        const et = (elementType || '').toString().toLowerCase();
        if (et === 'select' && parsedActionSpec && Array.isArray(parsedActionSpec.actions) && parsedActionSpec.actions.length === 0) {
          parsedActionSpec = { type: 'single', actions: ['selectByValue'] };
        }

        parsed = {
          rawLine: line,
          logicalName: name || undefined,
          selectorType: selectorType || undefined,
          selector: selector || undefined,
          rawCustomLocator: (selectorType && String(selectorType).toLowerCase() === 'customobject') ? selector : undefined,
          elementType: elementType || undefined,
          actionSpec: parsedActionSpec,
          actionArgsRaw: actionArgsRawFinal || undefined,
          actionArgs: parsedActionArgs || undefined,
          customInstruction,
          parsedBy: 'structured'
        };
      } else {
        // custom framework or best-effort smart parse
        if (String(framework).toLowerCase() === 'custom') {
          const smart = smartParseCustomLine(line);
          if (smart) {
            // contextual default for select
            if ((smart.elementType || '').toString().toLowerCase() === 'select'
                && smart.actionSpec && Array.isArray(smart.actionSpec.actions) && smart.actionSpec.actions.length === 0) {
              smart.actionSpec = { type: 'single', actions: ['selectByValue'] };
            }
            parsed = {
              rawLine: line,
              logicalName: smart.logicalName,
              selectorType: smart.selectorType,
              selector: smart.selector,
              rawCustomLocator: smart.rawCustomLocator,
              elementType: smart.elementType,
              locator: smart.locator,
              actionSpec: smart.actionSpec,
              actionArgsRaw: smart.actionArgsRaw,
              actionArgs: smart.actionArgs || undefined,
              customInstruction: smart.customInstruction,
              parsedBy: smart.parsedBy
            };
          } else {
            parsed = {
              rawLine: line,
              logicalName: undefined,
              selectorType: 'customObject',
              selector: line,
              rawCustomLocator: line,
              elementType: undefined,
              actionSpec: parseActionSpec(''),
              actionArgs: undefined,
              customInstruction: undefined,
              parsedBy: 'raw-unparsed'
            };
          }
        } else {
          const simpleParts = line.split(/[,;|\t]+/).map(p => p.trim()).filter(Boolean);
          parsed = {
            rawLine: line,
            logicalName: simpleParts[0] || undefined,
            selectorType: simpleParts[1] || undefined,
            selector: simpleParts[2] || undefined,
            elementType: simpleParts[3] || undefined,
            actionSpec: parseActionSpec(simpleParts[4] || ''),
            actionArgs: undefined,
            customInstruction: undefined,
            parsedBy: 'best-effort'
          };
          if ((parsed.elementType || '').toString().toLowerCase() === 'select'
              && parsed.actionSpec && Array.isArray(parsed.actionSpec.actions) && parsed.actionSpec.actions.length === 0) {
            parsed.actionSpec = { type: 'single', actions: ['selectByValue'] };
          }
        }
      }

      if (!parsed.actionSpec) parsed.actionSpec = parseActionSpec('');
      return parsed;
    });

    return res.json({ ok: true, parsed: parsedArr });
  } catch (err) {
    logger.error('parse-preview error: ' + (err && err.message));
    return res.status(500).json({ ok: false, error: 'parse error' });
  }
});

// -------------------- Prompt Builder --------------------
function buildPromptFromPayload(data = {}) {
  const out = [];
  out.push('You are GitHub Copilot. Generate production-ready methods (only code + brief comments) to interact with web elements.');
  out.push('Output only code and concise method-level comments. Do NOT include long prose or explanation paragraphs.');
  out.push('Include short JSDoc or language-appropriate doc, explicit waiting, retries where appropriate, helpful error messages, and one-line usage examples.');

  const framework = (data.framework || 'Playwright').toString().trim();
  if (data.instructions && typeof data.instructions === 'string' && data.instructions.trim()) out.push('\nUser notes: ' + data.instructions.trim());

  const customPaths = parseMultiPaths(data.customPaths || '');
  if (customPaths.length) {
    out.push('');
    out.push('Custom dependency references (include imports/require lines):');
    customPaths.forEach((p) => out.push(`- ${p}`));
    out.push('');
  }

  out.push('');
  out.push('Action interpretation rules:');
  out.push('- comma/semicolon/pipe separated actions (isDisplayed,click) => generate separate independent methods.');
  out.push('- hyphen-separated actions (isDisplayed-click) => generate ONE method performing actions in order with checks/waits.');
  out.push('- function-style actions supported: actionName(arg1,arg2) e.g. type(\"alice\") or verifyProperty(\"innerText\",\"Hello\").');
  out.push('- Support common actions: click, type, getText/get_text, getProperty, getAttribute, isDisplayed/is_visible, selectByValue/selectByText, hover, clear, submit, getAttribute, isEnabled, check/uncheck, exists, scrollIntoView, focus, blur, isSelected.');
  out.push('- Verification actions: verifyText, verifyProperty, verifyAttribute — these should compare actual vs expected value and either return boolean or throw/assert with clear message.');
  out.push('');
  out.push('Typing & verification rules (VERY IMPORTANT):');
  out.push('- If actionArgs include a literal for typing (e.g., {\"text\":\"alice\"}) or function-style literal, DO NOT hardcode it inside the method body. Generate a method parameter and show an example call that passes the literal.');
  out.push('- For verify* actions: if an expected value is provided, generate an assert/verification; if not provided, generate a getter method and clearly comment that the caller must supply the expected value.');
  out.push('- For getProperty/getAttribute/getText: return the retrieved value and show usage examples (e.g., const value = await getXxx()).');

  const raw = String(data.elementsRaw || '').trim();
  const elementLines = raw ? raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
  if (elementLines.length === 0) {
    out.push('No elements provided. Generate a sample method for a test button (#sample) using the selected framework.');
    return out.join('\n');
  }

  // Build groups: lines between braces { ... } become one composite group; ungrouped lines are single groups
  const groups = [];
  let collecting = false;
  let currentGroup = [];

  for (const line of elementLines) {
    if (/^\s*\{\s*$/.test(line)) {
      collecting = true;
      currentGroup = [];
      continue;
    }
    if (/^\s*\}\s*$/.test(line)) {
      if (collecting && currentGroup.length) groups.push(currentGroup.slice());
      collecting = false;
      currentGroup = [];
      continue;
    }
    if (collecting) {
      currentGroup.push(line);
    } else {
      groups.push([line]);
    }
  }
  if (collecting && currentGroup.length) groups.push(currentGroup.slice());
  if (groups.length === 0) elementLines.forEach(line => groups.push([line]));

  groups.forEach((group, gi) => {
    if (!Array.isArray(group) || group.length === 0) return;

    if (group.length === 1) {
      const line = group[0];
      out.push(`\nElement ${gi + 1}:`);
      out.push(`- rawLine: ${line}`);

      const parts = line.split(/[,;|\t]+/).map(p => p.trim()).filter(Boolean);
      if (parts.length >= 4) {
        const [name, selectorType, selector, elementType, actionRaw, actionArgsRaw] = parts;
        let parsedActionSpec = parseActionSpec(actionRaw || '');
        const parsedArgs = parseActionArgsFlexible(actionArgsRaw || '');
        const parsedActionArgs = parsedArgs.parsed;

        if (name) out.push(`- logicalName: ${name}`);
        if (selectorType) out.push(`- selectorType: ${selectorType}`);
        if (selector) out.push(`- selector: ${selector}`);
        if (elementType) out.push(`- elementType: ${elementType}`);

        if ((elementType || '').toString().toLowerCase() === 'select'
            && parsedActionSpec && Array.isArray(parsedActionSpec.actions) && parsedActionSpec.actions.length === 0) {
          parsedActionSpec = { type: 'single', actions: ['selectByValue'] };
        }

        if (parsedActionSpec) out.push(`- actionSpec: type=${parsedActionSpec.type} | actions=[${parsedActionSpec.actions.join(', ')}]`);
        if (parsedActionArgs !== undefined) out.push(`- actionArgs: ${JSON.stringify(parsedActionArgs)}`);
        out.push(`- parsedBy: structured`);

        // Special guidance for getters / verifiers
        const actNames = (parsedActionSpec.actions || []).map(String);
        const hasVerify = actNames.some(a => /^verify/i.test(a));
        const hasGet = actNames.some(a => /get(text|property|attribute)|getProperty|getAttribute/i.test(a));
        if (hasVerify) {
          out.push('Instruction: This is a verification action. Generate a method that asserts the expected value (if provided) or returns boolean and include clear failure messages.');
        } else if (hasGet) {
          out.push('Instruction: This is a getter action. Generate a method that returns the property/text value and an example usage.');
        }

      } else {
        const smart = smartParseCustomLine(line);
        if (smart) {
          if (smart.logicalName) out.push(`- logicalName: ${smart.logicalName}`);
          if (smart.selectorType) out.push(`- selectorType: ${smart.selectorType}`);
          if (smart.selector) out.push(`- selector: ${smart.selector}`);
          if (smart.rawCustomLocator) out.push(`- rawCustomLocator: ${smart.rawCustomLocator}`);
          if (smart.elementType) out.push(`- elementType: ${smart.elementType}`);
          if (smart.locator) out.push(`- locator: ${JSON.stringify(smart.locator)}`);
          if (smart.actionSpec) out.push(`- actionSpec: type=${smart.actionSpec.type} | actions=[${smart.actionSpec.actions.join(', ')}]`);
          if (smart.actionArgs) out.push(`- actionArgs: ${JSON.stringify(smart.actionArgs)}`);
          if (smart.customInstruction) out.push(`Instruction: ${smart.customInstruction}`);
          out.push(`- parsedBy: ${smart.parsedBy}`);

          if (smart.parsedBy === 'fallback-smart' || smart.parsedBy === 'raw-unparsed') {
            out.push('');
            out.push(`Instruction: The original element line could not be fully parsed. Use the provided raw locator object exactly as given:`);
            out.push(`- rawCustomLocator: ${smart.rawCustomLocator || line}`);
            if (smart.logicalName) out.push(`- variable name available: ${smart.logicalName}`);
            out.push('Guidance: Reuse existing helper methods if available or pass this object/locator directly to the framework-specific selector (e.g., driver.findElement(...) or page.locator(...)).');
            out.push('Return: A method that uses the raw locator as-is and performs the requested actions (or none if actions are not provided). Include an example call demonstrating usage.');
            out.push('');
          }
        } else {
          out.push('- parsedBy: raw-unparsed');
          out.push('');
          out.push('Instruction: The line was not parseable. Include the raw locator in the prompt and instruct Copilot to use it directly.');
          out.push(`- rawCustomLocator: ${line}`);
          out.push('Return: A method that uses the provided raw locator as-is (show example usage).');
          out.push('');
        }
      }

      const fw = framework.toLowerCase();
      if (fw === 'selenium') out.push('Instruction: Generate Java Selenium Page Object style method (WebDriverWait, ExpectedConditions).');
      else if (fw === 'cypress') out.push('Instruction: Generate Cypress JS function/command using cy.get and should assertions.');
      else if (fw === 'playwright') out.push('Instruction: Generate Playwright async method with page.locator and await expect(...).toBeVisible().');
      else if (fw === 'puppeteer') out.push('Instruction: Generate Puppeteer async function using page.waitForSelector and elementHandle.');
      else if (fw === 'robot framework') out.push('Instruction: Generate Robot Framework keyword and example usage.');
      else if (fw === 'custom') out.push('Instruction: Use provided custom locator objects exactly as given and reuse variable names if present.');

      out.push('Return: ONE method for this element with appropriate waits, docstring and an example usage.');
      out.push('---');
    } else {
      out.push(`\nGroup ${gi + 1}: composite of ${group.length} elements`);
      group.forEach((line, idx) => out.push(`- Element ${idx + 1}: ${line}`));
      out.push('Instruction: Combine all listed elements into ONE composite method that performs actions on each element in sequence.');
      out.push('Guidance: For each element, perform visibility/wait checks before acting, handle failures with clear errors, and ensure the overall method returns meaningful status or throws on fatal errors.');
      out.push('Typing rule: if any element uses type action with a literal value, generate the composite method with parameters for each such input (or a single parameter object). Show an example call passing literals.');
      out.push('Return: ONE method that contains the sequential logic for all elements, with embedded checks and short comments for each step.');
      out.push('---');
    }
  });

  out.push('');
  out.push('Output format requirements (CRITICAL):');
  out.push('- Produce only code blocks and minimal method-level comments; do NOT produce long explanatory paragraphs.');
  out.push('- Use idiomatic style for the selected framework and language.');
  out.push('- Include necessary imports/require statements when referencing customPaths or framework libs.');
  out.push('- For "type" actions: prefer method parameters and include example calls that pass any provided literal.');
  out.push('- For "verify" actions: generate an assert/throw or return boolean; include helpful failure messages.');
  out.push('- Keep implementations concise but production-ready (waits, try/catch, helpful errors).');

  return out.join('\n');
}

// -------------------- WebSocket handling --------------------
const ALLOWED_WS_ORIGINS = (process.env.ALLOWED_WS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

server.on('upgrade', (request, socket, head) => {
  const origin = request.headers.origin;
  if (ALLOWED_WS_ORIGINS.length && origin && !ALLOWED_WS_ORIGINS.includes(origin)) {
    logger.warn(`WS connection rejected from origin: ${origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', (ws, req) => {
  logger.info('WebSocket client connected: ' + (req && req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown'));
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(String(msg));
      if (data.type === 'buildPrompt') {
        const prompt = buildPromptFromPayload(data.data || {});
        ws.send(JSON.stringify({ type: 'promptResult', prompt }));
        logger.debug('Prompt sent to WS client');
      } else {
        ws.send(JSON.stringify({ type: 'error', message: 'unknown message type' }));
      }
    } catch (err) {
      logger.error('WS message error: ' + (err && err.message));
      try { ws.send(JSON.stringify({ type: 'error', message: 'invalid payload' })); } catch (_) {}
    }
  });

  ws.on('close', () => logger.info('WebSocket client disconnected'));
  ws.on('error', (e) => logger.warn('WS client error: ' + (e && e.message)));
});

// heartbeat
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(() => {}); } catch (_) {}
  });
}, 30_000);

// -------------------- Prompts file endpoints --------------------
app.post('/api/prompts', (req, res) => {
  try {
    const { framework = 'unknown', prompt } = req.body || {};
    if (!prompt || typeof prompt !== 'string') return res.status(400).json({ error: 'prompt (string) is required' });
    if (prompt.length > 200_000) return res.status(413).json({ error: 'prompt too large' });

    const safeFramework = sanitizeFrameworkName(framework);
    const filename = `${safeFramework}_${formatDateIST(new Date())}.txt`;
    const filepath = path.join(PROMPTS_DIR, safeFilename(filename));

    fs.writeFileSync(filepath, prompt, { encoding: 'utf8' });
    logger.info(`Prompt saved: ${filename}`);
    return res.status(201).json({ ok: true, filename });
  } catch (err) {
    logger.error('Error saving prompt: ' + (err && err.message));
    return res.status(500).json({ error: 'failed to save prompt' });
  }
});

app.get('/api/prompts', (req, res) => {
  try {
    const files = fs.readdirSync(PROMPTS_DIR)
      .filter(f => f.endsWith('.txt'))
      .map(f => {
        const stat = fs.statSync(path.join(PROMPTS_DIR, f));
        return { name: f, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_PROMPTS_LIST)
      .map(f => ({ name: f.name }));

    return res.json({ ok: true, files });
  } catch (err) {
    logger.error('Error listing prompts: ' + (err && err.message));
    return res.status(500).json({ error: 'failed to list prompts' });
  }
});

app.get('/api/prompts/:filename', (req, res) => {
  const fn = req.params.filename;
  const p = path.join(PROMPTS_DIR, fn);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'not found' });
  if (PROMPT_DOWNLOAD_TOKEN) {
    const token = req.headers['x-prompt-token'] || req.query.token;
    if (token !== PROMPT_DOWNLOAD_TOKEN) return res.status(403).json({ error: 'forbidden' });
  }
  return res.download(p, fn, (err) => { if (err) logger.error('Download error: ' + (err && err.message)); });
});

// -------------------- Graceful shutdown & error handling --------------------
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    logger.error(`Port ${PORT} is already in use. Another instance may be running.`);
    process.exit(1);
  } else {
    logger.error('Server error: ' + (err && err.message));
  }
});

process.on('SIGINT', () => {
  logger.info('SIGINT received, shutting down');
  clearInterval(interval);
  wss.close(() => logger.info('WSS closed'));
  server.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down');
  clearInterval(interval);
  wss.close(() => logger.info('WSS closed'));
  server.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

server.listen(PORT, () => {
  logger.info(`Server listening on http://localhost:${PORT} (env=${NODE_ENV})`);
});
