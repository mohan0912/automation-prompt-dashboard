// public/app.js — Enterprise-ready client (inline examples + tooltip + WS + API integration)
(() => {
  // Elements
  const frameworkEl = document.getElementById('framework');
  const customPathWrap = document.getElementById('customPathWrap');
  const customPathsEl = document.getElementById('customPaths');
  const elementsRawEl = document.getElementById('elementsRaw');
  const instructionsEl = document.getElementById('instructions');
  const previewBtn = document.getElementById('previewBtn');
  const generateBtn = document.getElementById('generate');
  const copyBtn = document.getElementById('copyBtn');
  const saveBtn = document.getElementById('saveBtn');
  const previewArea = document.getElementById('previewArea');
  const promptBox = document.getElementById('promptBox');
  const savedListEl = document.getElementById('savedList');
  const examplesDiv = document.getElementById('examples');
  const formatInfoBtn = document.getElementById('formatInfo');
  const formatTooltip = document.getElementById('formatTooltip');
  const toolTipContent = document.getElementById('toolTipContent');
  const wsStatus = document.getElementById('wsStatus');

  // --- Helper utilities ---
  const ESC = (s='') => String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

  function showAlert(msg) {
    // tiny accessible alert (fallback to alert)
    try { alert(msg); } catch (e) { console.warn('Alert failed', e); }
  }

  // debounce utility
  function debounce(fn, wait=250) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(()=>fn(...args), wait); };
  }

  // Fetch with timeout using AbortController
  async function fetchWithTimeout(url, opts = {}, timeout = 10_000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { ...opts, signal: controller.signal });
      clearTimeout(id);
      return res;
    } catch (err) {
      clearTimeout(id);
      throw err;
    }
  }

  // Provide framework-specific examples and placeholders
  function getFrameworkExamples(framework) {
    switch ((framework || '').toLowerCase()) {
      case 'selenium':
        return {
          html: `<pre>
/* Selenium (Java) - Page Object style */
loginButton;css;#login-btn;button;click
username;id;username;textfield;type;{"text":"alice"}
keepMe;xpath;//input[@type='checkbox'];checkbox;isDisplayed,click
submitBtn;css;#submit;button;isDisplayed-click
</pre>
<p class="muted">Notes: Use WebDriverWait and ExpectedConditions. For type actions accept parameters rather than hardcoding values.</p>`
        };
      case 'cypress':
        return {
          html: `<pre>
/* Cypress (JS) */
loginButton;css;#login-btn;button;click
username;data-test;input-username;textfield;type;{"text":"bob"}
countrySelect;css;select#country;select;select;{"value":"IN"}
</pre><p class="muted">Notes: Produce cy.get(...).should(...) usage.</p>`
        };
      case 'playwright':
        return {
          html: `<pre>
/* Playwright (TS/JS) */
loginButton;css;#login-btn;button;click
username;id;username;textfield;type;{"text":"charlie"}
submitBtn;css;#submit;button;isDisplayed-click
</pre><p class="muted">Notes: Prefer page.locator and await expect(...).toBeVisible().</p>`
        };
      case 'puppeteer':
        return {
          html: `<pre>
/* Puppeteer (JS) */
loginButton;css;#login-btn;button;click
username;id;username;textfield;type;{"text":"dave"}
</pre><p class="muted">Notes: Use page.waitForSelector and elementHandle.</p>`
        };
      case 'robot framework':
        return {
          html: `<pre>
/* Robot Framework */
Login Button;css=#login-btn;button;click
Username Field;id=username;textfield;type;{"text":"eve"}
Submit;css=#submit;button;isDisplayed-click
</pre><p class="muted">Notes: Generate Robot keywords (SeleniumLibrary/Browser).</p>`
        };
      case 'custom':
        return {
          html: `<pre>
/* Custom */
automationObject obj = new automationobject(obj, type.button, By.id("btn1")); isDisplayed-click
automationObject input = new automationobject(input, type.textfield, By.id("username")); type,{"text":"alice"}
driverElem = driver.findElement(By.id("login")); isDisplayed-click
</pre><p class="muted">Notes: Provide raw object lines; server will attempt to smart-parse or include raw object as fallback.</p>`
        };
      default:
        return {
          html: `<pre>
loginButton;css;#login-btn;button;click
username;id;username;textfield;type;{"text":"bob"}
</pre>`
        };
    }
  }

  // Update UI based on framework selection (synchronize tooltip + inline examples)
  function updateFrameworkUI() {
    const fw = (frameworkEl.value || 'Playwright');
    const ex = getFrameworkExamples(fw);
    // set both inline examples and tooltip content so they stay in sync
    toolTipContent.innerHTML = ex.html;
    examplesDiv.innerHTML = ex.html;
    customPathWrap.style.display = (fw.toLowerCase() === 'custom') ? 'block' : 'none';
    elementsRawEl.placeholder = fw.toLowerCase() === 'custom'
      ? 'Paste raw custom locator/object lines (one per line)'
      : 'Paste structured lines: name;selectorType;selector;elementType;action;actionArgsJSON';
  }

  frameworkEl.addEventListener('change', updateFrameworkUI);
  updateFrameworkUI();

  // Tooltip behavior
  formatInfoBtn && formatInfoBtn.addEventListener('click', () => {
    const open = formatTooltip.getAttribute('aria-hidden') === 'false';
    formatTooltip.setAttribute('aria-hidden', (!open).toString());
    formatTooltip.classList.toggle('visible', !open);
    formatInfoBtn.setAttribute('aria-expanded', (!open).toString());
  });
  document.addEventListener('click', (ev) => {
    if (!formatInfoBtn.contains(ev.target) && !formatTooltip.contains(ev.target)) {
      formatTooltip.setAttribute('aria-hidden', 'true');
      formatTooltip.classList.remove('visible');
      formatInfoBtn.setAttribute('aria-expanded', 'false');
    }
  });

  // --- WebSocket with reconnect/backoff + status ---
  let ws = null;
  let wsBackoff = 500;
  function setWsStatus(s) { wsStatus.textContent = `(WS: ${s})`; }

  function connectWs() {
    try {
      const proto = (location.protocol === 'https:') ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host);
      setWsStatus('connecting...');
      ws.addEventListener('open', () => {
        wsBackoff = 500;
        setWsStatus('connected');
        console.debug('WS open');
      });
      ws.addEventListener('close', () => {
        setWsStatus('closed — reconnecting');
        console.debug('WS closed — will reconnect', wsBackoff);
        setTimeout(connectWs, wsBackoff);
        wsBackoff = Math.min(10000, Math.floor(wsBackoff * 1.6));
      });
      ws.addEventListener('error', (e) => {
        setWsStatus('error');
        console.error('WS error', e);
        try { ws.close(); } catch (_) {}
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'promptResult') {
            promptBox.textContent = msg.prompt || '(empty)';
          } else if (msg.type === 'error') {
            promptBox.textContent = 'Error: ' + (msg.message || 'unknown');
          }
        } catch (err) {
          console.error('WS parse message', err);
        }
      });
    } catch (err) {
      console.error('WS connect failed', err);
      setTimeout(connectWs, wsBackoff);
    }
  }
  connectWs();

  // Debounced preview to avoid accidental rapid calls
  const debouncedPreview = debounce(async () => {
    previewArea.innerHTML = '(loading preview...)';
    try {
      const res = await fetchWithTimeout('/api/parse-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ framework: frameworkEl.value, elementsRaw: elementsRawEl.value })
      }, 8000);
      if (!res.ok) {
        const err = await res.json().catch(()=>({error:'parse failed'}));
        previewArea.innerHTML = `<div class="error">Parse failed: ${ESC(err.error||err.message||res.statusText)}</div>`;
        return;
      }
      const j = await res.json();
      if (!j.ok) {
        previewArea.innerHTML = `<div class="error">Parse error: ${ESC(j.error)}</div>`;
        return;
      }
      renderPreviewTable(j.parsed || []);
    } catch (err) {
      previewArea.innerHTML = `<div class="error">Preview request failed: ${ESC(err && err.message)}</div>`;
    }
  }, 300);

  previewBtn.addEventListener('click', debouncedPreview);

  function renderPreviewTable(parsed) {
    if (!Array.isArray(parsed) || parsed.length === 0) {
      previewArea.innerHTML = '<div class="muted">(no parsed lines)</div>';
      return;
    }
    const table = document.createElement('table');
    table.className = 'preview-table';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th>#</th><th>rawLine</th><th>logicalName</th><th>selectorType</th><th>selector</th><th>elementType</th><th>actions</th><th>actionArgs</th><th>parsedBy</th><th>instruction</th></tr>';
    const tbody = document.createElement('tbody');
    parsed.forEach((p, i) => {
      const actions = p.actionSpec && Array.isArray(p.actionSpec.actions) ? p.actionSpec.actions.join(', ') : '';
      const actionArgs = p.actionArgs ? JSON.stringify(p.actionArgs) : (p.actionArgsRaw || '');
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${i+1}</td>
        <td class="mono">${ESC(p.rawLine||'')}</td>
        <td>${ESC(p.logicalName||'')}</td>
        <td>${ESC(p.selectorType||'')}</td>
        <td class="mono">${ESC(p.selector||'')}</td>
        <td>${ESC(p.elementType||'')}</td>
        <td>${ESC(actions)}</td>
        <td class="mono">${ESC(actionArgs)}</td>
        <td>${ESC(p.parsedBy||'')}</td>
        <td>${ESC(p.customInstruction||'')}</td>`;
      tbody.appendChild(tr);
    });
    table.appendChild(thead);
    table.appendChild(tbody);
    previewArea.innerHTML = '';
    previewArea.appendChild(table);
  }

  // Generate prompt via WebSocket
  generateBtn.addEventListener('click', () => {
    const payload = {
      framework: frameworkEl.value,
      customPaths: customPathsEl.value || '',
      instructions: instructionsEl.value || '',
      elementsRaw: elementsRawEl.value || ''
    };
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showAlert('WebSocket not connected — please wait a moment and try again.');
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'buildPrompt', data: payload }));
      promptBox.textContent = '(building prompt...)';
    } catch (err) {
      promptBox.textContent = 'Send failed: ' + (err && err.message);
    }
  });

  // Copy prompt to clipboard
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(promptBox.textContent || '');
      showAlert('Prompt copied to clipboard');
    } catch (err) {
      showAlert('Copy failed');
    }
  });

  // Save prompt to server (server will name file)
  saveBtn.addEventListener('click', async () => {
    const prompt = promptBox.textContent || '';
    if (!prompt.trim()) return showAlert('No prompt to save');
    try {
      const res = await fetchWithTimeout('/api/prompts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ framework: frameworkEl.value, prompt })
      }, 8000);
      const j = await res.json();
      if (res.ok && j.ok) {
        showAlert('Saved as ' + (j.filename || 'unknown'));
        loadSavedList();
      } else {
        showAlert('Save failed: ' + (j.error || JSON.stringify(j)));
      }
    } catch (err) {
      showAlert('Save request failed: ' + (err && err.message));
    }
  });

  // Load saved prompts list
  async function loadSavedList() {
    try {
      const res = await fetchWithTimeout('/api/prompts', { method: 'GET' }, 5000);
      if (!res.ok) {
        savedListEl.textContent = '(failed to load)';
        return;
      }
      const j = await res.json();
      if (!j.ok || !Array.isArray(j.files)) {
        savedListEl.textContent = '(none)';
        return;
      }
      if (j.files.length === 0) {
        savedListEl.textContent = '(none)';
        return;
      }
      savedListEl.innerHTML = '';
      j.files.forEach(f => {
        const row = document.createElement('div');
        row.className = 'saved-file';
        const span = document.createElement('span');
        span.className = 'mono';
        span.textContent = f.name;
        row.appendChild(span);
        savedListEl.appendChild(row);
      });
    } catch (err) {
      savedListEl.textContent = '(failed to load)';
      console.error(err);
    }
  }

  // Initial load
  loadSavedList();

  // small debug helper: ctrl+g to re-connect WS
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && ev.key.toLowerCase() === 'g') {
      try { ws && ws.close(); } catch (_) {}
      connectWs();
    }
  });

  // Expose connectWs again for the debug helper
  function connectWs() {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    try {
      const proto = (location.protocol === 'https:') ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host);
      setWsStatus('connecting...');
      ws.addEventListener('open', () => { setWsStatus('connected'); });
      ws.addEventListener('close', () => { setWsStatus('closed'); setTimeout(connectWs, 800); });
      ws.addEventListener('error', (e) => { setWsStatus('error'); console.error(e); });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'promptResult') promptBox.textContent = msg.prompt || '';
        } catch (e) { console.error(e); }
      });
    } catch (e) {
      console.error('WS connect error', e);
      setWsStatus('error');
    }
  }
  // initial connect
  connectWs();

})();
