# Automation Prompt Dashboard

A small **enterprise-ready** Node + Express + WebSocket app that helps build high-quality prompts for GitHub Copilot / LLMs to generate production-ready element-interaction methods for multiple automation frameworks:

* Selenium (Java)
* Playwright (JS/TS)
* Cypress (JS)
* Puppeteer (JS)
* Robot Framework
* Custom frameworks (user-supplied locator objects / jars / helper classes)

---

## 📂 Project Structure

```
automation-prompt-dashboard/
├─ prompts/
│  └─ playwright_2025-11-09_21-55-38.txt
├─ public/
│  ├─ app.js
│  ├─ index.html
│  └─ styles.css
├─ scripts/
│  └─ check-env.js
├─ package-lock.json
├─ package.json
└─ server.js
```

---

## 🚀 Overview

* **UI:** A clean, interactive dashboard served from `/public` to paste element definitions (one per line, or grouped with `{ ... }`).
* **Parse API:** `/api/parse-preview` returns structured JSON for input preview.
* **Prompt generation:** via WebSocket (`buildPrompt`) — returns complete Copilot/LLM prompt text.
* **Prompt saving:** `/api/prompts` stores generated prompts in `prompts/` with timestamped filenames.
* **Smart parsing:** supports structured inputs, framework-specific patterns, fallback heuristics, and composite `{}` grouping.

---

## ⚙️ Requirements

* Node.js **v18+**
* npm or yarn
* Optional (dev): `nodemon`

---

## 🧩 Setup

```bash
# Install dependencies
npm install

# Run in production
npm start

# Run in development (auto restart)
npm run dev
```

If you see `EADDRINUSE`, the port is in use. Stop the other process or change `PORT`.

---

## ⚙️ Environment Variables

| Variable                | Description                                | Default      |
| ----------------------- | ------------------------------------------ | ------------ |
| `PORT`                  | HTTP port                                  | `3000`       |
| `NODE_ENV`              | `production` or `development`              | `production` |
| `PROMPTS_DIR`           | Directory for saved prompts                | `./prompts`  |
| `PROMPT_DOWNLOAD_TOKEN` | Optional download protection token         | (none)       |
| `ALLOWED_WS_ORIGINS`    | Comma-separated list of allowed WS origins | (none)       |
| `MAX_PROMPTS_LIST`      | Max saved prompts to list                  | `200`        |

---

## 🧠 API Reference

### `POST /api/parse-preview`

Parse the input lines into structured JSON.

**Body**

```json
{
  "framework": "Playwright",
  "elementsRaw": "loginBtn;css;#login;button;click\\nusername;id;username;textfield;type;{\"text\":\"alice\"}"
}
```

**Response**

```json
{
  "ok": true,
  "parsed": [
    {
      "logicalName": "loginBtn",
      "selectorType": "css",
      "selector": "#login",
      "elementType": "button",
      "actionSpec": { "type": "single", "actions": ["click"] },
      "parsedBy": "structured"
    },
    {
      "logicalName": "username",
      "selectorType": "id",
      "selector": "username",
      "elementType": "textfield",
      "actionSpec": { "type": "single", "actions": ["type"] },
      "actionArgs": { "text": "alice" }
    }
  ]
}
```

**Key Notes**

* Default action = **none** (no `click`).
* If `elementType` is `select` and no action, defaults to `selectByValue`.
* Supports:

  * `name;selectorType;selector;elementType;action;actionArgs`
  * Common patterns:

    * `driver.findElement(By.id("..."))`
    * `page.locator('...')`
    * `cy.get('...')`
    * `automationObject ...`
  * Unknown patterns trigger fallback-smart heuristics.

---

### `POST /api/prompts`

Save the generated prompt.

**Body**

```json
{
  "framework": "playwright",
  "prompt": "<your generated prompt>"
}
```

**Response**

```json
{
  "ok": true,
  "filename": "playwright_2025-11-09_21-55-38.txt"
}
```

---

### `GET /api/prompts`

List saved prompts.

**Response**

```json
{ "ok": true, "files": [ { "name": "playwright_2025-11-09_21-55-38.txt" } ] }
```

---

### `GET /api/prompts/:filename`

Download a saved prompt file.
Requires `x-prompt-token` header if `PROMPT_DOWNLOAD_TOKEN` is set.

---

## 🔌 WebSocket Usage

Connect to `ws://localhost:3000` and send:

```json
{
  "type": "buildPrompt",
  "data": {
    "framework": "Selenium",
    "customPaths": "./lib/ui-helpers.jar\\ncom.company.helpers.UiHelpers",
    "instructions": "Prefer Java Page Object style with WebDriverWait",
    "elementsRaw": "loginBtn;css;#login;button;isDisplayed-click\\nusername;id;username;textfield;type,{\"text\":\"alice\"}"
  }
}
```

Receive:

```json
{ "type": "promptResult", "prompt": "..." }
```

---

## 🔍 Parsing Logic Highlights

* `-` → **sequence**: `isDisplayed-click` = single composite method.
* `,` / `;` / `|` → **multiple**: `isDisplayed,click` = independent methods.
* Blank `action` → `{ type: 'none', actions: [] }`.
* `select` with blank `action` → `{ type: 'single', actions: ['selectByValue'] }`.
* JSON action args (e.g., `{\"text\":\"alice\"}`) → parsed as parameters.
* Fallback-smart and raw-unparsed lines are preserved, with clear Copilot instructions in prompt builder.

---

## 🧮 Example Inputs

**Structured**

```
loginBtn;css;#login;button;click
username;id;username;textfield;type;{"text":"alice"}
```

**Composite Group**

```
{
loginBtn;css;#login;button;isDisplayed-click
username;id;username;textfield;type
password;id;pwd;textfield;type
}
```

**Custom Framework**

```
automationObject obj = new automationobject(obj, type.button, By.id("btn1")); isDisplayed-click
automationObject input = new automationobject(input, type.textfield, By.id("username")); type,{"text":"bob"}
```

**Unknown / Fallback**

```
MyFancyWidget x = WidgetFactory.create('login', {finder: By.css('#login'), helper: Ui.get});
```

---

## 🧱 Tech Stack

* **Backend:** Node.js, Express, WebSocket (`ws`)
* **Frontend:** HTML5, vanilla JS, CSS3
* **Security:** helmet, express-rate-limit
* **Compression & Logging:** compression, morgan, winston
* **Time zone:** IST (Asia/Kolkata)

---

## 🔒 Security & Deployment

* Helmet + Rate limiting enabled.
* Uses compression for response optimization.
* Optional token protection for downloads.
* Suitable for deployment on any Node-capable platform.
* Logs via Winston — extend with file or remote transports as needed.

---

## 🧩 Extensibility Ideas

* Plug-in parser registry (for custom locator formats)
* UI editor for fallback-smart lines
* Automated test harness hitting `/api/parse-preview` and comparing output schemas
* Optional integration with LLM APIs for auto prompt generation

---

## 📜 License

MIT
